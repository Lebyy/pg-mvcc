import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, PAGE_SIZE } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc42-')), name + '.db');

// 200 rows, g = i % 10: 20 rows per key 0..9, so g != 7 is 180 rows and the
// excluded set is ids 7, 17, ... 197 (20 ids) - computed here, not by a query.
function seed(db, n) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT)');
  const tx = db.transaction();
  for (let i = 1; i <= n; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 10}, ${i})`);
  tx.commit();
  db.exec('CREATE INDEX ON t (g)');
}

test('slice 42: SELECT g FROM t WHERE g != 7 is answered from the index with zero heap rows fetched', () => {
  const db = Database.open(fresh('proj'));
  seed(db, 200);
  const before = db.heapRowsFetched;
  const q = db.explain('SELECT g FROM t WHERE g != 7');
  assert.equal(q.plan, 'secondary-index');
  const rows = db.query('SELECT g FROM t WHERE g != 7');
  assert.equal(rows.length, 180, 'hand-computed: 200 rows minus the 20 with g = 7');
  assert.equal(db.heapRowsFetched - before, 0, 'no heap row was fetched for a != projection over the index');
  // every g value in the answer is one of 0..9 except 7, and each appears 20 times
  const counts = {};
  for (const r of rows) counts[r.g] = (counts[r.g] || 0) + 1;
  for (let g = 0; g <= 9; g++) {
    assert.equal(counts[g] || 0, g === 7 ? 0 : 20, `g = ${g} appears ${g === 7 ? 0 : 20} times`);
  }
  db.close();
});

test('slice 42: the != scan walks the index pages, so pagesVisited is at least the page count', () => {
  const db = Database.open(fresh('pages'));
  seed(db, 200);
  const pages = db.indexStats('t', 'g').pagesTotal;
  assert.ok(pages >= 1, 'the index image has at least one data page');
  // Slice 44 re-derivation: the page count is read from the image header
  // (which a split rewrites), not from a constant; the scan must still walk
  // every data page plus the header page.
  const buf = readFileSync(db.indexPath('t', 'g'));
  const hdr = JSON.parse(buf.subarray(0, PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim());
  assert.equal(hdr.pages, pages, 'the header page count matches indexStats');
  const before = db.pagesVisited;
  db.query('SELECT g FROM t WHERE g != 7');
  const visited = db.pagesVisited - before;
  assert.ok(visited >= pages, `pagesVisited ${visited} >= pagesTotal ${pages}`);
  assert.ok(visited >= 1 + pages, `the scan reads the header page too: ${visited} >= 1 + ${pages}`);
  db.close();
});

test('slice 42: SQL three-valued logic — a NULL key is NOT returned by != (it is unknown, not true)', () => {
  const db = Database.open(fresh('nulls'));
  seed(db, 200);
  db.exec('INSERT INTO t VALUES (201, null, 201)');
  const rows = db.query('SELECT id, g FROM t WHERE g != 7');
  // 200 non-NULL rows, 20 of them g = 7 -> 180; the NULL row is excluded
  assert.equal(rows.length, 180);
  assert.equal(rows.some((r) => r.id === 201), false, 'the NULL row is not returned by g != 7');
  assert.equal(rows.some((r) => r.g === null), false);
  // the same answer as a scan, and the NULL row IS still in the table
  assert.equal(db.query('SELECT id FROM t').length, 201);
  db.close();
});

test('slice 42: the != projection ignores a deleted row and returns an updated row once', () => {
  const db = Database.open(fresh('churn'));
  seed(db, 200);
  db.exec('DELETE FROM t WHERE id = 1');
  db.exec('DELETE FROM t WHERE id = 7');
  db.exec('UPDATE t SET g = 7 WHERE id = 2');
  db.exec('UPDATE t SET g = 3 WHERE id = 17');
  const before = db.heapRowsFetched;
  const rows = db.query('SELECT g FROM t WHERE g != 7');
  // 198 rows left; g = 7 is 20 - 1 (deleted 7) + 1 (id 2) - 1 (id 17) = 19
  assert.equal(rows.length, 179);
  assert.equal(rows.some((r) => r.g === 7), false, 'no row with g = 7 survives in the answer');
  assert.equal(db.heapRowsFetched - before, 0);
  db.close();
});

test('slice 42: unindexed and composite != still fall back to seq, and COUNT(*) keeps index-only', () => {
  const db = Database.open(fresh('fallback'));
  seed(db, 200);
  assert.equal(db.explain('SELECT n FROM t WHERE n != 7').plan, 'seq');
  assert.equal(db.query('SELECT n FROM t WHERE n != 7').length, 199);
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g != 7').plan, 'index-only');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g != 7')[0].c, 180);
  const c = Database.open(fresh('composite'));
  c.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT)');
  for (let i = 1; i <= 200; i++) c.exec(`INSERT INTO t VALUES (${i}, ${i % 10}, ${i})`);
  c.exec('CREATE INDEX ON t (g, n)');
  assert.equal(c.explain('SELECT g FROM t WHERE g != 3').plan, 'seq');
  assert.equal(c.query('SELECT g FROM t WHERE g != 3').length, 180);
  c.close();
  db.close();
});

test('slice 42: every prior plan, order, join and group value is unchanged by name', () => {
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
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE a = 5').plan, 'index-only');
  assert.equal(db.explain('SELECT * FROM t ORDER BY a LIMIT 10').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a LIMIT 5').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM t WHERE a = 5 ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b, a LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b').order, 'sort');
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.a WHERE u.a = 5').joinSteps[0], 'index-nested-loop');
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.id WHERE t.a = 5').join, 'hash');
  assert.equal(db.explain('SELECT * FROM t CROSS JOIN u').join, 'nested-loop');
  const h = db.explain('SELECT * FROM t JOIN u ON t.a = u.id WHERE t.a = 5');
  assert.equal(h.builtSide, 'right');
  assert.ok(h.buildSide === 'left' || h.buildSide === 'right');
  assert.equal(db.explain('SELECT a, COUNT(*) FROM t GROUP BY a').group, 'hash');
  db.close();
});
