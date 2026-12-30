import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc16-')), name + '.db');

// people: eng ada/Ada/GRACE, ops Linus/linus/Mira, sales Zed
// dept 1 eng, 2 ops, 3 empty; emp ada/grace/linus (joined), mira (NULL dept), ghost (9)
function seed(db) {
  db.exec('CREATE TABLE people (id INT PRIMARY KEY, dept TEXT, name TEXT, salary INT)');
  for (const [id, dept, name, salary] of [
    [1, 'eng', 'Ada', 100], [2, 'eng', 'ada', 120], [3, 'eng', 'GRACE', 90],
    [4, 'ops', 'Linus', 60], [5, 'ops', 'linus', 70], [6, 'ops', 'Mira', 200],
    [7, 'sales', 'Zed', 50],
  ]) db.exec(`INSERT INTO people VALUES (${id}, '${dept}', '${name}', ${salary})`);
  db.exec('CREATE TABLE dept (id INT PRIMARY KEY, name TEXT)');
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, dept_id INT, salary INT)');
  for (const [id, name] of [[1, 'eng'], [2, 'ops'], [3, 'empty']]) {
    db.exec(`INSERT INTO dept VALUES (${id}, '${name}')`);
  }
  for (const [id, name, did, sal] of [
    [1, 'ada', 1, 100], [2, 'grace', 1, 120], [3, 'linus', 2, 90],
    [4, 'mira', null, 50], [5, 'ghost', 9, 70],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', ${did === null ? 'null' : did}, ${sal})`);
  }
}

test('slice 16: GROUP BY LOWER/UPPER(name) groups by the expression', () => {
  const db = Database.open(fresh('expr'));
  seed(db);
  assert.deepEqual(db.query(
    'SELECT LOWER(name) AS lname, COUNT(*) AS n, SUM(salary) AS total, MIN(salary) AS lo, MAX(salary) AS hi, AVG(salary) AS avg ' +
    'FROM people GROUP BY LOWER(name) ORDER BY lname'), [
    { lname: 'ada', n: 2, total: 220, lo: 100, hi: 120, avg: 110 },
    { lname: 'grace', n: 1, total: 90, lo: 90, hi: 90, avg: 90 },
    { lname: 'linus', n: 2, total: 130, lo: 60, hi: 70, avg: 65 },
    { lname: 'mira', n: 1, total: 200, lo: 200, hi: 200, avg: 200 },
    { lname: 'zed', n: 1, total: 50, lo: 50, hi: 50, avg: 50 },
  ]);
  assert.deepEqual(db.query('SELECT UPPER(name) AS uname, COUNT(*) AS n FROM people GROUP BY UPPER(name) ORDER BY uname'), [
    { uname: 'ADA', n: 2 }, { uname: 'GRACE', n: 1 }, { uname: 'LINUS', n: 2 },
    { uname: 'MIRA', n: 1 }, { uname: 'ZED', n: 1 },
  ]);
  // an expression projection without an alias keys on the lower-cased expression text;
  // groups still come sorted by key ascending with NULLs last
  assert.deepEqual(db.query('SELECT LOWER(name), COUNT(*) AS n FROM people GROUP BY LOWER(name)'), [
    { 'lower(name)': 'ada', n: 2 }, { 'lower(name)': 'grace', n: 1 }, { 'lower(name)': 'linus', n: 2 },
    { 'lower(name)': 'mira', n: 1 }, { 'lower(name)': 'zed', n: 1 },
  ]);
  // a qualified column in a single-table query works the same way
  assert.deepEqual(db.query('SELECT LOWER(p.name) AS lname, COUNT(*) AS n FROM people p GROUP BY LOWER(p.name) ORDER BY lname LIMIT 2'), [
    { lname: 'ada', n: 2 }, { lname: 'grace', n: 1 },
  ]);
  db.close();
});

