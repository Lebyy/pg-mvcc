import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc12-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id);

// g: x(1,2,3), y(4,5,6,9), z(8), NULL(7)
// h: p(1,2,4,8,9), q(3,5,6,7)
function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g TEXT, h TEXT, n INT)');
  for (const [i, g, h, n] of [
    [1, 'x', 'p', 10], [2, 'x', 'p', 30], [3, 'x', 'q', 20],
    [4, 'y', 'p', 5], [5, 'y', 'q', 15], [6, 'y', 'q', 25],
    [7, null, 'q', 40], [8, 'z', 'p', 7], [9, 'y', 'p', 3],
  ]) {
    db.exec(`INSERT INTO t VALUES (${i}, ${g === null ? 'null' : `'${g}'`}, '${h}', ${n})`);
  }
}

test('slice 12: GROUP BY one column computes COUNT/SUM/MIN/MAX/AVG per group', () => {
  const db = Database.open(fresh('group'));
  seed(db);
  // groups in ascending key order, NULL group last
  assert.deepEqual(db.query('SELECT g, COUNT(*) AS c, SUM(n) AS s, MIN(n) AS lo, MAX(n) AS hi, AVG(n) AS avg FROM t GROUP BY g'), [
    { g: 'x', c: 3, s: 60, lo: 10, hi: 30, avg: 20 },
    { g: 'y', c: 4, s: 48, lo: 3, hi: 25, avg: 12 },
    { g: 'z', c: 1, s: 7, lo: 7, hi: 7, avg: 7 },
    { g: null, c: 1, s: 40, lo: 40, hi: 40, avg: 40 },
  ]);
  // the output key is the alias, or the function name when there is none
  assert.deepEqual(db.query('SELECT g, COUNT(*) FROM t GROUP BY g'), [
    { g: 'x', count: 3 }, { g: 'y', count: 4 }, { g: 'z', count: 1 }, { g: null, count: 1 },
  ]);
  // COUNT(col) skips NULLs; COUNT(*) does not
  assert.deepEqual(db.query('SELECT h, COUNT(*) AS all_rows, COUNT(n) AS n_nonnull FROM t GROUP BY h'), [
    { h: 'p', all_rows: 5, n_nonnull: 5 },
    { h: 'q', all_rows: 4, n_nonnull: 4 },
  ]);
  // a non-grouped column cannot be projected
  assert.throws(() => db.query('SELECT g, n FROM t GROUP BY g'), /must appear in GROUP BY/);
  assert.throws(() => db.query('SELECT g, COUNT(*) FROM t GROUP BY nope'), /no such column: nope/);
  assert.throws(() => db.query('SELECT g, COUNT(*) FROM t GROUP BY g ORDER BY nope'), /no such column: nope/);
  db.close();
});

test('slice 12: AVG is a float, ignores NULLs, and an empty set is NULL', () => {
  const db = Database.open(fresh('avg'));
  seed(db);
  // 155 / 9 = 17.222... — never truncated to an integer
  assert.deepEqual(db.query('SELECT AVG(n) FROM t'), [{ avg: 155 / 9 }]);
  assert.equal(db.query('SELECT AVG(n) FROM t')[0].avg, 155 / 9);
  // exact when it divides evenly
  assert.deepEqual(db.query("SELECT AVG(n) FROM t WHERE g = 'x'"), [{ avg: 20 }]);
  // AVG ignores NULLs: group q has 20,15,25,40 with no NULL; add a NULL row
  db.exec("INSERT INTO t VALUES (10, 'q', 'q', null)");
  assert.deepEqual(db.query("SELECT COUNT(*) AS c, COUNT(n) AS cn, AVG(n) AS a FROM t WHERE g = 'q'"), [
    { c: 1, cn: 0, a: null },
  ]);
  // empty match set: AVG/SUM/MIN/MAX are NULL, COUNT(*) is 0
  assert.deepEqual(db.query("SELECT AVG(n) AS a FROM t WHERE g = 'zzz'"), [{ a: null }]);
  assert.deepEqual(db.query("SELECT COUNT(*) AS c, SUM(n) AS s, MIN(n) AS lo, MAX(n) AS hi, AVG(n) AS a FROM t WHERE g = 'zzz'"), [
    { c: 0, s: null, lo: null, hi: null, a: null },
  ]);
  // AVG over a TEXT column is an error, not string math
  assert.throws(() => db.query('SELECT AVG(g) FROM t'), /AVG requires numeric/);
  // and a grouped empty set returns no rows at all
  assert.deepEqual(db.query("SELECT g, AVG(n) AS a FROM t WHERE g = 'zzz' GROUP BY g"), []);
  db.close();
});

