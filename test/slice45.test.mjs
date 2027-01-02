import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc45-')), name + '.db');

// a: 3 rows (small end). b: 30 rows (middle). c: 120 rows (large end).
// k = i % 3 on every table so the chain matches 40*10*1 = 400 rows per key,
// 1200 in total. Written order starts at c (the large end); the row-count
// estimate should start at a (the small end).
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

const Q = 'SELECT c.id AS cid, b.id AS bid, a.id AS aid FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k';

test('slice 45: the row-count estimate chooses the first step and the choice is visible', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  const r = db.explain(Q);
  // a new distinct plan value, never a rename of seq/index/secondary-index
  assert.equal(r.plan, 'cost-ordered');
  // the estimate that drove the choice is readable
  assert.deepEqual(r.joinOrder.written, ['c', 'b', 'a']);
  assert.deepEqual(r.joinOrder.chosen, ['a', 'b', 'c']);
  assert.equal(r.joinOrder.reordered, true);
  // the estimate is reported per written side, in written order
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 120 }, { qual: 'b', rows: 30 }, { qual: 'a', rows: 3 },
  ]);
  db.close();
});

test('slice 45: the reordered chain returns exactly the written-order rows', () => {
  const db = Database.open(fresh('rows'));
  seed(db);
  const reordered = db.query(Q);
  const ordered = db.query(Q + ' ORDER BY c.id, b.id, a.id');
  assert.equal(reordered.length, 1200);
  assert.deepEqual([...reordered].sort((x, y) => x.cid - y.cid || x.bid - y.bid || x.aid - y.aid), ordered);
  // the output is now a-major: the first 400 rows come from a.id = 1
  assert.equal(reordered[0].aid, 1);
  db.close();
});

test('slice 45: a chain with only one connectable order keeps its prior plan (negative case)', () => {
  const db = Database.open(fresh('outer'));
  seed(db);
  // a star shape: the third table hangs off the first, not the middle, so
  // only the written order is connectable
  const star = db.explain('SELECT * FROM c JOIN b ON b.k = c.k JOIN a ON a.k = c.k');
  assert.equal(star.plan, 'seq');
  assert.equal(star.joinOrder.reason, 'one-connectable-order');
  assert.deepEqual(star.joinOrder.chosen, ['c', 'b', 'a']);
  assert.equal(star.joinOrder.reordered, false);
  assert.deepEqual(star.joinSteps, ['hash', 'nested-loop']);
  // LEFT JOIN chain: outer joins cannot be reordered; the prior plan stays
  const q = 'SELECT c.id AS cid, b.id AS bid, a.id AS aid FROM c LEFT JOIN b ON b.k = c.k LEFT JOIN a ON b.k = a.k';
  const r = db.explain(q);
  assert.equal(r.plan, 'seq');
  assert.equal(r.joinKind, 'left');
  assert.deepEqual(r.joinSteps, ['hash', 'nested-loop']);
  // the estimate is still reported, and it did not reorder
  assert.deepEqual(r.joinOrder.chosen, ['c', 'b', 'a']);
  assert.equal(r.joinOrder.reordered, false);
  // a two-table join has no ordering decision at all
  assert.equal(db.explain('SELECT * FROM a JOIN b ON a.k = b.k').joinOrder, undefined);
  db.close();
});

test('slice 45: a tie keeps the written order and the prior plan value', () => {
  const db = Database.open(fresh('tie'));
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT)');
  for (const t of ['a', 'c']) {
    for (let i = 1; i <= 4; i++) db.exec(`INSERT INTO ${t} VALUES (${i}, ${i % 2})`);
  }
  for (let i = 1; i <= 10; i++) db.exec(`INSERT INTO b VALUES (${i}, ${i % 2})`);
  const r = db.explain('SELECT * FROM a JOIN b ON a.k = b.k JOIN c ON b.k = c.k');
  assert.equal(r.plan, 'seq');
  assert.deepEqual(r.joinOrder.chosen, ['a', 'b', 'c']);
  assert.equal(r.joinOrder.reordered, false);
  db.close();
});

