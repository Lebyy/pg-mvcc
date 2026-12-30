import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc15-')), name + '.db');

// dept 1 eng, 2 ops, 3 empty; emp 1 ada/1, 2 grace/1, 3 linus/2, 4 mira/NULL, 5 ghost/9
function seed(db) {
  db.exec('CREATE TABLE dept (id INT PRIMARY KEY, name TEXT)');
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, dept_id INT, salary INT, note TEXT)');
  for (const [id, name] of [[1, 'eng'], [2, 'ops'], [3, 'empty']]) {
    db.exec(`INSERT INTO dept VALUES (${id}, '${name}')`);
  }
  for (const [id, name, did, sal, note] of [
    [1, 'ada', 1, 100, null], [2, 'grace', 1, 120, 'x'], [3, 'linus', 2, 90, null],
    [4, 'mira', null, 50, 'y'], [5, 'ghost', 9, 70, 'z'],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', ${did === null ? 'null' : did}, ${sal}, ${note === null ? 'null' : `'${note}'`})`);
  }
}

test('slice 15: GROUP BY a left-table column aggregates the joined rows', () => {
  const db = Database.open(fresh('left-group'));
  seed(db);
  assert.deepEqual(db.query(
    'SELECT e.dept_id AS dept, COUNT(*) AS n, SUM(e.salary) AS total, MIN(e.salary) AS lo, MAX(e.salary) AS hi, AVG(e.salary) AS avg ' +
    'FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY e.dept_id ORDER BY dept'), [
    { dept: 1, n: 2, total: 220, lo: 100, hi: 120, avg: 110 },
    { dept: 2, n: 1, total: 90, lo: 90, hi: 90, avg: 90 },
  ]);
  // the output key is the qualified column name when no alias is given
  assert.deepEqual(db.query('SELECT e.dept_id, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY e.dept_id ORDER BY e.dept_id'),
    [{ 'e.dept_id': 1, n: 2 }, { 'e.dept_id': 2, n: 1 }]);
  // AVG over joined rows is a float, not integer division
  assert.deepEqual(db.query('SELECT AVG(e.salary) AS avg FROM emp e JOIN dept d ON e.dept_id = d.id'), [{ avg: 310 / 3 }]);
  db.close();
});

test('slice 15: GROUP BY right-table and multiple columns, groups ordered by key', () => {
  const db = Database.open(fresh('right-group'));
  seed(db);
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, AVG(e.salary) AS avg FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name ORDER BY team'), [
    { team: 'eng', n: 2, avg: 110 },
    { team: 'ops', n: 1, avg: 90 },
  ]);
  // a dept with no employees is not a group in an INNER JOIN
  assert.deepEqual(db.query("SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name HAVING n > 0 ORDER BY team"),
    [{ team: 'eng', n: 2 }, { team: 'ops', n: 1 }]);
  // multiple group columns: groups are ordered by their key ascending
  assert.deepEqual(db.query(
    'SELECT d.name AS team, e.dept_id AS dept, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name, e.dept_id ORDER BY team, dept'), [
    { team: 'eng', dept: 1, n: 2 },
    { team: 'ops', dept: 2, n: 1 },
  ]);
  assert.deepEqual(db.query('SELECT d.id AS dept, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.id ORDER BY dept'),
    [{ dept: 1, n: 2 }, { dept: 2, n: 1 }]);
  db.close();
});

