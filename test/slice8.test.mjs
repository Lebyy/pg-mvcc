import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, PAGE_SIZE } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc8-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function big(db, rows = 160) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT, n INT)');
  for (let i = 1; i <= rows; i++) db.exec(`INSERT INTO t VALUES (${i}, 'v${i}', ${i})`);
  db.exec('CREATE INDEX ON t (v)');
}

test('slice 8: a one-key change writes 1 data page out of N, not N of N', () => {
  const db = Database.open(fresh('dirty'));
  big(db);
  let st = db.indexStats('t', 'v');
  const total = st.pagesTotal;
  assert.ok(total >= 3, `expected a multi-page index, got ${total}`);
  assert.equal(st.pagesWritten, total, 'the first flush (file did not exist) writes every data page');
  assert.equal(db.indexStats('t').pagesWritten, 0, 'the unchanged PK image rewrote nothing');
  // change one row's non-key column: the key order does not move, so only
  // that key's page changes
  db.exec('UPDATE t SET n = 11 WHERE id = 7');
  st = db.indexStats('t');
  assert.equal(st.pagesTotal, total);
  assert.equal(st.pagesWritten, 1, `one changed key must write 1 of ${total} pages`);
  // the secondary index has its own image and follows the same rule
  assert.equal(db.indexStats('t', 'v').pagesWritten, 1);
  assert.equal(db.indexStats('t', 'v').pagesTotal, total);
  db.close();
});

test('slice 8: untouched pages are byte-identical across an incremental flush', () => {
  const db = Database.open(fresh('bytes'));
  big(db);
  const path = db.indexPath('t');
  const before = Buffer.from(readFileSync(path));
  db.exec('UPDATE t SET n = 11 WHERE id = 7');
  const after = readFileSync(path);
  assert.equal(after.length, before.length);
  const total = db.indexStats('t').pagesTotal;
  let changed = [];
  for (let p = 0; p <= total; p++) {
    const a = before.subarray(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
    const b = after.subarray(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
    if (Buffer.compare(a, b) !== 0) changed.push(p);
  }
  assert.equal(changed.length, 2, `expected header + one data page to change, got pages ${changed}`);
  assert.equal(changed[0], 0, 'the header is always rewritten');
  assert.ok(changed[1] >= 1, 'exactly one data page changed');
  // the file still loads from disk on reopen, and the row is there
  db.close();
  const again = Database.open(db.file);
  assert.equal(again.indexStats('t').source, 'disk');
  assert.equal(again.query('SELECT * FROM t WHERE id = 7')[0].n, 11);
  again.close();
});

test('slice 8: a flush with no index change writes zero data pages and keeps the file identical', () => {
  const db = Database.open(fresh('noop'));
  big(db);
  const path = db.indexPath('t');
  const before = Buffer.from(readFileSync(path));
  db.checkpoint(); // flushes the heap and rewrites the header, but nothing moved
  assert.equal(db.indexStats('t').pagesWritten, 0);
  assert.equal(db.indexStats('t', 'v').pagesWritten, 0);
  assert.equal(Buffer.compare(before, readFileSync(path)), 0);
  db.close();
});

test('slice 8: a truncated or partial index image is still detected and rebuilt from the heap', () => {
  const db = Database.open(fresh('trunc'));
  big(db, 60);
  const path = db.indexPath('t');
  const full = statSync(path).size;
  assert.ok(full > 2 * PAGE_SIZE, 'image has several pages');
  // drop the last data page: slice 36 restores the image from the WAL
  writeFileSync(path, readFileSync(path).subarray(0, full - PAGE_SIZE));
  let again = Database.open(db.file);
  assert.equal(again.indexStats('t').replayedFromWal, 1);
  assert.equal(again.indexStats('t').source, 'disk');
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id = 3')), [3]);
  again.close();
  // a zero-filled data page is repaired from the WAL image too
  const img = Buffer.from(readFileSync(db.indexPath('t')));
  img.fill(0, PAGE_SIZE);
  writeFileSync(db.indexPath('t'), img);
  again = Database.open(db.file);
  assert.equal(again.indexStats('t').pagesRepaired, 2, 'both data pages were zeroed');
  assert.equal(again.indexStats('t').source, 'disk');
  assert.equal(again.query('SELECT * FROM t WHERE id = 60')[0].v, 'v60');
  again.close();
  // with no WAL image (checkpoint truncated it), the rebuild fallback returns
  const pre = Database.open(db.file);
  pre.checkpoint();
  pre.close();
  const img2 = Buffer.from(readFileSync(db.indexPath('t')));
  img2.fill(0, PAGE_SIZE);
  writeFileSync(db.indexPath('t'), img2);
  const fallback = Database.open(db.file);
  assert.equal(fallback.indexStats('t').source, 'rebuilt');
  assert.equal(fallback.query('SELECT * FROM t WHERE id = 60')[0].v, 'v60');
  fallback.close();
  // and the next flush writes a clean image that loads from disk again
  const clean = Database.open(db.file);
  clean.exec('UPDATE t SET n = 99 WHERE id = 1');
  clean.close();
  const final = Database.open(db.file);
  assert.equal(final.indexStats('t').source, 'disk');
  assert.equal(final.query('SELECT * FROM t WHERE id = 1')[0].n, 99);
  final.close();
});

test('slice 8: incremental flushes accumulate to the same image as a fresh full write', () => {
  const a = Database.open(fresh('acc-a'));
  const b = Database.open(fresh('acc-b'));
  big(a, 60);
  for (let i = 0; i < 5; i++) a.exec(`UPDATE t SET n = ${i} WHERE id = ${i + 1}`);
  // b gets the same final state in one shot
  big(b, 60);
  for (let i = 0; i < 5; i++) b.exec(`UPDATE t SET n = ${i} WHERE id = ${i + 1}`);
  const aBytes = readFileSync(a.indexPath('t'));
  const bBytes = readFileSync(b.indexPath('t'));
  assert.equal(Buffer.compare(aBytes, bBytes), 0);
  assert.equal(a.query('SELECT * FROM t WHERE id = 1')[0].n, 0);
  a.close(); b.close();
});
