import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc35-')), name + '.db');

// g: 400 rows, a = i % 40 -> 40 groups of 10, b = (i*7) % 97, index on a.
function seedG(db) {
  db.exec('CREATE TABLE g (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 400; i++) db.exec(`INSERT INTO g VALUES (${i}, ${i % 40}, ${(i * 7) % 97})`);
  db.exec('CREATE INDEX ON g (a)');
}

// w: one huge group at a = 1 (300 rows) followed by 100 single-row groups,
// so a predicate range that starts at a = 1 meets a first group much larger
// than LIMIT.
function seedWide(db) {
  db.exec('CREATE TABLE w (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 300; i++) db.exec(`INSERT INTO w VALUES (${i}, 1, ${(i * 7) % 97})`);
  for (let i = 301; i <= 400; i++) db.exec(`INSERT INTO w VALUES (${i}, ${i - 299}, ${(i * 7) % 97})`);
  db.exec('CREATE INDEX ON w (a)');
}

test('slice 35: a predicate on the indexed first key still reports index-limit-merge', () => {
  const db = Database.open(fresh('plan'));
  seedG(db);
  // range on a, two-key ORDER BY, LIMIT
  assert.equal(db.explain('SELECT * FROM g WHERE a >= 10 AND a <= 19 ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  // equality on a
  assert.equal(db.explain('SELECT * FROM g WHERE a = 5 ORDER BY a, b LIMIT 5').order, 'index-limit-merge');
  db.close();
});

test('slice 35: the predicate merge returns exactly the filtered, ordered rows', () => {
  const db = Database.open(fresh('rows'));
  seedG(db);
  const full = db.query('SELECT * FROM g WHERE a >= 10 AND a <= 19 ORDER BY a, b');
  assert.deepEqual(db.query('SELECT * FROM g WHERE a >= 10 AND a <= 19 ORDER BY a, b LIMIT 10'), full.slice(0, 10));
  assert.equal(db.query('SELECT * FROM g WHERE a = 5 ORDER BY a, b LIMIT 5').length, 5);
  db.close();
});

test('slice 35: the merge reads only the keys inside the predicate range and stops at LIMIT', () => {
  const db = Database.open(fresh('keys'));
  seedG(db);
  const before = db.indexStats('g', 'a').keyReads;
  const rows = db.query('SELECT * FROM g WHERE a >= 10 AND a <= 19 ORDER BY a, b LIMIT 10');
  const after = db.indexStats('g', 'a').keyReads;
  assert.equal(rows.length, 10);
  // the first group in range (a = 10) holds 10 rows, filling the LIMIT
  assert.equal(after - before, 1);
  db.close();
});

test('slice 35: the slice-34 group-size decline applies to the first group OF THE RANGE', () => {
  const db = Database.open(fresh('decline'));
  seedWide(db);
  // the index's first group is a = 1 with 300 rows; a range starting at 2
  // must look at a = 2 (its first group in range, 1 row), not a = 1
  assert.equal(db.explain('SELECT * FROM w WHERE a >= 2 AND a <= 20 ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  // a range that starts at a = 1 meets the 300-row first group (> 2*10): decline
  assert.equal(db.explain('SELECT * FROM w WHERE a >= 1 AND a <= 20 ORDER BY a, b LIMIT 10').order, 'top-n');
  // and the declined range still returns the right rows
  const all = db.query('SELECT * FROM w WHERE a >= 1 AND a <= 20 ORDER BY a, b');
  assert.deepEqual(db.query('SELECT * FROM w WHERE a >= 1 AND a <= 20 ORDER BY a, b LIMIT 10'), all.slice(0, 10));
  db.close();
});

test('slice 35: the declined wide-predicate range reads no index keys', () => {
  const db = Database.open(fresh('decline-keys'));
  seedWide(db);
  const before = db.indexStats('w', 'a').keyReads;
  const rows = db.query('SELECT * FROM w WHERE a >= 1 AND a <= 20 ORDER BY a, b LIMIT 10');
  const after = db.indexStats('w', 'a').keyReads;
  assert.equal(rows.length, 10);
  assert.equal(after - before, 0);
  db.close();
});

test('slice 35: every prior shape keeps its own explain value by name', () => {
  const db = Database.open(fresh('prior'));
  seedG(db);
  // slices 28/29/30 single-key
  assert.equal(db.explain('SELECT * FROM g ORDER BY a LIMIT 10').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT * FROM g ORDER BY a DESC LIMIT 10').order, 'index-limit-stream');
  db.exec('CREATE TABLE n (id INT PRIMARY KEY, a INT, b INT)');
  db.exec('INSERT INTO n VALUES (1, 1, 1)');
  db.exec('INSERT INTO n VALUES (2, null, 2)');
  db.exec('CREATE INDEX ON n (a)');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a LIMIT 5').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a, b LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM n WHERE a = 1 ORDER BY a, b LIMIT 5').order, 'top-n');
  // slice 33 two-key merge (no predicate)
  assert.equal(db.explain('SELECT * FROM g ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  // slice 34 declined top-n (one huge group, no predicate)
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 400; i++) db.exec(`INSERT INTO t VALUES (${i}, 1, ${(i * 7) % 97})`);
  db.exec('CREATE INDEX ON t (a)');
  assert.equal(db.explain('SELECT * FROM t ORDER BY a, b LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t WHERE a = 1 ORDER BY a, b LIMIT 10').order, 'top-n');
  // DESC first key, non-indexed first key, WHERE on a non-index key
  assert.equal(db.explain('SELECT * FROM g ORDER BY a DESC, b LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM g ORDER BY b, a LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM g WHERE b > 10 ORDER BY a, b LIMIT 10').order, 'top-n');
  // GROUP BY, DISTINCT, composite (a, b)
  assert.equal(db.explain('SELECT a, COUNT(*) FROM g GROUP BY a ORDER BY a LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT DISTINCT a, b FROM g ORDER BY a, b LIMIT 10').order, 'sort');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 40; i++) db.exec(`INSERT INTO c VALUES (${i}, ${i % 4}, ${i % 5})`);
  db.exec('CREATE INDEX ON c (a, b)');
  assert.equal(db.explain('SELECT * FROM c ORDER BY a, b LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM c WHERE a = 1 ORDER BY a, b LIMIT 5').order, 'top-n');
  // no LIMIT is still the full sort
  assert.equal(db.explain('SELECT * FROM g WHERE a >= 10 AND a <= 19 ORDER BY a, b').order, 'sort');
  db.close();
});

test('slice 35: the predicate merge honours snapshot visibility and newest-visible-version', () => {
  const db = Database.open(fresh('mvcc'));
  seedG(db);
  const snap = db.snapshot();
  db.exec('UPDATE g SET b = 99 WHERE id = 13');
  const q = 'SELECT * FROM g WHERE a >= 10 AND a <= 19 ORDER BY a, b LIMIT 400';
  assert.equal(db.query(q).find((r) => r.id === 13).b, 99);
  assert.notEqual(snap.query(q).find((r) => r.id === 13).b, 99);
  db.close();
});
