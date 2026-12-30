import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc11-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id);

// Seed: id, v (TEXT, with a NULL), n (INT, with a NULL), g (TEXT)
function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT, n INT, g TEXT)');
  for (const [i, v, n, g] of [
    [1, 'beta', 10, 'x'], [2, 'alpha', 30, 'y'], [3, 'gamma', null, 'x'],
    [4, null, 20, 'y'], [5, 'alpha', 5, 'x'], [6, 'beta', null, 'y'],
  ]) {
    const vs = v === null ? 'null' : `'${v}'`;
    const ns = n === null ? 'null' : String(n);
    db.exec(`INSERT INTO t VALUES (${i}, ${vs}, ${ns}, '${g}')`);
  }
}

test('slice 11: ORDER BY ASC and DESC sort rows, with NULLs last for ASC and first for DESC', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  // ASC: alpha(2), alpha(5), beta(1), beta(6), gamma(3), NULL(4)
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v ASC')),
    [2, 5, 1, 6, 3, 4]);
  // DESC is the exact reverse: NULL(4) first, then gamma, beta, alpha
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC')),
    [4, 3, 1, 6, 2, 5]);
  // the default direction is ASC, and ties break on the primary key ascending
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v')), [2, 5, 1, 6, 3, 4]);
  // numeric column: NULLs placed the same way
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY n ASC')), [5, 1, 4, 2, 3, 6]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY n DESC')), [3, 6, 2, 4, 1, 5]);
  // ORDER BY + LIMIT takes the top rows after the sort
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY n DESC LIMIT 2')), [3, 6]);
  db.close();
});

test('slice 11: ORDER BY over an indexed column still plans the secondary index and sorts in memory', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  const r = db.explain("SELECT * FROM t WHERE v >= 'alpha' ORDER BY v");
  assert.equal(r.plan, 'secondary-index');
  assert.equal(r.column, 'v');
  assert.equal(r.order, 'sort');
  // rows: alpha(2,5), beta(1,6), gamma(3) — no NULL row, ordered by v then pk
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v >= 'alpha' ORDER BY v")), [2, 5, 1, 6, 3]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE v >= 'alpha' ORDER BY v DESC")), [3, 1, 6, 2, 5]);
  // an ORDER BY without a bounded predicate has nothing to narrow: seq + sort
  const s = db.explain('SELECT * FROM t ORDER BY v');
  assert.equal(s.plan, 'seq');
  assert.equal(s.order, 'sort');
  // without ORDER BY there is no sort step
  assert.equal(db.explain("SELECT * FROM t WHERE v >= 'alpha'").order, null);
  db.close();
});

test('slice 11: ORDER BY after WHERE with LIMIT applies filter, sort, then limit', () => {
  const db = Database.open(fresh('where'));
  seed(db);
  // WHERE g = 'x' keeps ids 1(10), 3(NULL), 5(5); ASC is 5, 1, 3 and DESC is 3, 1, 5
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE g = 'x' ORDER BY n ASC LIMIT 2")), [5, 1]);
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE g = 'x' ORDER BY n DESC LIMIT 2")), [3, 1]);
  // WHERE n > 15 keeps ids 2(alpha) and 4(NULL); DESC puts the NULL first
  assert.deepEqual(ids(db.query("SELECT * FROM t WHERE n > 15 ORDER BY v DESC")), [4, 2]);
  // LIMIT 0 returns nothing; LIMIT past the end returns all matches
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY id LIMIT 0')), []);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY id LIMIT 99')), [1, 2, 3, 4, 5, 6]);
  // ORDER BY on an unknown column is an error, not a silent pass
  assert.throws(() => db.query('SELECT * FROM t ORDER BY nope'), /no such column: nope/);
  assert.throws(() => db.query('SELECT * FROM t LIMIT -1'), /bad LIMIT/);
  db.close();
});

