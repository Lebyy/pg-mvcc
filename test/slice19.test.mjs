import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc19-')), name + '.db');

// emp: ada (eng, mgr null, 200), grace (eng, 1, 150), linus (eng, 1, 90),
// mira (ops, 2, 70), zed (ops, 9, 60), solo (ops, null, 50).
// Repeated values: dept (3 eng / 3 ops), mgr (1 twice, 2, 9, null twice), salary distinct.
function seed(db) {
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, dept TEXT, mgr INT, salary INT)');
  for (const [id, name, dept, mgr, sal] of [
    [1, 'ada', 'eng', null, 200], [2, 'grace', 'eng', 1, 150], [3, 'linus', 'eng', 1, 90],
    [4, 'mira', 'ops', 2, 70], [5, 'zed', 'ops', 9, 60], [6, 'solo', 'ops', null, 50],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', '${dept}', ${mgr === null ? 'null' : mgr}, ${sal})`);
  }
}

test('slice 19: DISTINCT on single-table SELECT', () => {
  const db = Database.open(fresh('distinct-single'));
  seed(db);
  // DISTINCT over a projected column collapses duplicates; ORDER BY decides order
  assert.deepEqual(db.query('SELECT DISTINCT dept FROM emp ORDER BY dept ASC'), [
    { dept: 'eng' }, { dept: 'ops' },
  ]);
  assert.deepEqual(db.query('SELECT DISTINCT dept FROM emp ORDER BY dept DESC'), [
    { dept: 'ops' }, { dept: 'eng' },
  ]);
  // DISTINCT over a NULLable column keeps exactly one NULL group
  assert.deepEqual(db.query('SELECT DISTINCT mgr FROM emp ORDER BY mgr ASC NULLS LAST'), [
    { mgr: 1 }, { mgr: 2 }, { mgr: 9 }, { mgr: null },
  ]);
  // DISTINCT over several columns keeps the distinct tuples
  assert.deepEqual(db.query('SELECT DISTINCT dept, mgr FROM emp ORDER BY dept ASC, mgr ASC NULLS LAST'), [
    { dept: 'eng', mgr: 1 }, { dept: 'eng', mgr: null },
    { dept: 'ops', mgr: 2 }, { dept: 'ops', mgr: 9 }, { dept: 'ops', mgr: null },
  ]);
  // LIMIT after DISTINCT and the sort
  assert.deepEqual(db.query('SELECT DISTINCT dept FROM emp ORDER BY dept ASC LIMIT 1'), [{ dept: 'eng' }]);
  // DISTINCT over every row's pk changes nothing
  assert.equal(db.query('SELECT DISTINCT id FROM emp').length, 6);
  db.close();
});

test('slice 19: DISTINCT ON keeps the first row per key in ORDER BY order', () => {
  const db = Database.open(fresh('distinct-on'));
  seed(db);
  // rule: DISTINCT ON (dept) keeps the first row per dept in the ORDER BY order
  // (salary DESC -> the highest paid per dept)
  assert.deepEqual(db.query('SELECT DISTINCT ON (dept) dept, name, salary FROM emp ORDER BY dept ASC, salary DESC'), [
    { dept: 'eng', name: 'ada', salary: 200 },
    { dept: 'ops', name: 'mira', salary: 70 },
  ]);
  // the same key with a different ORDER BY direction keeps the lowest paid
  assert.deepEqual(db.query('SELECT DISTINCT ON (dept) dept, name, salary FROM emp ORDER BY dept ASC, salary ASC'), [
    { dept: 'eng', name: 'linus', salary: 90 },
    { dept: 'ops', name: 'solo', salary: 50 },
  ]);
  // ON a NULLable column: the NULL group is a group too, kept once
  assert.deepEqual(db.query('SELECT DISTINCT ON (mgr) mgr, name FROM emp ORDER BY mgr ASC NULLS LAST, name ASC'), [
    { mgr: 1, name: 'grace' }, { mgr: 2, name: 'mira' },
    { mgr: 9, name: 'zed' }, { mgr: null, name: 'ada' },
  ]);
  // ON a joined/self-joined row set
  assert.deepEqual(db.query(
    'SELECT DISTINCT ON (a.dept) a.dept, a.name AS who, b.salary AS manager_salary FROM emp a JOIN emp b ON a.mgr = b.id ' +
    'ORDER BY a.dept ASC, b.salary DESC'), [
    { 'a.dept': 'eng', who: 'grace', manager_salary: 200 },
    { 'a.dept': 'ops', who: 'mira', manager_salary: 150 },
  ]);
  // LIMIT after DISTINCT ON
  assert.deepEqual(db.query('SELECT DISTINCT ON (dept) dept, name FROM emp ORDER BY dept ASC, name ASC LIMIT 1'), [
    { dept: 'eng', name: 'ada' },
  ]);
  db.close();
});