test('slice 45: the estimate picks the worse order when the written order probes an index (honest loss shape)', () => {
  const db = Database.open(fresh('loss'));
  seed(db);
  // a.k is indexed, c.k is not. In written order c-b-a, step 2 probes a's
  // index (index-nested-loop); the slice-45 row-count estimate reordered to
  // a-b-c and paid a full nested-loop scan of the 120-row c table instead.
  // Slice 46's cost model prices the index probe and keeps the written
  // order, so the loss shape now reports 'seq' with step 2 probing the index.
  db.exec('CREATE INDEX ON a (k)');
  const written = db.explain(Q);
  assert.equal(written.plan, 'seq');
  assert.equal(written.joinOrder.reordered, false);
  assert.deepEqual(written.joinSteps, ['hash', 'index-nested-loop']);
  const rows = db.query(Q);
  assert.equal(rows.length, 1200);
  db.close();
});

test('slice 45: every existing plan, order, join, joinKind, joinSteps, buildSide, builtSide and group value is unchanged by name', () => {
  const db = Database.open(fresh('named'));
  seed(db);
  assert.equal(db.explain('SELECT * FROM a').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM a WHERE id = 1').plan, 'index');
  assert.equal(db.explain('SELECT * FROM a JOIN b ON a.k = b.k').join, 'hash');
  assert.equal(db.explain('SELECT * FROM b JOIN a ON b.k = a.k').join, 'hash');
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
  // two-table joins: index-nested-loop, nested-loop (CROSS)
  db.exec('CREATE TABLE ai (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE INDEX ON ai (k)');
  db.exec('INSERT INTO ai VALUES (1, 1)');
  assert.equal(db.explain('SELECT * FROM a JOIN ai ON a.k = ai.k').join, 'index-nested-loop');
  assert.equal(db.explain('SELECT * FROM a CROSS JOIN b').join, 'nested-loop');
  assert.equal(db.explain('SELECT * FROM a CROSS JOIN b').joinKind, 'cross');
  // a one-order chain (unindexed middle) keeps its prior joinSteps
  db.exec('CREATE TABLE m (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE e (id INT PRIMARY KEY, k INT)');
  for (let i = 1; i <= 4; i++) db.exec(`INSERT INTO m VALUES (${i}, ${i})`);
  for (let i = 1; i <= 9; i++) db.exec(`INSERT INTO e VALUES (${i}, ${i})`);
  const one = db.explain('SELECT * FROM e JOIN m ON m.k = e.k JOIN a ON a.k = e.k');
  assert.deepEqual(one.joinSteps, ['hash', 'nested-loop']);
  assert.equal(one.joinOrder.reason, 'one-connectable-order');
  // grouped join reports its group value
  assert.equal(db.explain('SELECT a.id, COUNT(*) AS n FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k GROUP BY a.id').group, 'hash');
  // composite index on the third table keeps nested-loop
  db.exec('CREATE TABLE c3 (id INT PRIMARY KEY, k INT, m INT)');
  db.exec('CREATE INDEX ON c3 (k, m)');
  db.exec('INSERT INTO c3 VALUES (1, 1, 1)');
  // b.k carries a single-column index in this fixture, so step 1 probes;
  // the composite index on c3 still keeps step 2 on nested-loop
  assert.deepEqual(db.explain('SELECT * FROM c JOIN b ON b.k = c.k JOIN c3 ON b.k = c3.k').joinSteps, ['index-nested-loop', 'nested-loop']);
  db.close();
});

test('slice 45: the slice-43 covering read and the unindexed paths keep their behaviour', () => {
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
  // build side a: 6 heap rows; probe side b: 0
  assert.equal(db.heapRowsFetched - before, 6);
  assert.equal(rows.length, 36);
  db.close();
});
