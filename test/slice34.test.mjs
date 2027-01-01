import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc34-')), name + '.db');

// The slice-33 loss shape: a has ONE distinct key (G = 1), so the merge
// reads that single key and then sorts the whole group by b in memory while
// the top-N heap never sorts more than LIMIT. Slice 34 declines the merge
// when the first group is much larger than LIMIT and falls back to the heap.
function seedTie(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 400; i++) db.exec(`INSERT INTO t VALUES (${i}, 1, ${(i * 7) % 97})`);
  db.exec('CREATE INDEX ON t (a)');
}

// A healthy merge shape: G = 40 groups of 10 rows, LIMIT 10 -> the first
// group fills the limit, so the merge reads 1 key and sorts 10 rows.
function seedGood(db) {
  db.exec('CREATE TABLE g (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 400; i++) db.exec(`INSERT INTO g VALUES (${i}, ${i % 40}, ${(i * 7) % 97})`);
  db.exec('CREATE INDEX ON g (a)');
}

test('slice 34: a tie-heavy single-group shape declines the merge and reports top-n', () => {
  const db = Database.open(fresh('plan'));
  seedTie(db);
  // 400 rows in one a-group, LIMIT 10: the merge would sort all 400 by b
  assert.equal(db.explain('SELECT * FROM t ORDER BY a, b LIMIT 10').order, 'top-n');
  // the same table with a LIMIT that makes the merge pay (the group is not
  // much bigger than the limit) still merges
  seedGood(db);
  assert.equal(db.explain('SELECT * FROM g ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  db.close();
});

test('slice 34: the declined shape returns exactly the full-sort rows', () => {
  const db = Database.open(fresh('rows'));
  seedTie(db);
  const all = db.query('SELECT * FROM t ORDER BY a, b');
  assert.deepEqual(db.query('SELECT * FROM t ORDER BY a, b LIMIT 10'), all.slice(0, 10));
  db.close();
});

test('slice 34: the declined shape reads no index keys and scans the heap (top-N path)', () => {
  const db = Database.open(fresh('keys'));
  seedTie(db);
  const before = db.indexStats('t', 'a').keyReads;
  const rows = db.query('SELECT * FROM t ORDER BY a, b LIMIT 10');
  const after = db.indexStats('t', 'a').keyReads;
  assert.equal(rows.length, 10);
  assert.equal(after - before, 0);
  db.close();
});

test('slice 34: the healthy merge shape still reads one key per group entered', () => {
  const db = Database.open(fresh('good'));
  seedGood(db);
  const before = db.indexStats('g', 'a').keyReads;
  const rows = db.query('SELECT * FROM g ORDER BY a, b LIMIT 10');
  const after = db.indexStats('g', 'a').keyReads;
  assert.equal(rows.length, 10);
  assert.equal(after - before, 1);
  db.close();
});

test('slice 34: every prior shape keeps its own explain value by name', () => {
  const db = Database.open(fresh('prior'));
  seedGood(db);
  // single-key shapes (slices 28/29/30)
  assert.equal(db.explain('SELECT * FROM g ORDER BY a LIMIT 10').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT * FROM g ORDER BY a DESC LIMIT 10').order, 'index-limit-stream');
  db.exec('CREATE TABLE n (id INT PRIMARY KEY, a INT, b INT)');
  db.exec('INSERT INTO n VALUES (1, 1, 1)');
  db.exec('INSERT INTO n VALUES (2, null, 2)');
  db.exec('CREATE INDEX ON n (a)');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a LIMIT 5').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a, b LIMIT 5').order, 'top-n');
  // two-key merge kept for the healthy shape
  assert.equal(db.explain('SELECT * FROM g ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  // DESC / non-indexed / WHERE / GROUP BY / DISTINCT / composite
  assert.equal(db.explain('SELECT * FROM g ORDER BY a DESC, b LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM g ORDER BY b, a LIMIT 10').order, 'top-n');
  // slice 35: a predicate on the indexed first key now merges
  assert.equal(db.explain('SELECT * FROM g WHERE a > 0 ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT * FROM g WHERE b > 0 ORDER BY a, b LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT a, COUNT(*) FROM g GROUP BY a ORDER BY a LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT DISTINCT a, b FROM g ORDER BY a, b LIMIT 10').order, 'sort');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 40; i++) db.exec(`INSERT INTO c VALUES (${i}, ${i % 4}, ${i % 5})`);
  db.exec('CREATE INDEX ON c (a, b)');
  assert.equal(db.explain('SELECT * FROM c ORDER BY a, b LIMIT 5').order, 'top-n');
  // no LIMIT is still the full sort
  assert.equal(db.explain('SELECT * FROM g ORDER BY a, b').order, 'sort');
  db.close();
});

test('slice 34: the merge still honours snapshot visibility and newest-visible-version', () => {
  const db = Database.open(fresh('mvcc'));
  seedGood(db);
  const snap = db.snapshot();
  db.exec('UPDATE g SET b = 99 WHERE id = 3');
  const q = 'SELECT * FROM g ORDER BY a, b LIMIT 400';
  assert.equal(db.query(q).find((r) => r.id === 3).b, 99);
  assert.notEqual(snap.query(q).find((r) => r.id === 3).b, 99);
  db.close();
});
