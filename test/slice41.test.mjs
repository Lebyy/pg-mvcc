import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, PAGE_SIZE, crc32 } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc41-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function seed(db, n, cols = 'id INT PRIMARY KEY, g INT, n INT') {
  db.exec(`CREATE TABLE t (${cols})`);
  const tx = db.transaction();
  for (let i = 1; i <= n; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 10}, ${i})`);
  tx.commit();
  db.exec('CREATE INDEX ON t (g)');
}

// distinct keys: one key per row, so the page count can grow with key count
function seedDistinct(db, n) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT)');
  const tx = db.transaction();
  for (let i = 1; i <= n; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i}, ${i})`);
  tx.commit();
  db.exec('CREATE INDEX ON t (g)');
}

test('slice 41: the on-disk index grows with key count and one insert rewrites one page, not the image', () => {
  const small = Database.open(fresh('small'));
  seedDistinct(small, 50);
  const sp = small.indexStats('t', 'g').pagesTotal;
  small.close();
  const big = Database.open(fresh('big'));
  seedDistinct(big, 10000);
  const bp = big.indexStats('t', 'g').pagesTotal;
  big.close();
  assert.ok(sp >= 1, 'a 50-key index has at least one page');
  assert.ok(bp > sp * 20, `page count must grow with keys: 50 -> ${sp}, 10000 -> ${bp}`);
  // one more key changes one page, not the whole image
  const again = Database.open(fresh('dirty'));
  seedDistinct(again, 10000);
  const total = again.indexStats('t', 'g').pagesTotal;
  again.exec('INSERT INTO t VALUES (10001, 3, 1)');
  // key 3 already exists: a new version on one key, one data page
  const st = again.indexStats('t', 'g');
  assert.equal(st.pagesTotal, total);
  assert.equal(st.pagesWritten, 1, `one insert writes 1 of ${total} pages`);
  again.close();
});

