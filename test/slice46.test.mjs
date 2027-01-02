import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc46-')), name + '.db');

// a: 3 rows, b: 30 rows, c: 120 rows, k = i % 3, no secondary index.
function seed(db) {
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT, v INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 3; i++) tx.exec(`INSERT INTO a VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 30; i++) tx.exec(`INSERT INTO b VALUES (${i}, ${i % 3})`);
  for (let i = 1; i <= 120; i++) tx.exec(`INSERT INTO c VALUES (${i}, ${i % 3}, ${i})`);
  tx.commit();
}

// the slice-45 loss shape: a = 3, b = 30, c = 20000, with a single-column
// index on a.k. Written order c-b-a probes a's index on step 2; the reversed
// order a-b-c scans c. The slice-45 row estimate picked a-b-c and lost.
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

const Q = 'SELECT c.id AS cid, b.id AS bid, a.id AS aid FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k';

test('slice 46: the cost model keeps the written order when the far side carries an index (the loss2 shape)', () => {
  const db = Database.open(fresh('loss'));
  seedLoss(db);
  const r = db.explain(Q);
  // the cost model is readable: written c,b,a = (20000+30) + 20000*30*1
  // (a.k is indexed, probe costs one row), reversed a,b,c = (3+30) + 3*30*20000
  assert.deepEqual(r.joinOrder.cost, { written: 620030, reversed: 1800033 });
  // the cheaper order is the written one, so nothing is reordered
  assert.equal(r.joinOrder.reordered, false);
  assert.deepEqual(r.joinOrder.chosen, ['c', 'b', 'a']);
  assert.equal(r.plan, 'seq');
  assert.deepEqual(r.joinSteps, ['hash', 'index-nested-loop']);
  // 20000 c rows x 30 b rows over 3 keys -> 20000*10*1 = 200000 output rows
  assert.equal(db.query(Q).length, 200000);
  db.close();
});

test('slice 46: the cost is per step and the model is the row product, exposed in joinOrder.cost', () => {
  const db = Database.open(fresh('cost'));
  seed(db);
  const r = db.explain(Q);
  // written c,b,a: step 1 = 120+30, step 2 = 120*30*3 (a.k has no index)
  // reversed a,b,c: step 1 = 3+30, step 2 = 3*30*120
  assert.deepEqual(r.joinOrder.cost, { written: 10950, reversed: 10833 });
  assert.equal(r.joinOrder.reordered, true);
  assert.deepEqual(r.joinOrder.chosen, ['a', 'b', 'c']);
  assert.equal(r.plan, 'cost-ordered');
  // the reason names the model that made the choice
  assert.equal(r.joinOrder.reason, 'cost-model');
  db.close();
});

test('slice 46: without any index the cost model agrees with the row-count rule (smaller end starts)', () => {
  const db = Database.open(fresh('agree'));
  seed(db);
  // the cost model reduces to min(rows(s0)+rows(s1), rows(s1)+rows(s2)) when
  // no side is indexed, which is the slice-45 rule: the smaller end starts.
  const r = db.explain(Q);
  assert.deepEqual(r.joinOrder.chosen, ['a', 'b', 'c']);
  assert.equal(r.joinOrder.rows[0].rows, 120);
  assert.equal(r.joinOrder.rows[2].rows, 3);
  // a table with the index on the OTHER end keeps the reorder: b.k indexed
  // does not change step 2's probe, which is still a scan of c
  db.exec('CREATE INDEX ON b (k)');
  const r2 = db.explain(Q);
  assert.equal(r2.joinOrder.reordered, true);
  assert.deepEqual(r2.joinOrder.chosen, ['a', 'b', 'c']);
  assert.deepEqual(r2.joinOrder.cost, { written: 10950, reversed: 10833 });
  db.close();
});

test('slice 46: a tie in cost keeps the written order and reports the tie', () => {
  const db = Database.open(fresh('tie'));
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT)');
  for (const t of ['a', 'c']) {
    for (let i = 1; i <= 4; i++) db.exec(`INSERT INTO ${t} VALUES (${i}, ${i % 2})`);
  }
  for (let i = 1; i <= 10; i++) db.exec(`INSERT INTO b VALUES (${i}, ${i % 2})`);
  const r = db.explain('SELECT * FROM a JOIN b ON a.k = b.k JOIN c ON b.k = c.k');
  assert.deepEqual(r.joinOrder.cost, { written: 174, reversed: 174 });
  assert.equal(r.joinOrder.reason, 'cost-model-tie');
  assert.equal(r.plan, 'seq');
  assert.deepEqual(r.joinOrder.chosen, ['a', 'b', 'c']);
  assert.equal(r.joinOrder.reordered, false);
  db.close();
});

test('slice 46: a chain with only one connectable order keeps its prior plan (negative case)', () => {
  const db = Database.open(fresh('star'));
  seed(db);
  // the third table hangs off the first, not the middle: one connectable order
  const star = db.explain('SELECT * FROM c JOIN b ON b.k = c.k JOIN a ON a.k = c.k');
  assert.equal(star.plan, 'seq');
  assert.equal(star.joinOrder.reason, 'one-connectable-order');
  assert.deepEqual(star.joinOrder.chosen, ['c', 'b', 'a']);
  assert.equal(star.joinOrder.reordered, false);
  // no cost is reported when there is only one order to price
  assert.equal(star.joinOrder.cost, undefined);
  assert.deepEqual(star.joinSteps, ['hash', 'nested-loop']);
  // an outer join keeps its prior plan too
  const left = db.explain('SELECT * FROM c LEFT JOIN b ON b.k = c.k JOIN a ON b.k = a.k');
  assert.equal(left.plan, 'seq');
  assert.equal(left.joinOrder.reason, 'outer-or-cross');
  db.close();
});

test('slice 46: the reordered chain still returns exactly the written-order rows', () => {
  const db = Database.open(fresh('rows'));
  seed(db);
  const reordered = db.query(Q);
  const ordered = db.query(Q + ' ORDER BY c.id, b.id, a.id');
  assert.equal(reordered.length, 1200);
  assert.deepEqual([...reordered].sort((x, y) => x.cid - y.cid || x.bid - y.bid || x.aid - y.aid), ordered);
  db.close();
});

test('slice 46: every existing plan, order, join, joinKind, joinSteps, buildSide, builtSide and group value is unchanged by name', () => {
  const db = Database.open(fresh('named'));
  seed(db);
  assert.equal(db.explain('SELECT * FROM a').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM a WHERE id = 1').plan, 'index');
  assert.equal(db.explain('SELECT * FROM a JOIN b ON a.k = b.k').join, 'hash');
  db.exec('CREATE INDEX ON b (k)');
  assert.equal(db.explain('SELECT * FROM b WHERE k = 1').plan, 'secondary-index');
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT)');
  for (let i = 1; i <= 10; i++) db.exec(`INSERT INTO t VALUES (${i}, ${i % 2})`);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  assert.equal(db.explain('SELECT * FROM t ORDER BY g LIMIT 3').plan, 'secondary-index');
  assert.equal(db.explain('SELECT * FROM t ORDER BY g LIMIT 3').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT * FROM t ORDER BY g').order, 'sort');
  assert.equal(db.explain('SELECT * FROM t ORDER BY g LIMIT 3').join, null);
  db.exec('CREATE TABLE ai (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE INDEX ON ai (k)');
  db.exec('INSERT INTO ai VALUES (1, 1)');
  assert.equal(db.explain('SELECT * FROM a JOIN ai ON a.k = ai.k').join, 'index-nested-loop');
  assert.equal(db.explain('SELECT * FROM a CROSS JOIN b').join, 'nested-loop');
  assert.equal(db.explain('SELECT * FROM a CROSS JOIN b').joinKind, 'cross');
  db.exec('CREATE TABLE m (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE e (id INT PRIMARY KEY, k INT)');
  for (let i = 1; i <= 4; i++) db.exec(`INSERT INTO m VALUES (${i}, ${i})`);
  for (let i = 1; i <= 9; i++) db.exec(`INSERT INTO e VALUES (${i}, ${i})`);
  const one = db.explain('SELECT * FROM e JOIN m ON m.k = e.k JOIN a ON a.k = e.k');
  assert.deepEqual(one.joinSteps, ['hash', 'nested-loop']);
  assert.equal(one.joinOrder.reason, 'one-connectable-order');
  assert.equal(db.explain('SELECT a.id, COUNT(*) AS n FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k GROUP BY a.id').group, 'hash');
  assert.equal(db.explain('SELECT * FROM a JOIN c ON a.k = c.k').buildSide, 'left');
  assert.equal(db.explain('SELECT * FROM a JOIN c ON a.k = c.k').builtSide, 'right');
  db.exec('CREATE TABLE c3 (id INT PRIMARY KEY, k INT, m INT)');
  db.exec('CREATE INDEX ON c3 (k, m)');
  db.exec('INSERT INTO c3 VALUES (1, 1, 1)');
  assert.deepEqual(db.explain('SELECT * FROM c JOIN b ON b.k = c.k JOIN c3 ON b.k = c3.k').joinSteps, ['index-nested-loop', 'nested-loop']);
  db.close();
});

test('slice 46: the slice-43 covering read and the unindexed paths keep their behaviour', () => {
  const db = Database.open(fresh('cover'));
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT, v INT)');
  for (let i = 1; i <= 6; i++) db.exec(`INSERT INTO a VALUES (${i}, ${i % 2})`);
  for (let i = 1; i <= 12; i++) db.exec(`INSERT INTO b VALUES (${i}, ${i % 2}, ${i})`);
  db.exec('CREATE INDEX ON b (k)');
  const q = 'SELECT a.id, b.k FROM a JOIN b ON a.k = b.k';
  assert.equal(db.explain(q).join, 'index-nested-loop');
  const before = db.heapRowsFetched;
  const rows = db.query(q);
  assert.equal(db.heapRowsFetched - before, 6);
  assert.equal(rows.length, 36);
  db.close();
});
