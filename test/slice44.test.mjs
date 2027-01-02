import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, PAGE_SIZE } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc44-')), name + '.db');

// The data pages of an index image, as raw strings, and their byte sizes.
function pageInfo(db, table, col) {
  const buf = readFileSync(db.indexPath(table, col));
  const header = JSON.parse(buf.subarray(0, PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim());
  const pages = [];
  for (let p = 0; p < header.pages; p++) {
    const off = (p + 1) * PAGE_SIZE;
    pages.push(buf.subarray(off, off + PAGE_SIZE).toString('utf8').replace(/\u0000+$/, ''));
  }
  return { header, pages, bytes: buf.length };
}

// A data page must hold its slots inside one page: its own text length, as
// stored, is the page size. Today a slot whose version chain is long is
// written into one page regardless and silently truncated on disk.
function maxSlotBytes(db, table, col) {
  const idx = db._index(table, col);
  idx._sync();
  const chunks = db._indexChunks(idx);
  return { chunks: chunks.length, max: Math.max(...chunks.map((c) => Buffer.byteLength(c, 'utf8'))) };
}

function seedHot(db, n, key = 7) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, k INT)');
  const tx = db.transaction();
  for (let i = 1; i <= n; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${key})`);
  tx.commit();
  db.exec('CREATE INDEX ON t (k)');
}

test('slice 44: no data page exceeds the page capacity, and every key is found after reopen', () => {
  // 3000 rows on 20 keys: each key carries 150 versions, which today is a
  // ~5.9 KB slot frame written into a 4 KB page.
  const f = fresh('hot20');
  const db = Database.open(f);
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, k INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 3000; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 20})`);
  tx.commit();
  db.exec('CREATE INDEX ON t (k)');
  const { max, chunks } = maxSlotBytes(db, 't', 'k');
  assert.ok(max <= PAGE_SIZE, `largest slot frame ${max} bytes must fit one ${PAGE_SIZE}-byte page`);
  const keys = db._index('t', 'k').keys.slice();
  assert.equal(keys.length, 20);
  db.close();

  const db2 = Database.open(f);
  const found = keys.filter((k) => db2.indexLookup('t', 'k', k) !== null);
  assert.equal(found.length, 20, `indexLookup must find all 20 keys after reopen, found ${found.length}`);
  assert.equal(db2.query('SELECT COUNT(*) AS n FROM t')[0].n, 3000);
  assert.equal(db2.indexStats('t', 'k').pagesTotal, chunks, 'reopen keeps the split page count');
  db2.close();
});

test('slice 44: an insert-heavy hot key splits across pages and reloads with the full key set', () => {
  const f = fresh('hot1');
  const db = Database.open(f);
  seedHot(db, 800, 7);
  const { max, chunks } = maxSlotBytes(db, 't', 'k');
  assert.ok(chunks > 1, `one key with 800 versions must split across pages, got ${chunks} page(s)`);
  assert.ok(max <= PAGE_SIZE, `largest slot frame ${max} bytes must fit one ${PAGE_SIZE}-byte page`);
  db.close();

  const db2 = Database.open(f);
  const hit = db2.indexLookup('t', 'k', 7);
  assert.ok(hit, 'the hot key is found after reopen');
  assert.equal(hit.versions.length, 800, 'the full version chain survives the split');
  assert.equal(db2.query('SELECT COUNT(*) AS n FROM t WHERE k = 7')[0].n, 800);
  db2.close();
});