test('slice 15: aggregates over joined rows without GROUP BY return one row', () => {
  const db = Database.open(fresh('scalar'));
  seed(db);
  assert.deepEqual(db.query('SELECT COUNT(*) AS n, COUNT(e.note) AS notes, SUM(e.salary) AS total, MIN(e.note) AS first_note FROM emp e JOIN dept d ON e.dept_id = d.id'),
    [{ n: 3, notes: 1, total: 310, first_note: 'x' }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id'),
    [{ n: 3 }]);
  // an empty join still produces one row: COUNT is 0, the rest NULL
  assert.deepEqual(db.query("SELECT COUNT(*) AS n, SUM(e.salary) AS total, AVG(e.salary) AS avg, MIN(e.note) AS note FROM emp e JOIN dept d ON e.dept_id = d.id WHERE d.name = 'nope'"),
    [{ n: 0, total: null, avg: null, note: null }]);
  db.close();
});

test('slice 15: HAVING filters joined groups on an aggregate, projected or not', () => {
  const db = Database.open(fresh('having'));
  seed(db);
  const base = 'SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name';
  assert.deepEqual(db.query(`${base} HAVING COUNT(*) > 1`), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} HAVING SUM(e.salary) >= 100`), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} HAVING AVG(e.salary) >= 95`), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} HAVING COUNT(*) > 1 AND SUM(e.salary) > 200`), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} HAVING COUNT(e.note) > 0`), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} HAVING MIN(e.salary) < 100`), [{ team: 'ops', n: 1 }]);
  assert.deepEqual(db.query(`${base} HAVING COUNT(*) > 5`), []);
  // an aggregate alias from the select list may be used in HAVING
  assert.deepEqual(db.query(`${base} HAVING n > 1`), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} HAVING n = 1 AND SUM(e.salary) < 100`), [{ team: 'ops', n: 1 }]);
  // an alias that is not a projected aggregate is rejected by name
  assert.throws(() => db.query(`${base} HAVING nope > 1`),
    /HAVING needs an aggregate comparison, or an aggregate alias from the select list: nope/);
  assert.throws(() => db.query(`${base} HAVING d.id > 1`),
    /HAVING needs an aggregate comparison, or an aggregate alias from the select list: d\.id/);
  db.close();
});

test('slice 15: LEFT JOIN + GROUP BY NULL-fills the right side; COUNT(right.col) skips NULLs, COUNT(*) counts the row', () => {
  const db = Database.open(fresh('left-group'));
  seed(db);
  // the empty dept is a group: one joined row, all e.* NULL
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people, SUM(e.salary) AS total, AVG(e.salary) AS avg ' +
    'FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY d.name ORDER BY team'), [
    { team: 'empty', n: 1, people: 0, total: null, avg: null },
    { team: 'eng', n: 2, people: 2, total: 220, avg: 110 },
    { team: 'ops', n: 1, people: 1, total: 90, avg: 90 },
  ]);
  // the employee side of the LEFT JOIN: unmatched employees count as a row,
  // but COUNT(d.id) is 0 because the right side is NULL
  assert.deepEqual(db.query(
    'SELECT e.name AS who, COUNT(*) AS n, COUNT(d.id) AS dept_rows, MIN(d.name) AS team ' +
    'FROM emp e LEFT JOIN dept d ON e.dept_id = d.id GROUP BY e.name ORDER BY who'), [
    { who: 'ada', n: 1, dept_rows: 1, team: 'eng' },
    { who: 'ghost', n: 1, dept_rows: 0, team: null },
    { who: 'grace', n: 1, dept_rows: 1, team: 'eng' },
    { who: 'linus', n: 1, dept_rows: 1, team: 'ops' },
    { who: 'mira', n: 1, dept_rows: 0, team: null },
  ]);
  // HAVING on a right-side aggregate selects the unmatched groups
  assert.deepEqual(db.query(
    'SELECT e.name AS who, COUNT(d.id) AS dept_rows FROM emp e LEFT JOIN dept d ON e.dept_id = d.id GROUP BY e.name HAVING COUNT(d.id) = 0 ORDER BY who'),
    [{ who: 'ghost', dept_rows: 0 }, { who: 'mira', dept_rows: 0 }]);
  db.close();
});

test('slice 15: ORDER BY output names and aliases, LIMIT after the sort, ordinal and NULLS rejected', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  const base = 'SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name';
  assert.deepEqual(db.query(`${base} ORDER BY n DESC, team ASC`), [{ team: 'eng', n: 2 }, { team: 'ops', n: 1 }]);
  assert.deepEqual(db.query(`${base} ORDER BY n ASC`), [{ team: 'ops', n: 1 }, { team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} ORDER BY team DESC`), [{ team: 'ops', n: 1 }, { team: 'eng', n: 2 }]);
  // the projected group column resolves by its qualified name too
  assert.deepEqual(db.query(`${base} ORDER BY d.name DESC`), [{ team: 'ops', n: 1 }, { team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} ORDER BY n DESC LIMIT 1`), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(`${base} ORDER BY team LIMIT 0`), []);
  assert.throws(() => db.query(`${base} ORDER BY 1`), /ORDER BY ordinal is not supported: 1/);
  // NULLS FIRST/LAST became a feature in slice 18; an unknown NULLS direction is still named
  assert.throws(() => db.query(`${base} ORDER BY n DESC NULLS MIDDLE`), /ORDER BY NULLS FIRST\/LAST is not supported/);
  assert.throws(() => db.query(`${base} ORDER BY nope`), /no such column: nope/);
  db.close();
});