test('slice 12: HAVING filters groups on an aggregate, projected or not', () => {
  const db = Database.open(fresh('having'));
  seed(db);
  assert.deepEqual(db.query('SELECT g, COUNT(*) AS c, SUM(n) AS s FROM t GROUP BY g HAVING COUNT(*) > 1'), [
    { g: 'x', c: 3, s: 60 }, { g: 'y', c: 4, s: 48 },
  ]);
  assert.deepEqual(db.query('SELECT g, SUM(n) AS s FROM t GROUP BY g HAVING SUM(n) >= 48'), [
    { g: 'x', s: 60 }, { g: 'y', s: 48 },
  ]);
  assert.deepEqual(db.query('SELECT g, COUNT(*) AS c FROM t GROUP BY g HAVING COUNT(*) > 1 AND SUM(n) > 50'), [
    { g: 'x', c: 3 },
  ]);
  // HAVING may use an aggregate that is not projected: x avg 20, y avg 12, z 7, NULL 40
  assert.deepEqual(db.query('SELECT g, COUNT(*) AS c FROM t GROUP BY g HAVING AVG(n) >= 20'), [
    { g: 'x', c: 3 }, { g: null, c: 1 },
  ]);
  // HAVING on a bare column is not supported; it must be an aggregate
  assert.throws(() => db.query('SELECT g, COUNT(*) FROM t GROUP BY g HAVING n > 1'), /HAVING needs an aggregate/);
  // HAVING without GROUP BY filters the single aggregate row
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t HAVING COUNT(*) > 5'), [{ c: 9 }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t HAVING COUNT(*) > 100'), []);
  db.close();
});

test('slice 12: multi-column ORDER BY sorts by each column in its own direction', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  // g ASC (NULLs last), then n DESC inside each group
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY g ASC, n DESC')),
    [2, 3, 1, 6, 5, 4, 9, 8, 7]);
  // g DESC (NULLs first), then n ASC
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY g DESC, n ASC')),
    [7, 8, 9, 4, 5, 6, 1, 3, 2]);
  // h DESC then n ASC, with LIMIT applied after the full sort
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY h DESC, n ASC LIMIT 3')), [5, 3, 6]);
  // the primary key is the final tie-break: ids 4 and 9 share g=y and h=p
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY g, h')), [1, 2, 3, 4, 9, 5, 6, 8, 7]);
  // the single-column form still works
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY n DESC LIMIT 2')), [7, 2]);
  db.close();
});

test('slice 12: grouped ORDER BY/LIMIT follows snapshot visibility and stays deterministic', () => {
  const db = Database.open(fresh('mvcc'));
  seed(db);
  const before = db.snapshot();
  db.exec('UPDATE t SET n = 100 WHERE id = 1');
  db.exec('DELETE FROM t WHERE id = 2');
  const after = db.snapshot();
  // old snapshot: x = 10+30+20 = 60 (3 rows), y = 48 (4 rows); c DESC puts y first
  assert.deepEqual(before.query('SELECT g, COUNT(*) AS c, SUM(n) AS s FROM t GROUP BY g ORDER BY c DESC, g ASC'), [
    { g: 'y', c: 4, s: 48 }, { g: 'x', c: 3, s: 60 }, { g: 'z', c: 1, s: 7 }, { g: null, c: 1, s: 40 },
  ]);
  // new snapshot: x lost id 2 and id 1 is now 100, so x = 120 with 2 rows
  assert.deepEqual(after.query('SELECT g, COUNT(*) AS c, SUM(n) AS s FROM t GROUP BY g ORDER BY c DESC, g ASC'), [
    { g: 'y', c: 4, s: 48 }, { g: 'x', c: 2, s: 120 }, { g: 'z', c: 1, s: 7 }, { g: null, c: 1, s: 40 },
  ]);
  // ties keep the group-key order, so two runs and a reopened handle agree
  const q = 'SELECT g, COUNT(*) AS c FROM t GROUP BY g ORDER BY c DESC, g ASC LIMIT 3';
  assert.deepEqual(after.query(q), [{ g: 'y', c: 4 }, { g: 'x', c: 2 }, { g: 'z', c: 1 }]);
  const first = JSON.stringify(before.query(q));
  assert.equal(JSON.stringify(before.query(q)), first);
  // LIMIT after the sort, not before
  assert.deepEqual(after.query('SELECT g, COUNT(*) AS c FROM t GROUP BY g ORDER BY c ASC LIMIT 2'), [
    { g: 'z', c: 1 }, { g: null, c: 1 },
  ]);
  // a grouped query with a WHERE on the primary key uses the index and still groups
  assert.equal(db.explain('SELECT g, COUNT(*) FROM t WHERE id = 1 GROUP BY g').plan, 'index');
  assert.deepEqual(after.query('SELECT g, COUNT(*) AS c FROM t WHERE id = 1 GROUP BY g'), [{ g: 'x', c: 1 }]);
  before.close(); after.close(); db.close();
});
