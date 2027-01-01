import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, PAGE_SIZE } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc36-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);
const walPath = (db) => join(db.dir, 'wal.log');
const walFrames = (db) => readFileSync(walPath(db), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function big(db, rows = 160) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT, n INT)');
  const tx = db.transaction();
  for (let i = 1; i <= rows; i++) tx.exec(`INSERT INTO t VALUES (${i}, 'v${i}', ${i})`);
  tx.commit();
  db.exec('CREATE INDEX ON t (v)');
}

test('slice 36: a crash after commit, before the index flush, restores the index from the WAL without a heap rebuild', () => {
  const file = fresh('crash');
  const db = Database.open(file);
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'a')");
  db.exec("INSERT INTO t VALUES (2, 'b')");
  db.checkpoint(); // heap + index image durable at lsn 3
  const stale = Buffer.from(readFileSync(db.indexPath('t')));
  db.exec("INSERT INTO t VALUES (3, 'c')");
  db.exec("INSERT INTO t VALUES (4, 'd')");
  db.exec("INSERT INTO t VALUES (5, 'e')");
  db.close();
  // the index image the crash left behind: still the pre-commit image
  writeFileSync(db.indexPath('t'), stale);
  const again = Database.open(file);
  const stats = again.indexStats('t');
  // the index is right ...
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id > 0')), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id >= 3 AND id <= 4')), [3, 4]);
  // ... and it came from the WAL, not from a heap rebuild
  assert.equal(stats.source, 'disk', 'the stale image is restored, not rebuilt');
  assert.equal(stats.replayedFromWal, 1, 'one index image replayed from the WAL');
  assert.equal(stats.rebuiltFromHeap, 0, 'no heap rebuild was needed');
  // the WAL really carries index-page frames, not just heap ops
  const frames = walFrames(again);
  const indexFrames = frames.filter((f) => (f.payload.ops || []).some((op) => op.kind === 'index-page'));
  assert.ok(indexFrames.length >= 1, `expected index-page WAL frames, got ${indexFrames.length}`);
  again.close();
});

test('slice 36: the index-page WAL frame carries whole pages and the applied lsn', () => {
  const db = Database.open(fresh('frame'));
  big(db, 60);
  const frames = walFrames(db);
  const pages = frames.flatMap((f) => (f.payload.ops || []).filter((op) => op.kind === 'index-page'));
  assert.ok(pages.length >= 1, 'index-page ops exist');
  const op = pages[pages.length - 1];
  assert.equal(typeof op.table, 'string');
  assert.equal(typeof op.appliedLsn, 'number');
  assert.ok(Array.isArray(op.pages) && op.pages.length >= 1, 'page payloads present');
  assert.ok(op.pages.every((p) => typeof p === 'string' && p.length > 0), 'each page is a JSON chunk');
  db.close();
});

test('slice 36: one flipped byte inside an index data page repairs that page from the WAL, not the whole index', () => {
  const file = fresh('flip');
  const db = Database.open(file);
  big(db, 160);
  const path = db.indexPath('t', 'v');
  const total = db.indexStats('t', 'v').pagesTotal;
  assert.ok(total >= 3, `expected a multi-page index, got ${total}`);
  db.close();
  const bytes = Buffer.from(readFileSync(path));
  const off = 2 * PAGE_SIZE + 20; // inside data page 1 (page 0 is the header)
  bytes[off] ^= 0x5a;
  writeFileSync(path, bytes);
  const again = Database.open(file);
  const stats = again.indexStats('t', 'v');
  assert.equal(stats.source, 'disk', 'the flipped page was repaired, not the whole index rebuilt');
  assert.equal(stats.pagesRepaired, 1, 'exactly the corrupted page was repaired');
  assert.equal(stats.pagesTotal, total, 'the other pages were not rewritten');
  assert.equal(stats.rebuiltFromHeap, 0, 'no whole-index rebuild from the heap');
  assert.equal(again.query('SELECT * FROM t WHERE v = \'v7\'')[0].n, 7);
  assert.equal(again.query('SELECT * FROM t WHERE id = 160')[0].v, 'v160');
  // the repaired page is durable: a second reopen needs no repair
  again.close();
  const third = Database.open(file);
  const st3 = third.indexStats('t', 'v');
  assert.equal(st3.pagesRepaired, 0);
  assert.equal(st3.rebuiltFromHeap, 0);
  assert.equal(st3.source, 'disk');
  third.close();
});

test('slice 36: a clean reopen replays and rebuilds nothing', () => {
  const file = fresh('clean');
  const db = Database.open(file);
  big(db, 60);
  db.close();
  const again = Database.open(file);
  const stats = again.indexStats('t');
  assert.equal(stats.replayedFromWal, 0);
  assert.equal(stats.rebuiltFromHeap, 0);
  assert.equal(stats.pagesRepaired, 0);
  assert.equal(stats.source, 'disk');
  again.close();
});

test('slice 36: an unusable index image (truncated) still falls back to a heap rebuild, counted separately', () => {
  const file = fresh('trunc');
  const db = Database.open(file);
  big(db, 60);
  const path = db.indexPath('t');
  db.checkpoint(); // the WAL segment is truncated, so no WAL copy of the image remains
  db.close();
  writeFileSync(path, readFileSync(path).subarray(0, PAGE_SIZE + 100));
  const again = Database.open(file);
  const stats = again.indexStats('t');
  assert.equal(stats.rebuiltFromHeap, 1, 'the rebuild path is still there and counted');
  assert.equal(stats.replayedFromWal, 0);
  assert.equal(stats.pagesRepaired, 0);
  assert.equal(again.query('SELECT * FROM t WHERE id = 3')[0].v, 'v3');
  again.close();
});

test('slice 36: every existing explain() shape keeps its value by name after the WAL change', () => {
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
  assert.equal(db.explain('SELECT * FROM t WHERE a = 5 ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT * FROM t ORDER BY a LIMIT 10').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT * FROM t ORDER BY a LIMIT 10').plan, 'secondary-index');
  assert.equal(db.explain('SELECT * FROM t WHERE b = 5 ORDER BY a, b LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b, a LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t WHERE id = 5').plan, 'index');
  assert.equal(db.explain('SELECT * FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b').order, 'sort');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a LIMIT 5').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a, b LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM n WHERE a = 1 ORDER BY a, b LIMIT 5').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.a WHERE u.a = 5').joinSteps[0], 'index-nested-loop');
  db.close();
});
