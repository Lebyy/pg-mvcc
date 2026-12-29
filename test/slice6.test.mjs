import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, truncateSync, statSync, openSync, readSync, closeSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc6-')), name + '.db');
const walPath = (db) => join(db.dir, 'wal.log');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  db.exec("INSERT INTO t VALUES (2, 'two')");
  db.exec("INSERT INTO t VALUES (3, 'three')");
}

test('slice 6: WAL records are framed with LSN, byte length and a CRC32 over the payload', () => {
  const db = Database.open(fresh('frame'));
  seed(db);
  const lines = readFileSync(walPath(db), 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.length >= 4, 'one record per transaction');
  for (const line of lines) {
    const rec = JSON.parse(line);
    assert.equal(typeof rec.lsn, 'number');
    assert.equal(typeof rec.len, 'number');
    assert.match(rec.crc, /^[0-9a-f]{8}$/);
    const payload = JSON.stringify(rec.payload);
    assert.equal(Buffer.byteLength(payload, 'utf8'), rec.len, 'len is the payload byte length');
    assert.equal(crc32(Buffer.from(payload, 'utf8')).toString(16).padStart(8, '0'), rec.crc, 'crc matches the payload');
    assert.ok(rec.payload.ops.length > 0);
  }
  db.close();
});

test('slice 6: the WAL bytes are deterministic across two identical runs', () => {
  const a = Database.open(fresh('det-a'));
  const b = Database.open(fresh('det-b'));
  for (const db of [a, b]) seed(db);
  a.close();
  b.close();
  const wa = readFileSync(walPath(a));
  const wb = readFileSync(walPath(b));
  assert.ok(wa.length > 0);
  assert.equal(Buffer.compare(wa, wb), 0, 'identical ops produce identical WAL bytes');
});

function frame(lsn, xid, ops) {
  const payload = { xid, commit: true, ops };
  const text = JSON.stringify(payload);
  return JSON.stringify({ lsn, len: Buffer.byteLength(text, 'utf8'), crc: crc32(Buffer.from(text, 'utf8')).toString(16).padStart(8, '0'), payload }) + '\n';
}
const meta = (db) => JSON.parse(readFileSync(join(db.dir, 'meta.json'), 'utf8'));

test('slice 6: a torn tail (half-written last record) is dropped on replay and the segment is truncated to the last valid frame', () => {
  const file = fresh('torn');
  const db = Database.open(file);
  seed(db);
  db.checkpoint(); // heap holds 1..3, WAL empty
  const m = meta(db);
  db.close();
  // a valid frame for an insert that reached the WAL but not the heap, then a
  // half-written frame, exactly as a crash mid-append leaves the segment
  const good = frame(m.appliedLsn + 1, m.nextXid, [{ kind: 'insert', table: 't', values: [4, 'four'], xid: m.nextXid }]);
  const bad = frame(m.appliedLsn + 2, m.nextXid + 1, [{ kind: 'insert', table: 't', values: [5, 'five'], xid: m.nextXid + 1 }]);
  writeFileSync(walPath(db), good + bad.slice(0, Math.floor(bad.length / 2)));
  const again = Database.open(file);
  assert.deepEqual(ids(again.query('SELECT * FROM t')), [1, 2, 3, 4]);
  const after = readFileSync(walPath(db), 'utf8');
  assert.equal(after, good, 'the segment is trimmed back to the last whole frame');
  // and the next write continues the LSN sequence without a gap
  again.exec("INSERT INTO t VALUES (6, 'six')");
  again.close();
  const third = Database.open(file);
  assert.deepEqual(ids(third.query('SELECT * FROM t')), [1, 2, 3, 4, 6]);
  third.close();
});

test('slice 6: a corrupted payload is caught by the CRC and replay stops before it', () => {
  const file = fresh('crc');
  const db = Database.open(file);
  seed(db);
  db.checkpoint();
  const m = meta(db);
  db.close();
  const good = frame(m.appliedLsn + 1, m.nextXid, [{ kind: 'insert', table: 't', values: [4, 'four'], xid: m.nextXid }]);
  const badLine = frame(m.appliedLsn + 2, m.nextXid + 1, [{ kind: 'insert', table: 't', values: [5, 'five'], xid: m.nextXid + 1 }]);
  const bad = JSON.parse(badLine);
  // flip one payload value without fixing the CRC: the frame must be rejected
  bad.payload.ops[0].values[1] = 'FIVE';
  writeFileSync(walPath(db), good + JSON.stringify(bad) + '\n');
  const again = Database.open(file);
  assert.deepEqual(ids(again.query('SELECT * FROM t')), [1, 2, 3, 4]);
  assert.equal(readFileSync(walPath(db), 'utf8'), good, 'the bad frame is truncated away');
  again.close();
});

test('slice 6: opening a WAL-only suffix replays it without rewriting heap.pages', () => {
  const file = fresh('heap');
  const db = Database.open(file);
  seed(db);
  db.checkpoint(); // heap now holds rows 1..3, WAL is empty
  db.exec("INSERT INTO t VALUES (4, 'four')"); // WAL-only suffix
  db.close();
  const heapBefore = readFileSync(join(db.dir, 'heap.pages'));
  const again = Database.open(file);
  assert.deepEqual(ids(again.query('SELECT * FROM t')), [1, 2, 3, 4]);
  assert.equal(Buffer.compare(readFileSync(join(db.dir, 'heap.pages')), heapBefore), 0, 'open() did not rewrite the heap');
  again.close();
});
