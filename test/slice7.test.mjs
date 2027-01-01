import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc7-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT, n INT)');
  for (const [i, v, n] of [[1, 'alpha', 10], [2, 'beta', 20], [3, 'alpha', 30], [4, 'gamma', 40], [5, 'beta', 50]]) {
    db.exec(`INSERT INTO t VALUES (${i}, '${v}', ${n})`);
  }
}

test('slice 7: CREATE INDEX on a non-PK column makes explain() report secondary-index for that column', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  assert.equal(db.explain("SELECT * FROM t WHERE v = 'alpha'").plan, 'seq');
  db.exec('CREATE INDEX ON t (v)');
  const r = db.explain("SELECT * FROM t WHERE v = 'alpha'");
  assert.equal(r.plan, 'secondary-index');
  assert.equal(r.column, 'v');
  // the primary key still uses the key index
  assert.equal(db.explain('SELECT * FROM t WHERE id = 2').plan, 'index');
  // a column with no index is still a heap scan
  assert.equal(db.explain('SELECT * FROM t WHERE n = 20').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t').plan, 'seq');
  db.close();
});

test('slice 7: a secondary-index scan returns exactly the matching rows (equality, range, empty)', () => {
  const db = Database.open(fresh('rows'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v = 'alpha'")), [1, 3]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v = 'beta'")), [2, 5]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v = 'nope'")), []);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v > 'alpha'")), [2, 4, 5]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v >= 'beta' AND v <= 'gamma'")), [2, 4, 5]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v < 'beta'")), [1, 3]);
  db.close();
});

test('slice 7: a secondary-index scan applies the same snapshot visibility as the heap scan', () => {
  const db = Database.open(fresh('snap'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  const old = db.snapshot(); // sees 1..5
  db.exec("UPDATE t SET v = 'delta' WHERE id = 1");
  db.exec("DELETE FROM t WHERE id = 3");
  db.exec("INSERT INTO t VALUES (6, 'alpha', 60)");
  // old snapshot still sees the pre-change rows through the secondary index
  assert.deepEqual(ids(old.query("SELECT * FROM t WHERE v = 'alpha'")), [1, 3]);
  assert.equal(old.query("SELECT * FROM t WHERE v = 'alpha'")[0].v, 'alpha');
  // a new snapshot sees the committed state
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v = 'alpha'")), [6]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v = 'delta'")), [1]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v = 'beta'")), [2, 5]);
  old.close();
  db.close();
});

test('slice 7: a secondary-index scan returns no duplicate rows for a key with several versions', () => {
  const db = Database.open(fresh('dups'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  db.exec("UPDATE t SET v = 'beta' WHERE id = 1"); // key 'beta' now has 3 rows, one updated
  db.exec("UPDATE t SET v = 'beta' WHERE id = 1"); // another version of the same row
  db.exec("UPDATE t SET v = 'beta' WHERE id = 1");
  assert.equal(db.versions('t', 1).length, 4);
  const rows = db.query("SELECT * FROM t WHERE v = 'beta'");
  assert.equal(rows.length, 3);
  assert.deepEqual(ids(rows), [1, 2, 5]);
  db.close();
});

test('slice 7: the secondary index is persisted with the same page-image shape and rebuilt on mismatch', () => {
  const a = Database.open(fresh('persist-a'));
  const b = Database.open(fresh('persist-b'));
  for (const db of [a, b]) { seed(db); db.exec('CREATE INDEX ON t (v)'); }
  a.close();
  b.close();
  const path = a.indexPath('t', 'v');
  assert.ok(existsSync(path), 'secondary index page file exists');
  assert.equal(statSync(path).size % 4096, 0, 'whole pages');
  assert.equal(Buffer.compare(readFileSync(path), readFileSync(b.indexPath('t', 'v'))), 0, 'deterministic bytes');
  // reopen loads from disk
  const again = Database.open(a.file);
  const stats = again.indexStats('t', 'v');
  assert.equal(stats.source, 'disk');
  assert.equal(stats.keys, 3); // alpha, beta, gamma
  assert.deepEqual(ids(again.query("SELECT * FROM t WHERE v = 'alpha'")), [1, 3]);
  again.close();
  // corrupt one byte in the data pages -> repaired from the WAL (slice 36)
  const bytes = Buffer.from(readFileSync(path));
  bytes[4096 + 20] ^= 0x5a;
  writeFileSync(path, bytes);
  const third = Database.open(a.file);
  assert.equal(third.indexStats('t', 'v').source, 'disk');
  assert.equal(third.indexStats('t', 'v').pagesRepaired, 1);
  assert.deepEqual(ids(third.query("SELECT * FROM t WHERE v = 'beta'")), [2, 5]);
  third.close();
  // a stale image (appliedLsn mismatch) is restored from the WAL image
  const fourth = Database.open(a.file);
  fourth.exec("UPDATE t SET v = 'omega' WHERE id = 4");
  fourth.close();
  // the commit flushed the image, so drop the file to force the WAL replay path
  writeFileSync(path, Buffer.alloc(0));
  const fifth = Database.open(a.file);
  assert.equal(fifth.indexStats('t', 'v').source, 'disk');
  assert.equal(fifth.indexStats('t', 'v').replayedFromWal, 1);
  assert.deepEqual(ids(fifth.query("SELECT * FROM t WHERE v = 'omega'")), [4]);
  assert.deepEqual(ids(fifth.query("SELECT * FROM t WHERE v = 'gamma'")), []);
  fifth.close();
});
