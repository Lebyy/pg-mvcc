import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, PAGE_SIZE, crc32, HeapChecksumError } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc9-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function seeded(name, rows = 120) {
  const db = Database.open(fresh(name));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT, n INT)');
  for (let i = 1; i <= rows; i++) db.exec(`INSERT INTO t VALUES (${i}, 'v${i}', ${i})`);
  db.close();
  return db.file;
}

test('slice 9: a flipped byte in a heap page is detected at open with a named error', () => {
  const file = seeded('flip');
  const db = Database.open(file);
  const heapPath = join(db.dir, 'heap.pages');
  db.close();
  const buf = Buffer.from(readFileSync(heapPath));
  assert.ok(buf.length >= PAGE_SIZE, 'heap has at least one page');
  const target = buf.indexOf(Buffer.from('"n":7')) >= 0 ? buf.indexOf(Buffer.from('"n":7')) : 20;
  buf[target] ^= 0x01;
  writeFileSync(heapPath, buf);
  assert.throws(() => Database.open(file), (err) => {
    assert.ok(err instanceof HeapChecksumError, `expected HeapChecksumError, got ${err.name}`);
    assert.equal(err.name, 'HeapChecksumError');
    assert.equal(err.code, 'HEAP_CHECKSUM_MISMATCH');
    assert.equal(typeof err.page, 'number');
    assert.match(err.message, /heap\.pages/);
    return true;
  });
});

test('slice 9: open with recover:true rebuilds the heap from the WAL after a checksum failure', () => {
  const file = seeded('recover');
  const probe = Database.open(file);
  const heapPath = join(probe.dir, 'heap.pages');
  const expected = ids(probe.query('SELECT * FROM t'));
  probe.close();
  const buf = Buffer.from(readFileSync(heapPath));
  buf[24] ^= 0x5a;
  writeFileSync(heapPath, buf);
  assert.throws(() => Database.open(file));
  const db = Database.open(file, { recover: true });
  assert.deepEqual(ids(db.query('SELECT * FROM t')), expected);
  assert.equal(db.query('SELECT * FROM t WHERE id = 7')[0].n, 7);
  // the recovered heap is written with valid checksums and reopens cleanly
  db.exec('UPDATE t SET n = 70 WHERE id = 7');
  db.close();
  const again = Database.open(file);
  assert.equal(again.query('SELECT * FROM t WHERE id = 7')[0].n, 70);
  assert.deepEqual(ids(again.query('SELECT * FROM t')), expected);
  again.close();
});

test('slice 9: a clean heap carries a valid CRC32 trailer on every page and reopens without error', () => {
  const file = seeded('clean', 200);
  const db = Database.open(file);
  const buf = readFileSync(join(db.dir, 'heap.pages'));
  assert.equal(buf.length % PAGE_SIZE, 0);
  const pages = buf.length / PAGE_SIZE;
  assert.ok(pages >= 2, `expected several heap pages, got ${pages}`);
  for (let p = 0; p < pages; p++) {
    const page = buf.subarray(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
    const body = page.subarray(0, PAGE_SIZE - 8);
    const trailer = page.subarray(PAGE_SIZE - 8).toString('utf8');
    assert.equal(trailer, crc32(body).toString(16).padStart(8, '0'), `page ${p} trailer`);
  }
  assert.deepEqual(ids(db.query('SELECT * FROM t')), Array.from({ length: 200 }, (_, i) => i + 1));
  db.close();
  const again = Database.open(file);
  assert.equal(again.query('SELECT * FROM t WHERE id = 200')[0].v, 'v200');
  again.close();
});

test('slice 9: a truncated checksum region is detected and rebuilt from the WAL', () => {
  const file = seeded('trunc', 30);
  const probe = Database.open(file);
  const heapPath = join(probe.dir, 'heap.pages');
  const expected = ids(probe.query('SELECT * FROM t'));
  probe.close();
  const full = statSync(heapPath).size;
  assert.ok(full >= PAGE_SIZE);
  // cut the last 4 bytes: the final page no longer has a whole checksum region
  writeFileSync(heapPath, readFileSync(heapPath).subarray(0, full - 4));
  assert.throws(() => Database.open(file), (err) => {
    assert.ok(err instanceof HeapChecksumError);
    assert.equal(err.code, 'HEAP_PAGE_TRUNCATED');
    return true;
  });
  const db = Database.open(file, { recover: true });
  assert.deepEqual(ids(db.query('SELECT * FROM t')), expected);
  db.close();
  const again = Database.open(file);
  assert.deepEqual(ids(again.query('SELECT * FROM t')), expected);
  again.close();
});

test('slice 9: a page with a zeroed trailer (legacy image) still opens, and recovery survives an empty WAL', () => {
  const file = seeded('legacy', 10);
  const probe = Database.open(file);
  const heapPath = join(probe.dir, 'heap.pages');
  probe.close();
  // zero the trailers, as a pre-slice-9 image would have
  const buf = Buffer.from(readFileSync(heapPath));
  for (let p = 0; p < buf.length / PAGE_SIZE; p++) buf.fill(0, (p + 1) * PAGE_SIZE - 8, (p + 1) * PAGE_SIZE);
  writeFileSync(heapPath, buf);
  const legacy = Database.open(file);
  assert.equal(legacy.query('SELECT * FROM t WHERE id = 5')[0].v, 'v5');
  legacy.close();
  // checkpoint truncates the WAL, so a corrupted page after that cannot be
  // replayed: open must still fail loudly rather than return wrong rows
  const db = Database.open(file);
  db.checkpoint();
  db.close();
  const hb = Buffer.from(readFileSync(heapPath));
  hb[16] ^= 0xff;
  writeFileSync(heapPath, hb);
  assert.throws(() => Database.open(file), (err) => {
    assert.ok(err instanceof HeapChecksumError);
    return true;
  });
});
