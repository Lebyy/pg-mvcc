import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, PAGE_SIZE } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc43-')), name + '.db');

// a: build side, 60 rows, k = i % 6 (10 rows per key, no index).
// b: probe side, 120 rows, k = i % 6 (20 rows per key), single-column
// secondary index on b.k. The covering projection asks only for a.id and
// b.k: b.k is the ON column and the only projected column of the probe side,
// so the probe needs no heap row for b. 10 * 20 * 6 = 1200 output rows.
function seed(db) {
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT, v INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 60; i++) tx.exec(`INSERT INTO a VALUES (${i}, ${i % 6})`);
  for (let i = 1; i <= 120; i++) tx.exec(`INSERT INTO b VALUES (${i}, ${i % 6}, ${i * 10})`);
  tx.commit();
  db.exec('CREATE INDEX ON b (k)');
}

test('slice 43: a covering join projection reads the probe side from the index; only the build side touches the heap', () => {
  const db = Database.open(fresh('cover'));
  seed(db);
  const q = 'SELECT a.id, b.k FROM a JOIN b ON a.k = b.k';
  assert.equal(db.explain(q).join, 'index-nested-loop');
  // per-side proof, same snapshot: the build side (a) has no index and
  // reads its 60 heap rows; the probe side (b) has a single-column index on
  // k and the covering projection of the join must not read its heap rows.
  const buildBefore = db.heapRowsFetched;
  const buildRows = db.query('SELECT id, k FROM a');
  const buildHeap = db.heapRowsFetched - buildBefore;
  assert.equal(buildRows.length, 60);
  assert.equal(buildHeap, 60, 'the build side reads the heap — that side still pays');
  const before = db.heapRowsFetched;
  const rows = db.query(q);
  const total = db.heapRowsFetched - before;
  assert.equal(rows.length, 1200, '10 a rows x 20 b rows per key, 6 keys');
  // 60 build rows and 0 probe rows: the join's heapRowsFetched equals the
  // build side's own count, not 0 and not the whole probe table.
  assert.equal(total, buildHeap, 'the join fetches no heap row beyond the build side');
  db.close();
});

test('slice 43: the covering join returns the same row set and order as the index-nested-loop path', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  const q = 'SELECT a.id, b.k FROM a JOIN b ON a.k = b.k';
  const rows = db.query(q);
  const plain = db.query('SELECT a.id, b.k FROM a JOIN b ON a.k = b.k ORDER BY a.id, b.k');
  assert.deepEqual(rows, plain);
  assert.equal(rows.length, 1200);
  assert.deepEqual(rows[0], { 'a.id': 1, 'b.k': 1 });
  db.close();
});

test('slice 43: the covering probe walks index pages (pagesVisited > 0), it does not claim a seek', () => {
  const db = Database.open(fresh('pages'));
  seed(db);
  // Slice 44 re-derivation: a covering probe walks the directory page and
  // the data page(s) for each distinct probe key. The stride comes from the
  // image header, so a split that changes the directory is reflected here.
  const buf = readFileSync(db.indexPath('b', 'k'));
  const hdr = JSON.parse(buf.subarray(0, PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim());
  const distinct = new Set(db.query('SELECT DISTINCT a.k FROM a JOIN b ON a.k = b.k').map((r) => r['a.k'])).size;
  const before = db.pagesVisited;
  db.query('SELECT a.id, b.k FROM a JOIN b ON a.k = b.k');
  const visited = db.pagesVisited - before;
  assert.ok(visited > 0, 'the probe counts the index pages it visits');
  assert.ok(visited >= distinct, `one header read per distinct probe key at least: ${visited} >= ${distinct}`);
  assert.ok(visited <= distinct * (1 + (hdr.stride || 1)), `at most header + stride pages per key: ${visited} <= ${distinct} x ${1 + (hdr.stride || 1)}`);
  db.close();
});

test('slice 43: a projection with a column NOT in the index keeps the prior plan by name and still reads the probe heap', () => {
  const db = Database.open(fresh('negative'));
  seed(db);
  // v is not in the (k) index, so the probe must read the heap rows.
  const e = db.explain('SELECT a.id, b.v FROM a JOIN b ON a.k = b.k');
  assert.equal(e.join, 'index-nested-loop');
  assert.equal(e.joinSteps[0], 'index-nested-loop');
  const before = db.heapRowsFetched;
  const rows = db.query('SELECT a.id, b.v FROM a JOIN b ON a.k = b.k');
  assert.equal(rows.length, 1200);
  // 60 build rows + the probe side's 120 heap rows: the non-covering
  // projection pays for the heap, counted honestly.
  assert.ok(db.heapRowsFetched - before > 60, 'the non-covering projection still fetches probe heap rows');
  db.close();
});

test('slice 43: the build side is still the heap; only the probe side is covered', () => {
  const db = Database.open(fresh('side'));
  seed(db);
  const before = db.heapRowsFetched;
  db.query('SELECT a.id, b.k FROM a JOIN b ON a.k = b.k');
  assert.equal(db.heapRowsFetched - before, 60, 'the build side (a, no index) contributes exactly its 60 heap rows');
  db.close();
});

test('slice 43: every existing plan, order, join, joinKind, joinSteps, buildSide, builtSide and group value is unchanged by name', () => {
  const db = Database.open(fresh('shapes'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT)');
  for (let i = 1; i <= 300; i++) db.exec(`INSERT INTO t VALUES (${i}, ${i % 30}, ${(i * 7) % 97})`);
  db.exec('CREATE INDEX ON t (a)');
  db.exec('CREATE TABLE u (id INT PRIMARY KEY, a INT)');
  for (let i = 1; i <= 50; i++) db.exec(`INSERT INTO u VALUES (${i}, ${i})`);
  db.exec('CREATE INDEX ON u (a)');
  db.exec('CREATE TABLE n (id INT PRIMARY KEY, a INT, b INT)');
  db.exec('INSERT INTO n VALUES (1, 1, 1)');
  db.exec('INSERT INTO n VALUES (2, null, 2)');
  db.exec('CREATE INDEX ON n (a)');
  assert.equal(db.explain('SELECT * FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t WHERE id = 5').plan, 'index');
  assert.equal(db.explain('SELECT * FROM t WHERE a = 5').plan, 'secondary-index');
  assert.equal(db.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  assert.equal(db.explain('SELECT * FROM t ORDER BY a LIMIT 10').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a LIMIT 5').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM t WHERE a = 5 ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b, a LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b').order, 'sort');
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.a WHERE u.a = 5').joinSteps[0], 'index-nested-loop');
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.id WHERE t.a = 5').join, 'hash');
  assert.equal(db.explain('SELECT * FROM t CROSS JOIN u').join, 'nested-loop');
  assert.equal(db.explain('SELECT * FROM t CROSS JOIN u').joinKind, 'cross');
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.id').joinKind, 'inner');
  const h = db.explain('SELECT * FROM t JOIN u ON t.a = u.id WHERE t.a = 5');
  assert.equal(h.builtSide, 'right');
  assert.ok(h.buildSide === 'left' || h.buildSide === 'right');
  assert.equal(db.explain('SELECT a, COUNT(*) FROM t GROUP BY a').group, 'hash');
  db.close();
});
