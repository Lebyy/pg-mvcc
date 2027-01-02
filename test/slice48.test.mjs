import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc48-')), name + '.db');

const Q = 'SELECT c.id AS cid, b.id AS bid, a.id AS aid FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k';

// a = 3000 (k unique, indexed), b = 30, c = 1000. A WHERE on a's indexed
// equality column selects ONE row, so the reversed order a-b-c is cheap:
// (1+30) + 1*30*1000 = 30031, while the written order c-b-a is
// (1000+30) + 1000*30*1 = 31030 (a.k is indexed, so step 2 probes one row).
function seedNarrow(db) {
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT, v INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT, v INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 3000; i++) tx.exec(`INSERT INTO a VALUES (${i}, ${i}, ${i % 7})`);
  for (let i = 1; i <= 30; i++) tx.exec(`INSERT INTO b VALUES (${i}, ${i % 30})`);
  for (let i = 1; i <= 1000; i++) tx.exec(`INSERT INTO c VALUES (${i}, ${i % 30}, ${i})`);
  tx.commit();
  db.exec('CREATE INDEX ON a (k)');
}

// the slice-45/46/47 loss shape, with no WHERE: the numbers must not move.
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

test('slice 48: an equality on an indexed column narrows the estimate (selectivity)', () => {
  const db = Database.open(fresh('narrow'));
  seedNarrow(db);
  const sql = Q + ' WHERE a.k = 7';
  const r = db.explain(sql);
  // the estimate must count the matching keys, not the whole 3000-row chain:
  // a = 1 (one key), so the reversed order is cheaper:
  // written c,b,a = (1000+30) + 1000*30*1 = 31030 (a.k indexed -> probe = 1)
  // reversed a,b,c = (1+30) + 1*30*1000 = 30031 (c.k not indexed -> scan 1000)
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 1000 },
    { qual: 'b', rows: 30 },
    { qual: 'a', rows: 1 },
  ]);
  assert.deepEqual(r.joinOrder.cost, { written: 31030, reversed: 30031 });
  assert.equal(r.joinOrder.reason, 'cost-model');
  assert.equal(r.joinOrder.reordered, true);
  assert.deepEqual(r.joinOrder.chosen, ['a', 'b', 'c']);
  assert.equal(r.plan, 'cost-ordered');
  // and the query meant what it said
  assert.ok(db.query(sql).length > 0);
  db.close();
});

test('slice 48: the slice-47 numbers are unchanged when there is no WHERE (the contract)', () => {
  const db = Database.open(fresh('loss'));
  seedLoss(db);
  const r = db.explain(Q);
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 20000 },
    { qual: 'b', rows: 30 },
    { qual: 'a', rows: 3 },
  ]);
  assert.deepEqual(r.joinOrder.cost, { written: 620030, reversed: 1800033 });
  assert.equal(r.joinOrder.reason, 'cost-model-written-cheaper');
  assert.equal(r.plan, 'seq');
  assert.deepEqual(r.joinSteps, ['hash', 'index-nested-loop']);
  // explain() still does not scan the heap (slice 47)
  const s0 = db.heapRowsScanned;
  db.explain(Q);
  assert.equal(db.heapRowsScanned - s0, 0);
  db.close();
});

test('slice 48: a predicate on a non-indexed column falls back to the full count (not zero)', () => {
  const db = Database.open(fresh('nonidx'));
  seedNarrow(db);
  // a.v is not indexed, so the equality cannot narrow the count: the
  // estimate stays the full chain (3000) — never a silent 0.
  const sql = Q + ' WHERE a.v = 3';
  const r = db.explain(sql);
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 1000 },
    { qual: 'b', rows: 30 },
    { qual: 'a', rows: 3000 },
  ]);
  // written = (1000+30) + 1000*30*1 = 31030 (a.k indexed -> probe); reversed
  // = (3000+30) + 3000*30*1000 = 90003030, so the written order is kept.
  assert.deepEqual(r.joinOrder.cost, { written: 31030, reversed: 90003030 });
  assert.equal(r.joinOrder.reason, 'cost-model-written-cheaper');
  assert.equal(r.plan, 'seq');
  db.close();
});

test('slice 48: a WHERE on an unindexed big end leaves the count at the full table', () => {
  const db = Database.open(fresh('bigend'));
  seedNarrow(db);
  // c is not indexed on k, so a WHERE on c.k cannot narrow it: the c count
  // stays 1000. Pin the c-side predicate as the full-count fallback.
  const sql = Q + ' WHERE c.k = 7';
  const r = db.explain(sql);
  assert.deepEqual(r.joinOrder.rows, [
    { qual: 'c', rows: 1000 },
    { qual: 'b', rows: 30 },
    { qual: 'a', rows: 3000 },
  ]);
  assert.equal(r.plan, 'seq');
  db.close();
});
