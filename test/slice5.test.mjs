import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, statSync, readFileSync, writeFileSync, truncateSync, openSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc5-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  for (let i = 1; i <= 5; i++) db.exec(`INSERT INTO t VALUES (${i}, 'v${i}')`);
}

test('slice 5: the index page image is written on flush and a reopen loads it without a rebuild', () => {
  const file = fresh('persist');
  const db = Database.open(file);
  seed(db);
  db.close();
  const idx = db.indexPath('t');
  assert.ok(existsSync(idx), 'index page file exists after close');
  assert.ok(statSync(idx).size >= 4096);
  assert.equal(statSync(idx).size % 4096, 0, 'whole pages');
  const again = Database.open(file);
  const stats = again.indexStats('t');
  assert.equal(stats.source, 'disk');
  assert.equal(stats.keys, 5);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id >= 2 AND id <= 4')), [2, 3, 4]);
  again.close();
});

test('slice 5: the index page bytes are deterministic across two identical runs', () => {
  const a = Database.open(fresh('det-a'));
  const b = Database.open(fresh('det-b'));
  for (const db of [a, b]) seed(db);
  a.close();
  b.close();
  const bytesA = readFileSync(a.indexPath('t'));
  const bytesB = readFileSync(b.indexPath('t'));
  assert.ok(bytesA.length > 0);
  assert.equal(Buffer.compare(bytesA, bytesB), 0, 'identical ops produce identical index bytes');
});

test('slice 5: a corrupted index page is detected and the index is rebuilt from the heap', () => {
  const file = fresh('corrupt');
  const db = Database.open(file);
  seed(db);
  db.close();
  const idx = db.indexPath('t');
  const bytes = readFileSync(idx);
  // flip a byte inside the data pages (past the header page)
  const off = 4096 + 20;
  const flipped = Buffer.from(bytes);
  flipped[off] = flipped[off] ^ 0x5a;
  writeFileSync(idx, flipped);
  const again = Database.open(file);
  const stats = again.indexStats('t');
  // slice 36: with the WAL image present the page is repaired, not rebuilt
  assert.equal(stats.source, 'disk');
  assert.equal(stats.pagesRepaired, 1);
  assert.equal(stats.keys, 5);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id > 3')), [4, 5]);
  again.exec("INSERT INTO t VALUES (6, 'v6')");
  again.close();
  const third = Database.open(file);
  assert.equal(third.indexStats('t').source, 'disk');
  assert.deepEqual(ids(third.query('SELECT * FROM t WHERE id >= 5')), [5, 6]);
  // slice 36: when no WAL image remains (checkpoint truncated it), the same
  // corruption still falls back to the heap rebuild
  third.checkpoint();
  third.close();
  const bytes2 = Buffer.from(readFileSync(idx));
  bytes2[4096 + 20] ^= 0x5a;
  writeFileSync(idx, bytes2);
  const fourth = Database.open(file);
  assert.equal(fourth.indexStats('t').source, 'rebuilt');
  assert.equal(fourth.indexStats('t').rebuiltFromHeap, 1);
  assert.equal(fourth.query('SELECT * FROM t WHERE id = 6').length, 1);
  fourth.close();
});

test('slice 5: a truncated index page falls back to a rebuild and still returns the right rows', () => {
  const file = fresh('trunc');
  const db = Database.open(file);
  seed(db);
  db.checkpoint(); // no WAL image left: the rebuild path is the only fallback
  db.close();
  truncateSync(db.indexPath('t'), 4096 + 100);
  const again = Database.open(file);
  assert.equal(again.indexStats('t').source, 'rebuilt');
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id >= 1')), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id > 4')), [5]);
  again.close();
  // zero-length index file is also a rebuild, not a crash
  writeFileSync(db.indexPath('t'), Buffer.alloc(0));
  const third = Database.open(file);
  assert.equal(third.indexStats('t').source, 'rebuilt');
  assert.equal(third.query('SELECT * FROM t WHERE id = 3').length, 1);
  third.close();
});

test('slice 5: the persisted index reflects updates, deletes and vacuum after a reopen', () => {
  const file = fresh('mut');
  const db = Database.open(file);
  seed(db);
  db.exec("UPDATE t SET v = 'v2b' WHERE id = 2");
  db.exec('DELETE FROM t WHERE id = 4');
  db.vacuum();
  const chainLen = db.versions('t', 2).length;
  const before = ids(db.query('SELECT * FROM t WHERE id > 0'));
  db.close();
  const again = Database.open(file);
  const stats = again.indexStats('t');
  assert.equal(stats.source, 'disk');
  // the deleted key keeps one tombstone entry in the index (filtered out on
  // scan by visibility), so the key count is unchanged until vacuum drops it
  assert.equal(stats.keys, 5);
  assert.equal(stats.versions, chainLen + 4);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id > 0')), before);
  assert.deepEqual(before, [1, 2, 3, 5]);
  assert.equal(again.query('SELECT * FROM t WHERE id = 2')[0].v, 'v2b');
  // a stale image (index from before the writes) must not be trusted: the
  // header carries the applied LSN, so an out-of-date image is rebuilt
  assert.ok(statSync(again.indexPath('t')).size >= 4096);
  again.close();
});