test('slice 16: GROUP BY ordinals name projected columns and expressions', () => {
  const db = Database.open(fresh('ordinal'));
  seed(db);
  // AVG stays a float (310/3), not integer division
  assert.deepEqual(db.query('SELECT dept, COUNT(*) AS n, SUM(salary) AS total, AVG(salary) AS avg FROM people GROUP BY 1 ORDER BY dept'), [
    { dept: 'eng', n: 3, total: 310, avg: 310 / 3 },
    { dept: 'ops', n: 3, total: 330, avg: 110 },
    { dept: 'sales', n: 1, total: 50, avg: 50 },
  ]);
  // two ordinals: a column then an expression
  assert.deepEqual(db.query('SELECT dept, LOWER(name) AS lname, COUNT(*) AS n FROM people GROUP BY 1, 2 ORDER BY dept, lname'), [
    { dept: 'eng', lname: 'ada', n: 2 }, { dept: 'eng', lname: 'grace', n: 1 },
    { dept: 'ops', lname: 'linus', n: 2 }, { dept: 'ops', lname: 'mira', n: 1 },
    { dept: 'sales', lname: 'zed', n: 1 },
  ]);
  // an ordinal and an expression mixed name the same groups
  assert.deepEqual(db.query('SELECT dept, LOWER(name) AS lname, COUNT(*) AS n FROM people GROUP BY 1, LOWER(name) ORDER BY dept, lname'), [
    { dept: 'eng', lname: 'ada', n: 2 }, { dept: 'eng', lname: 'grace', n: 1 },
    { dept: 'ops', lname: 'linus', n: 2 }, { dept: 'ops', lname: 'mira', n: 1 },
    { dept: 'sales', lname: 'zed', n: 1 },
  ]);
  // HAVING over an ordinal-grouped query still filters groups
  assert.deepEqual(db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY 1 HAVING COUNT(*) > 1 ORDER BY dept'), [
    { dept: 'eng', n: 3 }, { dept: 'ops', n: 3 },
  ]);
  db.close();
});

test('slice 16: GROUP BY expression and ordinal over joined rows', () => {
  const db = Database.open(fresh('join-expr'));
  seed(db);
  // GROUP BY 1 names the LOWER(d.name) expression projection
  assert.deepEqual(db.query(
    'SELECT LOWER(d.name) AS team, COUNT(*) AS n, SUM(e.salary) AS total, AVG(e.salary) AS avg ' +
    'FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY 1 ORDER BY team'), [
    { team: 'eng', n: 2, total: 220, avg: 110 },
    { team: 'ops', n: 1, total: 90, avg: 90 },
  ]);
  // GROUP BY 2 names the second projection (a column)
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, e.dept_id AS dept, SUM(e.salary) AS total ' +
    'FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY 2 ORDER BY dept'), [
    { n: 2, dept: 1, total: 220 },
    { n: 1, dept: 2, total: 90 },
  ]);
  // GROUP BY an expression over a right-table column, projection aliased
  assert.deepEqual(db.query(
    'SELECT LOWER(d.name) AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY LOWER(d.name) ORDER BY team'), [
    { team: 'eng', n: 2 }, { team: 'ops', n: 1 },
  ]);
  // GROUP BY 2 naming an expression projection, with an unqualified join column
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, LOWER(e.name) AS who FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY 2 ORDER BY who'), [
    { n: 1, who: 'ada' }, { n: 1, who: 'grace' }, { n: 1, who: 'linus' },
  ]);
  // explain still reports hash grouping for an expression/ordinal group
  const ex = db.explain('SELECT LOWER(d.name) AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY 1');
  assert.equal(ex.group, 'hash');
  assert.equal(ex.join, 'nested-loop');
  assert.equal(ex.joinKind, 'inner');
  const ex2 = db.explain('SELECT dept, COUNT(*) AS n FROM people GROUP BY 1');
  assert.equal(ex2.group, 'hash');
  db.close();
});

test('slice 16: HAVING with OR selects groups matching either branch', () => {
  const db = Database.open(fresh('having-or'));
  seed(db);
  const base = 'SELECT dept, COUNT(*) AS n, SUM(salary) AS total, MIN(salary) AS lo FROM people GROUP BY dept';
  assert.deepEqual(db.query(`${base} HAVING COUNT(*) > 1 OR SUM(salary) > 100 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 310, lo: 90 },
    { dept: 'ops', n: 3, total: 330, lo: 60 },
  ]);
  // OR of three predicates, only the last one true for sales
  assert.deepEqual(db.query(`${base} HAVING COUNT(*) > 5 OR SUM(salary) > 1000 OR MIN(salary) < 55 ORDER BY dept`), [
    { dept: 'sales', n: 1, total: 50, lo: 50 },
  ]);
  // both sides false -> no group
  assert.deepEqual(db.query(`${base} HAVING COUNT(*) > 5 OR SUM(salary) > 1000`), []);
  db.close();
});

test('slice 16: HAVING AND binds tighter than OR, including aggregate aliases', () => {
  const db = Database.open(fresh('having-prec'));
  seed(db);
  const base = 'SELECT dept, COUNT(*) AS n, SUM(salary) AS total, MIN(salary) AS lo FROM people GROUP BY dept';
  // eng matches COUNT(*) > 2 (true) OR (SUM > 100 AND MIN < 80) (false); under a flat
  // left-to-right reading eng would be excluded and only ops returned
  assert.deepEqual(db.query(`${base} HAVING COUNT(*) > 2 OR SUM(salary) > 100 AND MIN(salary) < 80 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 310, lo: 90 },
    { dept: 'ops', n: 3, total: 330, lo: 60 },
  ]);
  // the same precedence in the other direction: (SUM > 300) OR (COUNT > 5 AND MIN < 55)
  assert.deepEqual(db.query(`${base} HAVING SUM(salary) > 300 OR COUNT(*) > 5 AND MIN(salary) < 55 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 310, lo: 90 },
    { dept: 'ops', n: 3, total: 330, lo: 60 },
  ]);
  // OR over aggregate aliases from the select list, with AND precedence
  assert.deepEqual(db.query(`${base} HAVING n > 5 OR total > 320 ORDER BY dept`), [
    { dept: 'ops', n: 3, total: 330, lo: 60 },
  ]);
  assert.deepEqual(db.query(`${base} HAVING n > 5 OR total > 100 AND lo < 80 ORDER BY dept`), [
    { dept: 'ops', n: 3, total: 330, lo: 60 },
  ]);
  // aliases on both sides of the AND, mixed with OR
  assert.deepEqual(db.query(`${base} HAVING lo < 55 AND n > 5 OR n > 2 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 310, lo: 90 },
    { dept: 'ops', n: 3, total: 330, lo: 60 },
  ]);
  // an OR predicate that is not an aggregate comparison is still named
  assert.throws(() => db.query(`${base} HAVING COUNT(*) > 1 OR dept = 'eng'`),
    /HAVING needs an aggregate comparison/);
  db.close();
});

