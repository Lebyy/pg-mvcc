import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc40-')), name + '.db');

function seed(db, rows = 200) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT)');
  const tx = db.transaction();
  for (let i = 1; i <= rows; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 10}, ${i})`);
  tx.commit();
}

// g = i % 10 over 1..200: the rows with g = 7 are ids 7,17,...,197 — 20 rows,
// hand-computed; their n values are the same ids.
const G7_IDS = Array.from({ length: 20 }, (_, k) => 7 + k * 10);
const G7_N = G7_IDS;

test('slice 40: SELECT g FROM t WHERE g = 7 is answered from the index with zero heap rows fetched', () => {
  const db = Database.open(fresh('proj'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(typeof db.heapRowsFetched, 'number', 'heapRowsFetched counter exists');
  const before = db.heapRowsFetched;
  const rows = db.query('SELECT g FROM t WHERE g = 7');
  assert.equal(rows.length, 20);
  assert.deepEqual(rows.map((r) => r.g), G7_IDS.map(() => 7));
  assert.equal(db.heapRowsFetched - before, 0, 'no heap row was fetched for the projection');
  db.close();
});

test('slice 40: SELECT g, n FROM t WHERE g = 7 returns the hand-computed set and fetches no heap row', () => {
  const db = Database.open(fresh('twocol'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  const before = db.heapRowsFetched;
  const rows = db.query('SELECT g, n FROM t WHERE g = 7');
  assert.equal(rows.length, 20);
  assert.deepEqual(rows.map((r) => r.n).sort((a, b) => a - b), G7_N);
  assert.equal(db.heapRowsFetched - before, 0, 'no heap row was fetched for the two-column projection');
  db.close();
});

test('slice 40: SELECT g FROM t WHERE g = 7 still has the secondary-index plan value and no order value', () => {
  const db = Database.open(fresh('plan'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  const e = db.explain('SELECT g FROM t WHERE g = 7');
  assert.equal(e.plan, 'secondary-index');
  assert.equal(e.order, null);
  // the count keeps its own value
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 7').plan, 'index-only');
  db.close();
});

test('slice 40: a churned row is not returned twice and a deleted row is not returned', () => {
  const db = Database.open(fresh('churn'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  db.exec('DELETE FROM t WHERE id = 7');
  db.exec('UPDATE t SET g = 7 WHERE id = 1');
  const before = db.heapRowsFetched;
  const rows = db.query('SELECT g, id FROM t WHERE g = 7');
  assert.equal(rows.length, 20); // 19 original survivors + id 1 moved in
  assert.deepEqual(rows.map((r) => r.id).sort((a, b) => a - b), [1, 17, 27, 37, 47, 57, 67, 77, 87, 97, 107, 117, 127, 137, 147, 157, 167, 177, 187, 197]);
  assert.equal(db.heapRowsFetched - before, 0);
  db.close();
});

test('slice 40: SELECT n FROM t WHERE n = 7 (unindexed column) still scans the heap', () => {
  const db = Database.open(fresh('unindexed'));
  seed(db, 200);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(db.explain('SELECT n FROM t WHERE n = 7').plan, 'seq');
  const before = db.heapRowsScanned;
  const rows = db.query('SELECT n FROM t WHERE n = 7');
  assert.equal(rows.length, 1);
  assert.equal(db.heapRowsScanned - before, 200);
  db.close();
});

test('slice 40: every prior plan and order value is unchanged by name', () => {
  const db = Database.open(fresh('priors'));
  seed(db, 60);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 3').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE n = 3').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t WHERE id = 5').plan, 'index');
  assert.equal(db.explain('SELECT g FROM t WHERE g = 3').plan, 'secondary-index');
  assert.equal(db.explain('SELECT g FROM t ORDER BY g LIMIT 5').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT g FROM t ORDER BY g LIMIT 5').plan, 'secondary-index');
  assert.equal(db.explain('SELECT n FROM t ORDER BY n LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT g, n FROM t ORDER BY g, n LIMIT 5').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT g, COUNT(*) FROM t GROUP BY g').plan, 'seq');
  db.close();
});
