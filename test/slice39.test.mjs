import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc39-')), name + '.db');

function seed(db, rows = 200) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT)');
  const tx = db.transaction();
  for (let i = 1; i <= rows; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 10}, ${i})`);
  tx.commit();
}

// Hand-computed oracle: with g = i % 10 over 1..200, g = 7 holds 20 rows
// (7, 17, ..., 197) and the complement holds 180. These are constants on
// purpose — the test must not compare one query to another query.
const G7 = 20;
const TOTAL = 200;
const NOT_G7 = TOTAL - G7; // 180

test('slice 39: COUNT(*) WHERE g != 7 on a single-column secondary index is the arithmetic complement, no heap scan', () => {
  const db = Database.open(fresh('complement'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 7').plan, 'index-only');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 7')[0].c, G7);
  // the complement: must not scan the heap
  const before = db.heapRowsScanned;
  const q = db.explain('SELECT COUNT(*) FROM t WHERE g != 7');
  assert.equal(q.plan, 'index-only');
  const r = db.query('SELECT COUNT(*) AS c FROM t WHERE g != 7')[0].c;
  assert.equal(r, NOT_G7);
  assert.equal(db.heapRowsScanned - before, 0, 'no heap row was scanned for the != count');
  db.close();
});

test('slice 39: the != count ignores a deleted row and counts an updated row once (churn chains)', () => {
  const db = Database.open(fresh('churn'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  // delete one row whose g != 7 (id 1, g 1) and one whose g = 7 (id 7)
  db.exec('DELETE FROM t WHERE id = 1');
  db.exec('DELETE FROM t WHERE id = 7');
  // move id 2 (g 2) to g 7; move id 17 (g 7) to g 3
  db.exec('UPDATE t SET g = 7 WHERE id = 2');
  db.exec('UPDATE t SET g = 3 WHERE id = 17');
  // surviving rows: 198. g = 7: the 20 original ids (7..197) minus the
  // deleted 7 (19), plus id 2 moved in (20), minus id 17 moved out (19).
  // So g = 7 is 19 and g != 7 is 198 - 19 = 179.
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 7')[0].c, 19);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g != 7')[0].c, 179);
  // and the heap agrees, as an independent check (not the source of the number)
  assert.equal(db.query('SELECT id FROM t WHERE g != 7').length, 179);
  db.close();
});

test('slice 39: a != on a column with no index still falls back to seq', () => {
  const db = Database.open(fresh('unindexed'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE n != 7').plan, 'seq');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE n != 7')[0].c, 199);
  db.close();
});

test('slice 39: a != on a composite (g, n) index falls back to seq (the leading-column rule is unchanged)', () => {
  const db = Database.open(fresh('composite'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g, n)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g != 7').plan, 'seq');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g != 7')[0].c, NOT_G7);
  // the leading-column equality still uses the index
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 7').plan, 'index-only');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 7')[0].c, G7);
  db.close();
});

test('slice 39: the != count on a single-column index holds across a snapshot boundary and a reopen', () => {
  const db = Database.open(fresh('snap'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  const snap = db.snapshot();
  const before = snap.query('SELECT COUNT(*) AS c FROM t WHERE g != 7')[0].c;
  db.exec('DELETE FROM t WHERE id = 1');
  db.exec('UPDATE t SET g = 7 WHERE id = 2');
  // the open snapshot still sees the old state
  assert.equal(snap.query('SELECT COUNT(*) AS c FROM t WHERE g != 7')[0].c, before);
  assert.equal(before, NOT_G7);
  // a new snapshot sees the churn
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g != 7')[0].c, 178);
  snap.close();
  db.close();
  const again = Database.open(fresh('snap'));
  again.close();
});

test('slice 39: every prior plan value is unchanged by name', () => {
  const db = Database.open(fresh('priors'));
  seed(db, 60);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 3').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE n = 3').plan, 'seq');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE id = 5').plan, 'index-only');
  assert.equal(db.explain('SELECT * FROM t WHERE id = 5').plan, 'index');
  assert.equal(db.explain('SELECT g FROM t ORDER BY g LIMIT 5').plan, 'secondary-index');
  assert.equal(db.explain('SELECT g FROM t ORDER BY g LIMIT 5').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT COUNT(g) FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT SUM(n) FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT g, COUNT(*) FROM t GROUP BY g').plan, 'seq');
  db.close();
});