test('slice 15: bad grouped-join forms keep named errors', () => {
  const db = Database.open(fresh('forms'));
  seed(db);
  const base = 'SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id';
  // GROUP BY expressions/ordinals became a feature in slice 16; arithmetic is still out
  assert.throws(() => db.query('SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY e.salary + 1'),
    /GROUP BY expression is not supported/);
  assert.deepEqual(db.query('SELECT e.dept_id AS dept, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY 1 ORDER BY dept'),
    [{ dept: 1, n: 2 }, { dept: 2, n: 1 }]);
  // a bare projected column must be a group column
  assert.throws(() => db.query('SELECT e.name, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name'),
    /column e\.name must appear in GROUP BY or be inside an aggregate/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name'),
    /SELECT \* with GROUP BY is not supported/);
  assert.throws(() => db.query('SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.nope'),
    /no such column: d\.nope/);
  assert.throws(() => db.query('SELECT d.name AS team, SUM(e.nope) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name'),
    /no such column: e\.nope/);
  // join forms still rejected
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id'),
    /only INNER or LEFT JOIN are supported: RIGHT JOIN/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e FULL JOIN dept d ON e.dept_id = d.id'),
    /only INNER or LEFT JOIN are supported: FULL JOIN/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e CROSS JOIN dept d'),
    /only INNER or LEFT JOIN are supported: CROSS JOIN/);
  // self-join with distinct aliases became a feature in slice 17; without aliases it is named
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp JOIN emp ON emp.dept_id = emp.id'),
    /self-join needs distinct aliases: emp/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id JOIN dept d2 ON d2.id = e.dept_id'),
    /only a two-table JOIN is supported/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e LEFT JOIN dept d USING (dept_id)'),
    /USING is not supported/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e JOIN dept d ON e.salary > d.id'),
    /only equality joins are supported/);
  assert.throws(() => db.query('SELECT COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id AND e.id = d.id'),
    /only one equality ON predicate is supported/);
  assert.throws(() => db.query(`${base} GROUP BY d.name HAVING n > 1 AND d.id > 0`),
    /HAVING needs an aggregate comparison, or an aggregate alias from the select list: d\.id/);
  db.close();
});

test('slice 15: explain reports the group and join kind, and grouped joins respect snapshot visibility', () => {
  const db = Database.open(fresh('explain'));
  seed(db);
  const e = db.explain('SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id WHERE e.id = 1 GROUP BY d.name ORDER BY n');
  assert.equal(e.plan, 'index');
  assert.equal(e.join, 'nested-loop');
  assert.equal(e.joinKind, 'inner');
  assert.equal(e.order, 'sort');
  assert.equal(e.group, 'hash');
  const s = db.explain('SELECT d.name AS team, COUNT(*) AS n FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE d.id = 1 GROUP BY d.name');
  assert.equal(s.plan, 'seq');
  assert.equal(s.joinKind, 'left');
  assert.equal(s.group, 'hash');
  // snapshot visibility: an old snapshot sees the pre-update groups, the new one sees the change
  const before = db.snapshot();
  db.exec("UPDATE dept SET name = 'platform' WHERE id = 1");
  db.exec('DELETE FROM emp WHERE id = 2');
  const q = 'SELECT d.name AS team, COUNT(*) AS n, SUM(e.salary) AS total FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name ORDER BY team';
  assert.deepEqual(before.query(q), [
    { team: 'eng', n: 2, total: 220 },
    { team: 'ops', n: 1, total: 90 },
  ]);
  assert.deepEqual(db.query(q), [
    { team: 'ops', n: 1, total: 90 },
    { team: 'platform', n: 1, total: 100 },
  ]);
  db.close();
});