test('slice 16: HAVING OR over joined rows, LEFT JOIN NULL-fill, empty set, AVG float', () => {
  const db = Database.open(fresh('join-or'));
  seed(db);
  // LEFT JOIN NULL-fill composes with an expression group: empty dept is one row with COUNT(*) 1 and COUNT(e.id) 0
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people, SUM(e.salary) AS total ' +
    'FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY LOWER(d.name), d.name HAVING COUNT(e.id) = 0 OR SUM(e.salary) > 100 ORDER BY team'), [
    { team: 'empty', n: 1, people: 0, total: null },
    { team: 'eng', n: 2, people: 2, total: 220 },
  ]);
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people, AVG(e.salary) AS avg ' +
    'FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY 1 ORDER BY team'), [
    { team: 'empty', n: 1, people: 0, avg: null },
    { team: 'eng', n: 2, people: 2, avg: 110 },
    { team: 'ops', n: 1, people: 1, avg: 90 },
  ]);
  // HAVING OR on joined aggregates: only eng passes either branch
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name HAVING COUNT(*) > 1 OR SUM(e.salary) > 200 ORDER BY team'), [
    { team: 'eng', n: 2 },
  ]);
  // empty set: COUNT 0, SUM NULL, and the OR branch on COUNT(*) = 0 selects the single row
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, SUM(e.salary) AS total FROM emp e JOIN dept d ON e.dept_id = d.id WHERE e.id = 999 HAVING COUNT(*) = 0 OR SUM(e.salary) > 10'), [
    { n: 0, total: null },
  ]);
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, SUM(salary) AS total FROM people WHERE dept = \'nope\' HAVING COUNT(*) = 0 OR SUM(salary) > 10'), [
    { n: 0, total: null },
  ]);
  // AVG stays a float on a grouped expression/ordinal query: 310/3 for eng
  assert.deepEqual(db.query('SELECT LOWER(dept) AS g, AVG(salary) AS avg FROM people GROUP BY 1 ORDER BY g'), [
    { g: 'eng', avg: 310 / 3 }, { g: 'ops', avg: 110 }, { g: 'sales', avg: 50 },
  ]);
  // and over a grouped join: eng is two rows, 220/2 = 110
  assert.deepEqual(db.query(
    'SELECT AVG(e.salary) AS avg FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY LOWER(d.name) HAVING COUNT(*) > 1'), [
    { avg: 110 },
  ]);
  db.close();
});