test('slice 11: COUNT(*) / SUM / MIN / MAX return exact scalars, ignoring NULLs', () => {
  const db = Database.open(fresh('agg'));
  seed(db);
  // COUNT(*) counts rows, COUNT(col) counts non-null values
  assert.deepEqual(db.query('SELECT COUNT(*) FROM t'), [{ count: 6 }]);
  assert.deepEqual(db.query('SELECT COUNT(n) FROM t'), [{ count: 4 }]);
  // SUM ignores NULLs: 10 + 30 + 20 + 5 = 65
  assert.deepEqual(db.query('SELECT SUM(n) FROM t'), [{ sum: 65 }]);
  // MIN/MAX ignore NULLs and keep the column's value type
  assert.deepEqual(db.query('SELECT MIN(n) FROM t'), [{ min: 5 }]);
  assert.deepEqual(db.query('SELECT MAX(n) FROM t'), [{ max: 30 }]);
  assert.deepEqual(db.query('SELECT MIN(v) FROM t'), [{ min: 'alpha' }]);
  assert.deepEqual(db.query('SELECT MAX(v) FROM t'), [{ max: 'gamma' }]);
  // aggregates respect WHERE
  assert.deepEqual(db.query("SELECT COUNT(*) FROM t WHERE g = 'x'"), [{ count: 3 }]);
  assert.deepEqual(db.query("SELECT SUM(n) FROM t WHERE g = 'y'"), [{ sum: 50 }]);
  assert.deepEqual(db.query("SELECT MIN(n) FROM t WHERE g = 'y'"), [{ min: 20 }]);
  // an empty match set: COUNT(*) is 0, the others are NULL, never NaN/undefined
  assert.deepEqual(db.query("SELECT COUNT(*) FROM t WHERE g = 'zzz'"), [{ count: 0 }]);
  assert.deepEqual(db.query("SELECT SUM(n) FROM t WHERE g = 'zzz'"), [{ sum: null }]);
  assert.deepEqual(db.query("SELECT MIN(n) FROM t WHERE g = 'zzz'"), [{ min: null }]);
  assert.deepEqual(db.query("SELECT MAX(n) FROM t WHERE g = 'zzz'"), [{ max: null }]);
  // SUM over a TEXT column is an error, not string concatenation
  assert.throws(() => db.query('SELECT SUM(v) FROM t'), /SUM requires numeric/);
  db.close();
});

test('slice 11: ordering and aggregates follow snapshot visibility and survive update/delete', () => {
  const db = Database.open(fresh('mvcc'));
  seed(db);
  const before = db.snapshot();
  db.exec("UPDATE t SET n = 100 WHERE id = 5");
  db.exec('DELETE FROM t WHERE id = 1');
  const after = db.snapshot();
  // old snapshot keeps the pre-update row and the deleted row
  assert.deepEqual(ids(before.query('SELECT * FROM t ORDER BY n ASC')), [5, 1, 4, 2, 3, 6]);
  assert.deepEqual(before.query('SELECT SUM(n) FROM t'), [{ sum: 65 }]);
  assert.deepEqual(before.query('SELECT COUNT(*) FROM t'), [{ count: 6 }]);
  // new snapshot sees n=100 for id 5 and no id 1: 100+20+30 = 150
  assert.deepEqual(ids(after.query('SELECT * FROM t ORDER BY n ASC')), [4, 2, 5, 3, 6]);
  assert.deepEqual(after.query('SELECT SUM(n) FROM t'), [{ sum: 150 }]);
  assert.deepEqual(after.query('SELECT COUNT(*) FROM t'), [{ count: 5 }]);
  assert.deepEqual(after.query('SELECT MAX(n) FROM t'), [{ max: 100 }]);
  // the aggregate is over one row per live key, not over every version
  assert.deepEqual(after.query('SELECT COUNT(*) FROM t WHERE id = 5'), [{ count: 1 }]);
  before.close(); after.close(); db.close();
});
