import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc47-')), name + '.db');

// The slice-45/46 loss shape: a = 3, b = 30, c = 20000, index on a.k.
// The written order c-b-a probes a's index on step 2.
function seedLoss(db) {
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT, v INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 3; i++) tx.exec(`INSERT INTO a VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 30; i++) tx.exec(`INSERT INTO b VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 20000; i++) tx.exec(`INSERT INTO c VALUES (${i}, ${i % 3}, ${i})`);
  tx.commit();
  db.exec('CREATE INDEX ON a (k)');
}

// the same chain where c has NO primary key, so `indexCountOf` returns null
// and the estimator must fall back to the heap scan.
function seedNoPk(db) {
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT, k INT, v INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 3; i++) tx.exec(`INSERT INTO a VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 30; i++) tx.exec(`INSERT INTO b VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 120; i++) tx.exec(`INSERT INTO c VALUES (${i}, ${i % 3}, ${i})`);
  tx.commit();
}

const Q = 'SELECT c.id AS cid, b.id AS bid, a.id AS aid FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k';

test('slice 47: the estimate is unchanged by name (the numbers are the contract, not the ms)', () => {
  const db = Database.open(fresh('numbers'));
  seedLoss(db);
  const r = db.explain(Q);
  // the exact slice-46 contract: rows per side, both prices, the reason and
  // the plan. The cheap estimator must reproduce every one of them.
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 20000 },
    { qual: 'b', rows: 30 },
    { qual: 'a', rows: 3 },
  ]);
  assert.deepEqual(r.joinOrder.cost, { written: 620030, reversed: 1800033 });
  assert.equal(r.joinOrder.reason, 'cost-model-written-cheaper');
  assert.equal(r.joinOrder.reordered, false);
  assert.deepEqual(r.joinOrder.chosen, ['c', 'b', 'a']);
  assert.equal(r.plan, 'seq');
  assert.deepEqual(r.joinSteps, ['hash', 'index-nested-loop']);
  assert.equal(db.query(Q).length, 200000);
  db.close();
});

test('slice 47: explain() estimates from the index and does not scan the heap', () => {
  const db = Database.open(fresh('cheap'));
  seedLoss(db);
  const s0 = db.heapRowsScanned;
  const f0 = db.heapRowsFetched;
  const r = db.explain(Q);
  // today `count(x)` runs `snap._rows(table, null).length` for all three
  // sides, so explain() alone scans every heap row (80129 on this shape).
  // the estimate must come from the index count path instead.
  assert.equal(db.heapRowsScanned - s0, 0);
  assert.equal(db.heapRowsFetched - f0, 0);
  // and the numbers it produced are still the slice-46 contract
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 20000 },
    { qual: 'b', rows: 30 },
    { qual: 'a', rows: 3 },
  ]);
  assert.deepEqual(r.joinOrder.cost, { written: 620030, reversed: 1800033 });
  db.close();
});

test('slice 47: a table without a working index path still estimates correctly (fallback, no crash)', () => {
  const db = Database.open(fresh('nopk'));
  seedNoPk(db);
  // c has no PRIMARY KEY column, so indexCountOf returns null and the
  // estimator must fall back to the heap scan rather than return 0 or throw.
  const s0 = db.heapRowsScanned;
  const r = db.explain(Q);
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 120 },
    { qual: 'b', rows: 30 },
    { qual: 'a', rows: 3 },
  ]);
  assert.deepEqual(r.joinOrder.cost, { written: 10950, reversed: 10833 });
  assert.equal(r.joinOrder.reason, 'cost-model');
  assert.equal(r.plan, 'cost-ordered');
  // the fallback really did walk the heap for the table it could not count
  // from an index — proof the fallback path is the scan, not a silent 0
  assert.ok(db.heapRowsScanned - s0 > 0);
  assert.equal(db.query(Q).length, 1200);
  db.close();
});

test('slice 47: the index estimate does not over-count dead versions after churn', () => {
  const db = Database.open(fresh('churn'));
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT, v INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 3; i++) tx.exec(`INSERT INTO a VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 30; i++) tx.exec(`INSERT INTO b VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 300; i++) tx.exec(`INSERT INTO c VALUES (${i}, ${i % 3}, ${i})`);
  tx.commit();
  // delete a third of c, then update a quarter of the rest: the index count
  // path walks version chains, so a superseded or deleted row must not count.
  for (let i = 1; i <= 300; i += 3) db.exec(`DELETE FROM c WHERE id = ${i}`);
  for (let i = 2; i <= 300; i += 4) db.exec(`UPDATE c SET k = 0 WHERE id = ${i}`);
  const live = db.query('SELECT COUNT(*) FROM c')[0].count;
  const r = db.explain(Q);
  // the estimator's c row count equals the visible row count the engine
  // reports, not the physical tuple count (which is larger: churn chains)
  const cRow = r.joinOrder.rows.find((x) => x.qual === 'c').rows;
  assert.equal(cRow, live);
  // and the estimate is still built from the index, not a heap scan
  const s0 = db.heapRowsScanned;
  db.explain(Q);
  assert.equal(db.heapRowsScanned - s0, 0);
  db.close();
});