test('slice 44: a split preserves the full key set and key order before and after the flush, NULL placement included', () => {
  const f = fresh('order');
  const db = Database.open(f);
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, k INT)');
  const tx = db.transaction();
  for (let i = 1; i <= 60; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 5})`);
  tx.exec('INSERT INTO t VALUES (61, NULL)');
  tx.exec('INSERT INTO t VALUES (62, NULL)');
  tx.commit();
  db.exec('CREATE INDEX ON t (k)');
  // churn: make several keys' version chains large enough to split
  for (let r = 1; r <= 40; r++) {
    const t = db.transaction();
    for (let i = 1; i <= 60; i++) t.exec(`UPDATE t SET k = ${i % 5} WHERE id = ${i}`);
    t.commit();
  }
  const before = db._index('t', 'k').keys.slice();
  db.checkpoint();
  const s = db.indexStats('t', 'k');
  assert.ok(s.pagesTotal > 5, `the churned image must split, got ${s.pagesTotal} pages`);
  const onDisk = db.indexLookup('t', 'k', null);
  assert.ok(onDisk, 'the NULL key is on disk after the split');
  db.close();

  const db2 = Database.open(f);
  const after = db2._index('t', 'k').keys.slice();
  assert.deepEqual(after, before, 'the key set and its order are identical before and after the flush');
  assert.equal(after[after.length - 1], null, 'NULL keeps its end placement in key order');
  assert.equal(db2.indexLookup('t', 'k', null).versions.length, onDisk.versions.length);
  // every non-NULL key still resolves to its chain
  for (const k of [0, 1, 2, 3, 4]) {
    assert.ok(db2.indexLookup('t', 'k', k), `key ${k} is found after reopen`);
  }
  db2.close();
});

test('slice 44: pagesTotal grows with version count once a page splits', () => {
  const sizes = [100, 400, 800];
  const pages = sizes.map((n) => {
    const db = Database.open(fresh('grow' + n));
    seedHot(db, n, 7);
    const p = db.indexStats('t', 'k').pagesTotal;
    db.close();
    return p;
  });
  assert.ok(pages[1] > pages[0], `400 versions must use more pages than 100: ${pages[1]} vs ${pages[0]}`);
  assert.ok(pages[2] > pages[1], `800 versions must use more pages than 400: ${pages[2]} vs ${pages[1]}`);
});

test('slice 44: delete-driven rebalance shrinks pagesTotal on the next image write', () => {
  const f = fresh('del');
  const db = Database.open(f);
  seedHot(db, 300, 7);
  // 400 superseded versions on one key: the chain grows past a page.
  for (let r = 0; r < 400; r++) {
    const tx = db.transaction();
    tx.exec('UPDATE t SET k = 7 WHERE id = 1');
    tx.commit();
  }
  const grown = db.indexStats('t', 'k').pagesTotal;
  assert.ok(grown > 1, `expected a split image, got ${grown} page(s)`);
  // MVCC keeps superseded versions until vacuum; the rebalance happens on
  // the next image write after vacuum drops them. (DELETE leaves a tombstone
  // as the newest version, so the chain length is unchanged by DELETE alone.)
  const dropped = db.vacuum();
  assert.equal(dropped, 400, 'vacuum drops the 400 superseded versions');
  db.checkpoint();
  const after = db.indexStats('t', 'k').pagesTotal;
  assert.ok(after < grown, `vacuuming 400 versions must shrink the image: ${grown} -> ${after}`);
  assert.equal(db.query('SELECT COUNT(*) AS n FROM t WHERE k = 7')[0].n, 300);
  db.close();
  const db2 = Database.open(f);
  assert.equal(db2.query('SELECT COUNT(*) AS n FROM t WHERE k = 7')[0].n, 300);
  assert.equal(db2.indexStats('t', 'k').pagesTotal, after);
  db2.close();
});

test('slice 44: every prior plan, order, join, joinKind, joinSteps, buildSide, builtSide and group value is unchanged by name', () => {
  const db = Database.open(fresh('plans'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 0, 3, 'alpha')");
  db.exec("INSERT INTO t VALUES (2, 1, 1, 'beta')");
  db.exec("INSERT INTO t VALUES (3, 2, 2, 'alpha')");
  db.exec("INSERT INTO t VALUES (4, 3, 4, null)");
  db.exec("INSERT INTO t VALUES (5, 4, 2, 'gamma')");
  db.exec("INSERT INTO t VALUES (6, 5, 1, 'beta')");
  db.exec('CREATE INDEX ON t (v)');
  const plan = (q) => db.explain(q).plan;
  const order = (q) => db.explain(q).order;
  // plans by name
  assert.equal(plan('SELECT COUNT(*) AS c FROM t'), 'index-only');
  assert.equal(plan('SELECT * FROM t WHERE id = 5'), 'index');
  assert.equal(plan('SELECT * FROM t WHERE v = \'alpha\''), 'secondary-index');
  assert.equal(plan('SELECT * FROM t WHERE n = 5'), 'seq');
  assert.equal(plan('SELECT v FROM t WHERE v != \'alpha\''), 'secondary-index');
  assert.equal(plan('SELECT v FROM t WHERE n != 7'), 'seq');
  // orders by name (the five live values): NULL-bearing index -> -null,
  // DESC -> stream, two-key -> merge, plain index without NULL -> stream,
  // non-indexed -> top-n, no LIMIT -> sort
  assert.equal(order('SELECT * FROM t ORDER BY v LIMIT 3'), 'index-limit-stream-null');
  assert.equal(order('SELECT * FROM t ORDER BY v DESC LIMIT 3'), 'index-limit-stream-null');
  assert.equal(order('SELECT * FROM t ORDER BY n LIMIT 3'), 'top-n');
  assert.equal(order('SELECT * FROM t ORDER BY v'), 'sort');
  // a NULL-free index: the ordered cursor reports index-limit-stream
  const d2 = Database.open(fresh('plans2'));
  d2.exec('CREATE TABLE u (id INT PRIMARY KEY, a INT, b INT)');
  const tu = d2.transaction();
  for (let i = 1; i <= 40; i++) tu.exec(`INSERT INTO u VALUES (${i}, ${i % 10}, ${i})`);
  tu.commit();
  d2.exec('CREATE INDEX ON u (a)');
  assert.equal(d2.explain('SELECT * FROM u ORDER BY a LIMIT 3').order, 'index-limit-stream');
  assert.equal(d2.explain('SELECT * FROM u ORDER BY a DESC LIMIT 3').order, 'index-limit-stream');
  assert.equal(d2.explain('SELECT * FROM u ORDER BY a, b LIMIT 3').order, 'index-limit-merge');
  assert.equal(d2.explain('SELECT * FROM u ORDER BY b LIMIT 3').order, 'top-n');
  // composite index on its own table: a != over the trailing column is a heap scan
  d2.exec('CREATE TABLE tc (id INT PRIMARY KEY, g INT, n INT)');
  const tc = d2.transaction();
  for (let i = 1; i <= 40; i++) tc.exec(`INSERT INTO tc VALUES (${i}, ${i % 10}, ${i})`);
  tc.commit();
  d2.exec('CREATE INDEX ON tc (g, n)');
  assert.equal(d2.explain('SELECT g FROM tc WHERE n != 7').plan, 'seq');
  // join shapes by name
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT, vv INT)');
  const jt = db.transaction();
  for (let i = 1; i <= 40; i++) jt.exec(`INSERT INTO a VALUES (${i}, ${i % 4})`);
  for (let i = 1; i <= 80; i++) jt.exec(`INSERT INTO b VALUES (${i}, ${i % 4}, ${i})`);
  jt.commit();
  db.exec('CREATE INDEX ON b (k)');
  const j = db.explain('SELECT a.id, b.k FROM a JOIN b ON a.k = b.k');
  assert.equal(j.join, 'index-nested-loop');
  assert.equal(j.joinKind, 'inner');
  assert.deepEqual(j.joinSteps, ['index-nested-loop']);
  assert.equal(j.buildSide, null, 'buildSide is reported for the hash join only');
  assert.equal(j.builtSide, null);
  const jc = db.explain('SELECT * FROM a CROSS JOIN b');
  assert.equal(jc.join, 'nested-loop');
  assert.equal(jc.joinKind, 'cross');
  const jh = db.explain('SELECT * FROM a JOIN b ON a.id = b.id');
  assert.equal(jh.join, 'hash');
  assert.equal(jh.buildSide, 'left');
  assert.equal(jh.builtSide, 'right');
  const jg = db.explain('SELECT a.k, COUNT(*) AS c FROM a JOIN b ON a.k = b.k GROUP BY a.k');
  assert.equal(jg.join, 'index-nested-loop');
  assert.equal(jg.group, 'hash');
  // a grouped single-table query reports the same group value
  assert.equal(db.explain('SELECT g, COUNT(*) AS c FROM t GROUP BY g').group, 'hash');
  db.close();
  d2.close();
});