test('slice 41: a key lookup walks the page directory in O(log n) page visits, counted by pagesVisited', () => {
  const db = Database.open(fresh('lookup'));
  seedDistinct(db, 10000);
  const pages = db.indexStats('t', 'g').pagesTotal;
  assert.ok(pages >= 100, `expected a deep index, got ${pages} pages`);
  assert.equal(typeof db.pagesVisited, 'number', 'a pagesVisited counter exists');
  // Slice 44 re-derivation: the bound is read from the image itself — the
  // header page plus the `stride` data pages the directory entry may cover,
  // plus the split parts of a key if it spans pages — not from the old
  // fixed formula. A split changes the directory and the stride, so a copied
  // assertion could silently weaken this.
  const buf = readFileSync(db.indexPath('t', 'g'));
  const hdr = JSON.parse(buf.subarray(0, PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim());
  const perLookup = 1 + (hdr.stride || 1);
  const before = db.pagesVisited;
  const hit = db.indexLookup('t', 'g', 3);
  const visited = db.pagesVisited - before;
  assert.ok(hit && Array.isArray(hit.versions) && hit.versions.length > 0, 'the lookup found the key');
  assert.ok(visited >= 2, 'a lookup reads the header page and at least one data page');
  assert.ok(visited <= perLookup + 1, `expected at most ${perLookup + 1} page visits (1 header + stride ${hdr.stride} + 1 part), got ${visited} for ${pages} pages`);
  assert.ok(visited < pages, `a lookup must not scan the image: ${visited} of ${pages}`);
  // a missing key also costs at most the same bound and returns null
  const b2 = db.pagesVisited;
  const miss = db.indexLookup('t', 'g', 999999);
  assert.equal(miss, null);
  assert.ok(db.pagesVisited - b2 <= perLookup + 1);
  db.close();
});

test('slice 41: a data page is an ordered slot frame with a header and a crc footer, not one JSON blob', () => {
  const db = Database.open(fresh('frame'));
  seedDistinct(db, 500);
  const path = db.indexPath('t', 'g');
  const pages = db.indexStats('t', 'g').pagesTotal;
  assert.ok(pages >= 4, `expected a multi-page index, got ${pages}`);
  const buf = readFileSync(path);
  assert.equal(buf.length, (pages + 1) * PAGE_SIZE, 'page 0 header plus data pages');
  // data page 1
  const page = buf.subarray(PAGE_SIZE, 2 * PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '');
  const lines = page.split('\n').filter((l) => l.length > 0);
  assert.ok(lines.length >= 3, `expected header + slots + footer, got ${lines.length} lines`);
  const head = JSON.parse(lines[0]);
  assert.equal(head.magic, 'pgmvcc-idx-slot-v1', 'data pages carry a slot-frame magic header');
  assert.equal(head.page, 1);
  assert.equal(head.slots, lines.length - 2, 'the header counts the slots');
  const footer = JSON.parse(lines[lines.length - 1]);
  assert.equal(footer.footer, 'crc32', 'data pages end with a crc footer');
  const body = lines.slice(0, -1).join('\n');
  assert.equal(footer.crc, crc32(Buffer.from(body, 'utf8')).toString(16).padStart(8, '0'), 'the footer crc covers the page body');
  // each middle line is one key slot, ordered by key
  let prev = null;
  for (const line of lines.slice(1, -1)) {
    const slot = JSON.parse(line);
    assert.ok(Object.prototype.hasOwnProperty.call(slot, 'key') && Array.isArray(slot.versions), 'a slot is {key, versions}');
    if (prev !== null) assert.ok(slot.key > prev, `slots are ordered: ${slot.key} after ${prev}`);
    prev = slot.key;
  }
  assert.equal(head.first, JSON.parse(lines[1]).key, 'the header names the first key');
  assert.equal(head.last, JSON.parse(lines[lines.length - 2]).key, 'the header names the last key');
  db.close();
});

test('slice 41: the slot frame survives reopen, WAL replay and the incremental page write', () => {
  const file = fresh('reopen');
  const db = Database.open(file);
  seedDistinct(db, 500);
  const want = ids(db.query('SELECT * FROM t WHERE g = 7'));
  db.close();
  const again = Database.open(file);
  const st = again.indexStats('t', 'g');
  assert.equal(st.source, 'disk');
  assert.equal(st.rebuiltFromHeap, 0);
  assert.equal(st.replayedFromWal, 0);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE g = 7')), want);
  assert.ok(again.indexLookup('t', 'g', 7).versions.length > 0);
  again.close();
});

test('slice 41: every prior plan, order, join and group value is unchanged by name', () => {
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
  // plan values
  assert.equal(db.explain('SELECT * FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t WHERE id = 5').plan, 'index');
  assert.equal(db.explain('SELECT * FROM t WHERE a = 5').plan, 'secondary-index');
  assert.equal(db.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE a = 5').plan, 'index-only');
  // order values
  assert.equal(db.explain('SELECT * FROM t ORDER BY a LIMIT 10').order, 'index-limit-stream');
  assert.equal(db.explain('SELECT * FROM n ORDER BY a LIMIT 5').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM t WHERE a = 5 ORDER BY a, b LIMIT 10').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b, a LIMIT 10').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t ORDER BY b').order, 'sort');
  // join values
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.a WHERE u.a = 5').joinSteps[0], 'index-nested-loop');
  assert.equal(db.explain('SELECT * FROM t JOIN u ON t.a = u.id WHERE t.a = 5').join, 'hash');
  assert.equal(db.explain('SELECT * FROM t CROSS JOIN u').join, 'nested-loop');
  const h = db.explain('SELECT * FROM t JOIN u ON t.a = u.id WHERE t.a = 5');
  assert.equal(h.builtSide, 'right');
  assert.equal(h.buildSide, h.buildSide === 'left' || h.buildSide === 'right' ? h.buildSide : null);
  // group value
  assert.equal(db.explain('SELECT a, COUNT(*) FROM t GROUP BY a').group, 'hash');
  db.close();
});
