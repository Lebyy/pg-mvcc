import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc10-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, a TEXT, b INT, c TEXT)');
  for (const [i, a, b, c] of [
    [1, 'alpha', 1, 'x'], [2, 'alpha', 2, 'y'], [3, 'alpha', 2, 'z'],
    [4, 'beta', 1, 'x'], [5, 'beta', 1, 'y'], [6, 'beta', 3, 'x'],
    [7, 'gamma', 1, 'x'], [8, 'gamma', 2, 'x'], [9, 'gamma', 2, 'y'],
  ]) db.exec(`INSERT INTO t VALUES (${i}, '${a}', ${b}, '${c}')`);
}

test('slice 10: CREATE INDEX on two columns plans a full-prefix lookup as secondary-index', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  assert.equal(db.explain("SELECT * FROM t WHERE a = 'alpha' AND b = 2").plan, 'seq');
  db.exec('CREATE INDEX ON t (a, b)');
  const r = db.explain("SELECT * FROM t WHERE a = 'alpha' AND b = 2");
  assert.equal(r.plan, 'secondary-index');
  assert.equal(r.column, 'a');
  // the second column alone is not a prefix of the composite key
  assert.equal(db.explain('SELECT * FROM t WHERE b = 2').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t WHERE c = \'x\'').plan, 'seq');
  // still one secondary index per table
  assert.throws(() => db.exec('CREATE INDEX ON t (c)'), /only one secondary index/);
  db.close();
});

test('slice 10: composite index answers full-prefix equality, range on the trailing column and empty results', () => {
  const db = Database.open(fresh('rows'));
  seed(db);
  db.exec('CREATE INDEX ON t (a, b)');
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'alpha' AND b = 2")), [2, 3]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'beta' AND b = 1")), [4, 5]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'beta' AND b = 9")), []);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'beta' AND b > 1")), [6]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'gamma' AND b <= 2")), [7, 8, 9]);
  // prefix-only lookup: the leading column alone
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'beta'")), [4, 5, 6]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a > 'beta'")), [7, 8, 9]);
  db.close();
});

test('slice 10: a composite scan applies snapshot visibility and returns each row once', () => {
  const db = Database.open(fresh('snap'));
  seed(db);
  db.exec('CREATE INDEX ON t (a, b)');
  const old = db.snapshot();
  db.exec("UPDATE t SET b = 1 WHERE id = 3"); // alpha,1 now has two rows
  db.exec("UPDATE t SET b = 1 WHERE id = 3");
  db.exec("DELETE FROM t WHERE id = 2");
  db.exec("INSERT INTO t VALUES (10, 'alpha', 2, 'n')");
  assert.deepEqual(ids(old.query("SELECT * FROM t WHERE a = 'alpha' AND b = 2")), [2, 3]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'alpha' AND b = 2")), [10]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'alpha' AND b = 1")), [1, 3]);
  assert.equal(db.query("SELECT * FROM t WHERE a = 'alpha' AND b = 1").length, 2);
  old.close();
  db.close();
});

test('slice 10: composite index order is lexicographic by column and the image persists with the same shape', () => {
  const a = Database.open(fresh('order-a'));
  const b = Database.open(fresh('order-b'));
  for (const db of [a, b]) { seed(db); db.exec('CREATE INDEX ON t (a, b)'); }
  const path = a.indexPath('t', 'a,b');
  const header = JSON.parse(readFileSync(path).subarray(0, 4096).toString('utf8').replace(/\u0000+$/, '').trim());
  assert.equal(header.format, 'pgmvcc-index-v1');
  assert.deepEqual(header.key, ['a', 'b']);
  assert.equal(header.keys, 6, 'distinct (a,b) pairs: alpha/1, alpha/2, beta/1, beta/3, gamma/1, gamma/2');
  a.close(); b.close();
  assert.equal(Buffer.compare(readFileSync(path), readFileSync(b.indexPath('t', 'a,b'))), 0);
  const again = Database.open(a.file);
  assert.equal(again.indexStats('t', 'a,b').source, 'disk');
  assert.deepEqual(ids(again.query("SELECT * FROM t WHERE a = 'gamma' AND b = 2")), [8, 9]);
  again.close();
});

test('slice 10: composite index follows commit, vacuum and reopen, and a single-column index keeps its old path', () => {
  const db = Database.open(fresh('maint'));
  seed(db);
  db.exec('CREATE INDEX ON t (a, b)');
  db.exec("UPDATE t SET b = 4 WHERE id = 6");
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'beta' AND b = 4")), [6]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'beta' AND b = 3")), []);
  db.vacuum();
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE a = 'beta' AND b = 4")), [6]);
  db.close();
  const again = Database.open(db.file);
  assert.deepEqual(ids(again.query("SELECT * FROM t WHERE a = 'beta' AND b = 4")), [6]);
  assert.equal(again.explain("SELECT * FROM t WHERE a = 'beta' AND b = 4").plan, 'secondary-index');
  again.close();
  // single-column index (slice 7 API) still works and still uses its own file
  const s = Database.open(fresh('single'));
  seed(s);
  s.exec('CREATE INDEX ON t (a)');
  assert.equal(s.explain("SELECT * FROM t WHERE a = 'beta'").plan, 'secondary-index');
  assert.deepEqual(ids(s.query("SELECT * FROM t WHERE a = 'beta'")), [4, 5, 6]);
  assert.ok(s.indexPath('t', 'a').endsWith('index-t-a.pages'));
  s.close();
});
