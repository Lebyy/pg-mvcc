import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc33-')), name + '.db');

// t: 30 rows, a = i % 3 (3 keys, 10 rows each), b = (i * 7) % 11 (ties inside
// a key, so the second sort key really decides the order inside a group).
function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 30; i++) db.exec(`INSERT INTO t VALUES (${i}, ${i % 3}, ${(i * 7) % 11})`);
  db.exec('CREATE INDEX ON t (a)');
}

const Q = 'SELECT * FROM t ORDER BY a, b LIMIT 5';

test('slice 33: a two-key ORDER BY with an indexed first key reports index-limit-merge, not top-n', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  assert.equal(db.explain(Q).order, 'index-limit-merge');
  // the single-key shape keeps its own prior value
  assert.equal(db.explain('SELECT * FROM t ORDER BY a LIMIT 5').order, 'index-limit-stream');
  // no LIMIT is still the full sort
  assert.equal(db.explain('SELECT * FROM t ORDER BY a, b').order, 'sort');
  db.close();
});

test('slice 33: the merge returns exactly the full-sort rows, in order, and stops at LIMIT', () => {
  const db = Database.open(fresh('rows'));
  seed(db);
  const all = db.query('SELECT * FROM t ORDER BY a, b');
  assert.deepEqual(db.query(Q), all.slice(0, 5));
  // ties on the second key break on the primary key ascending
  assert.deepEqual(db.query('SELECT * FROM t ORDER BY a, b LIMIT 30').map((r) => r.id),
    all.map((r) => r.id));
  db.close();
});

test('slice 33: the merge reads one index key per distinct first-key group, not the whole key list', () => {
  const db = Database.open(fresh('keys'));
  seed(db);
  const before = db.indexStats('t', 'a').keyReads;
  const rows = db.query(Q);
  const after = db.indexStats('t', 'a').keyReads;
  assert.equal(rows.length, 5);
  // 3 keys, 10 rows each: the first key alone fills LIMIT 5
  assert.equal(after - before, 1);
  assert.equal(db.indexStats('t', 'a').keys, 3);
  db.close();
});

test('slice 33: every named fallback keeps its prior value', () => {
  const db = Database.open(fresh('fallback'));
  seed(db);
  // DESC first key with a second key: still the top-N heap
  assert.equal(db.explain('SELECT * FROM t ORDER BY a DESC, b LIMIT 5').order, 'top-n');
  // non-indexed first key
  assert.equal(db.explain('SELECT * FROM t ORDER BY b, a LIMIT 5').order, 'top-n');
  // WHERE / GROUP BY / DISTINCT
  // slice 35: a predicate on the indexed first key now really merges; a
  // predicate on another column still keeps the top-N heap
  assert.equal(db.explain('SELECT * FROM t WHERE a > 0 ORDER BY a, b LIMIT 5').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT * FROM t WHERE b > 0 ORDER BY a, b LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT a, COUNT(*) FROM t GROUP BY a ORDER BY a LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT DISTINCT a, b FROM t ORDER BY a, b LIMIT 5').order, 'sort');
  // a NULL-bearing index still reports its own slice-30 value
  db.exec('CREATE TABLE n (id INT PRIMARY KEY, a INT, b INT)');
  db.exec('INSERT INTO n VALUES (1, 1, 1)');
  db.exec('INSERT INTO n VALUES (2, null, 2)');
  db.exec('CREATE INDEX ON n (a)');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a, b LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a LIMIT 5').order, 'index-limit-stream-null');
  // the single-key shapes still report their own values
  assert.equal(db.explain('SELECT * FROM t ORDER BY a DESC LIMIT 5').order, 'index-limit-stream');
  db.close();
});

test('slice 33: a composite index on the first key is not merged', () => {
  const db = Database.open(fresh('composite'));
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 20; i++) db.exec(`INSERT INTO c VALUES (${i}, ${i % 4}, ${i % 5})`);
  db.exec('CREATE INDEX ON c (a, b)');
  assert.equal(db.explain('SELECT * FROM c ORDER BY a, b LIMIT 5').order, 'top-n');
  db.close();
});

test('slice 33: the merge honours snapshot visibility and the newest-visible-version rule', () => {
  const db = Database.open(fresh('mvcc'));
  seed(db);
  const snap = db.snapshot();
  db.exec('UPDATE t SET b = 99 WHERE id = 3');
  const allQ = 'SELECT * FROM t ORDER BY a, b LIMIT 30';
  const now = db.query(allQ);
  const old = snap.query(allQ);
  assert.equal(now.find((r) => r.id === 3).b, 99);
  assert.notEqual(old.find((r) => r.id === 3).b, 99);
  // newest visible version only, no duplicate rows for the updated pk
  assert.equal(new Set(db.query('SELECT * FROM t ORDER BY a, b LIMIT 30').map((r) => r.id)).size, 30);
  db.close();
});