test('slice 19: DISTINCT composes with GROUP BY and with joins', () => {
  const db = Database.open(fresh('distinct-group'));
  seed(db);
  // DISTINCT over a grouped result: one row per distinct (dept, n) pair
  assert.deepEqual(db.query('SELECT DISTINCT dept, COUNT(*) AS n FROM emp GROUP BY dept ORDER BY dept ASC'), [
    { dept: 'eng', n: 3 }, { dept: 'ops', n: 3 },
  ]);
  // DISTINCT ON over a grouped result picks the first group per key
  assert.deepEqual(db.query(
    'SELECT DISTINCT ON (dept) dept, COUNT(*) AS n FROM emp GROUP BY dept ORDER BY dept ASC, n DESC'), [
    { dept: 'eng', n: 3 }, { dept: 'ops', n: 3 },
  ]);
  // joined DISTINCT over the left dept of a LEFT JOIN (NULL-filled right side does not duplicate)
  assert.deepEqual(db.query(
    'SELECT DISTINCT a.dept AS d FROM emp a LEFT JOIN emp b ON a.mgr = b.id ORDER BY d ASC'), [
    { d: 'eng' }, { d: 'ops' },
  ]);
  // DISTINCT over the right alias of a LEFT JOIN: only managers' depts appear, and
  // the NULL-filled rows (ada, solo, zed) collapse to one NULL
  assert.deepEqual(db.query(
    'SELECT DISTINCT b.dept AS d FROM emp a LEFT JOIN emp b ON a.mgr = b.id ORDER BY d ASC NULLS LAST'), [
    { d: 'eng' }, { d: null },
  ]);
  // DISTINCT ON with a joined key
  assert.deepEqual(db.query(
    'SELECT DISTINCT ON (a.dept) a.dept AS d, a.name AS who, b.salary AS s FROM emp a LEFT JOIN emp b ON a.mgr = b.id ' +
    'ORDER BY a.dept ASC, b.salary DESC NULLS LAST'), [
    { d: 'eng', who: 'grace', s: 200 },
    { d: 'ops', who: 'mira', s: 150 },
  ]);
  db.close();
});

test('slice 19: DISTINCT keeps LEFT NULL-fill, AVG float and empty-set shape intact', () => {
  const db = Database.open(fresh('distinct-inv'));
  seed(db);
  // LEFT NULL-fill: COUNT(*) 1, COUNT(b.id) 0 for unmatched left rows, with DISTINCT
  assert.deepEqual(db.query(
    'SELECT DISTINCT a.name AS who, COUNT(*) AS n, COUNT(b.id) AS c FROM emp a LEFT JOIN emp b ON a.mgr = b.id ' +
    'GROUP BY a.name HAVING COUNT(b.id) = 0 ORDER BY who ASC'), [
    { who: 'ada', n: 1, c: 0 }, { who: 'solo', n: 1, c: 0 }, { who: 'zed', n: 1, c: 0 },
  ]);
  // AVG stays a float on a joined grouped row set with DISTINCT
  assert.deepEqual(db.query(
    'SELECT DISTINCT b.dept AS d, AVG(a.salary) AS avg FROM emp a JOIN emp b ON a.mgr = b.id GROUP BY b.dept ORDER BY d ASC'), [
    { d: 'eng', avg: 310 / 3 },
  ]);
  // empty set: COUNT 0 and NULL for the rest, DISTINCT over one empty row
  assert.deepEqual(db.query(
    'SELECT DISTINCT COUNT(*) AS n, COUNT(b.id) AS c, SUM(a.salary) AS total, AVG(a.salary) AS avg ' +
    'FROM emp a LEFT JOIN emp b ON a.mgr = b.id WHERE a.id = 999'), [
    { n: 0, c: 0, total: null, avg: null },
  ]);
  // DISTINCT over an empty single-table result
  assert.deepEqual(db.query('SELECT DISTINCT dept FROM emp WHERE id = 999'), []);
  db.close();
});

test('slice 19: DISTINCT keeps every prior named rejection and adds its own', () => {
  const db = Database.open(fresh('distinct-named'));
  seed(db);
  // prior named rejections
  assert.throws(() => db.query('SELECT z.name FROM emp a JOIN emp b ON a.id = b.id'), /unknown table qualifier: z/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp a ON a.id = a.mgr'), /duplicate table alias: a/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.mgr = b.id WHERE id = 1'), /ambiguous column: id/);
  assert.throws(() => db.query('SELECT LOWER(salary) AS l, COUNT(*) AS n FROM emp GROUP BY LOWER(salary)'),
    /LOWER requires TEXT values: salary/);
  assert.throws(() => db.query('SELECT UPPER(id) AS u, COUNT(*) AS n FROM emp GROUP BY UPPER(id)'),
    /UPPER requires TEXT values: id/);
  assert.throws(() => db.query("SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept HAVING dept = 'eng'"),
    /HAVING needs an aggregate comparison/);
  assert.throws(() => db.query("SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept HAVING (COUNT(*) > 1 AND MAX(salary) > 100) OR dept = 'eng'"),
    /HAVING needs an aggregate comparison/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept HAVING NOT (COUNT(*) > 1 OR dept = \'eng\')'),
    /HAVING needs an aggregate comparison/);
  assert.throws(() => db.query('SELECT name FROM emp ORDER BY name NULLS MIDDLE'),
    /ORDER BY NULLS FIRST\/LAST is not supported/);
  // COUNT(DISTINCT ...) stays out
  assert.throws(() => db.query('SELECT COUNT(DISTINCT dept) AS n FROM emp'), /COUNT\(DISTINCT \.\.\.\) is not supported/);
  // DISTINCT ON needs an ORDER BY that starts with the ON columns, and needs a key
  assert.throws(() => db.query('SELECT DISTINCT ON (dept) dept, name FROM emp'), /DISTINCT ON needs ORDER BY/);
  assert.throws(() => db.query('SELECT DISTINCT ON (dept) dept, name FROM emp ORDER BY salary DESC'),
    /DISTINCT ON columns must be the leading ORDER BY columns: dept/);
  assert.throws(() => db.query('SELECT DISTINCT ON () dept FROM emp ORDER BY dept'), /DISTINCT ON needs a column/);
  db.close();
});