test('slice 16: a projected column or expression must still be grouped or aggregated', () => {
  const db = Database.open(fresh('ungrouped'));
  seed(db);
  const j = 'FROM emp e JOIN dept d ON e.dept_id = d.id';
  assert.throws(() => db.query(`SELECT e.name, COUNT(*) AS n ${j} GROUP BY LOWER(d.name)`),
    /column e\.name must appear in GROUP BY or be inside an aggregate/);
  assert.throws(() => db.query(`SELECT LOWER(e.name) AS who, COUNT(*) AS n ${j} GROUP BY e.name`),
    /column LOWER\(e\.name\) must appear in GROUP BY or be inside an aggregate/);
  assert.throws(() => db.query(`SELECT LOWER(d.name) AS team, COUNT(*) AS n ${j} GROUP BY d.name`),
    /column LOWER\(d\.name\) must appear in GROUP BY or be inside an aggregate/);
  assert.throws(() => db.query('SELECT name, COUNT(*) AS n FROM people GROUP BY LOWER(name)'),
    /column name must appear in GROUP BY or be inside an aggregate/);
  assert.throws(() => db.query('SELECT LOWER(name) AS lname, COUNT(*) AS n FROM people GROUP BY dept'),
    /column LOWER\(name\) must appear in GROUP BY or be inside an aggregate/);
  assert.throws(() => db.query('SELECT LOWER(name) AS lname, COUNT(*) AS n FROM people GROUP BY LOWER(dept)'),
    /column LOWER\(name\) must appear in GROUP BY or be inside an aggregate/);
  // a group ordinal must name a projected column or expression, never an aggregate or a gap
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY 2'),
    /GROUP BY ordinal must name a projected column or expression: 2/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n, dept FROM people GROUP BY 1'),
    /GROUP BY ordinal must name a projected column or expression: 1/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY 0'),
    /GROUP BY ordinal must name a projected column or expression: 0/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY 9'),
    /GROUP BY ordinal must name a projected column or expression: 9/);
  // a missing column inside the expression is still named
  assert.throws(() => db.query('SELECT LOWER(nope) AS x, COUNT(*) AS n FROM people GROUP BY LOWER(nope)'),
    /no such column: nope/);
  assert.throws(() => db.query(`SELECT LOWER(e.nope) AS x, COUNT(*) AS n ${j} GROUP BY LOWER(e.nope)`),
    /no such column: e\.nope/);
  assert.throws(() => db.query('SELECT LOWER(salary) AS x, COUNT(*) AS n FROM people GROUP BY LOWER(salary)'),
    /LOWER requires TEXT values: salary/);
  db.close();
});

test('slice 16: what stays out keeps its named rejection', () => {
  const db = Database.open(fresh('reject'));
  seed(db);
  const j = 'FROM emp e JOIN dept d ON e.dept_id = d.id';
  assert.throws(() => db.query(`SELECT COUNT(*) AS n FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id`),
    /only INNER or LEFT JOIN are supported: RIGHT JOIN/);
  assert.throws(() => db.query(`SELECT COUNT(*) AS n FROM emp e FULL JOIN dept d ON e.dept_id = d.id`),
    /only INNER or LEFT JOIN are supported: FULL JOIN/);
  assert.throws(() => db.query(`SELECT COUNT(*) AS n FROM emp e CROSS JOIN dept d`),
    /only INNER or LEFT JOIN are supported: CROSS JOIN/);
  // self-join with distinct aliases became a feature in slice 17; without aliases it is named
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp JOIN emp ON emp.dept_id = emp.id'),
    /self-join needs distinct aliases: emp/);
  assert.throws(() => db.query(`SELECT COUNT(*) AS n ${j} JOIN dept d2 ON d2.id = e.dept_id`),
    /only a two-table JOIN is supported/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e LEFT JOIN dept d USING (dept_id)'),
    /USING is not supported/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e JOIN dept d ON e.salary > d.id'),
    /only equality joins are supported/);
  // ORDER BY ordinals and NULLS stay out
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY 1 ORDER BY 1'),
    /ORDER BY ordinal is not supported: 1/);
  // NULLS FIRST/LAST became a feature in slice 18; an unknown NULLS direction is still named
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY 1 ORDER BY n DESC NULLS MIDDLE'),
    /ORDER BY NULLS FIRST\/LAST is not supported/);
  // DISTINCT became a feature in slice 19; COUNT(DISTINCT ...) and window
  // functions stay out, and DISTINCT ON without ORDER BY is named
  assert.throws(() => db.query('SELECT DISTINCT ON (dept) dept FROM people'), /DISTINCT ON needs ORDER BY/);
  assert.throws(() => db.query('SELECT COUNT(DISTINCT dept) AS n FROM people'), /COUNT\(DISTINCT \.\.\.\) is not supported/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) OVER () AS n FROM people'), /window functions are not supported/);
  // SELECT * with GROUP BY, and GROUP BY expressions other than LOWER/UPPER
  assert.throws(() => db.query('SELECT * FROM people GROUP BY dept'), /SELECT \* with GROUP BY is not supported/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY dept + 1'),
    /GROUP BY expression is not supported: dept \+ 1/);
  assert.throws(() => db.query(`SELECT d.name, COUNT(*) AS n ${j} GROUP BY e.salary + 1`),
    /GROUP BY expression is not supported/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM people GROUP BY dept HAVING dept = \'eng\''),
    /HAVING needs an aggregate comparison/);
  db.close();
});
