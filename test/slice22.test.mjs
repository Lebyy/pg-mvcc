import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc22-')), name + '.db');

// emp: eng = ada 200, grace 150, linus 90 (3 people, sum 440, max 200);
// ops = mira 70, zed 60, solo 50 (3 people, sum 180, max 70);
// lab = one person, nova 10 (1 person, sum 10, max 10).
function seed(db) {
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, dept TEXT, salary INT)');
  for (const [id, name, dept, sal] of [
    [1, 'ada', 'eng', 200], [2, 'grace', 'eng', 150], [3, 'linus', 'eng', 90],
    [4, 'mira', 'ops', 70], [5, 'zed', 'ops', 60], [6, 'solo', 'ops', 50],
    [7, 'nova', 'lab', 10],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', '${dept}', ${sal})`);
  }
}

const g = 'SELECT dept, COUNT(*) AS n, SUM(salary) AS total, MAX(salary) AS hi FROM emp GROUP BY dept';

test('slice 22: parenthesised HAVING groups override AND/OR precedence', () => {
  const db = Database.open(fresh('paren'));
  seed(db);
  // without parentheses AND binds tighter, so this is COUNT > 1 OR (SUM > 2 AND MAX < 3)
  // and every group with COUNT > 1 passes
  assert.deepEqual(db.query(`${g} HAVING COUNT(*) > 1 OR SUM(salary) > 2 AND MAX(salary) < 3 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
    { dept: 'ops', n: 3, total: 180, hi: 70 },
  ]);
  // parentheses make it (COUNT > 1 AND SUM > 200) OR MAX < 3:
  // eng passes the left branch; ops (count 3, sum 180, max 70) fails both;
  // lab (count 1, sum 10, max 10) fails both
  assert.deepEqual(db.query(`${g} HAVING (COUNT(*) > 1 AND SUM(salary) > 200) OR MAX(salary) < 3 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
  ]);
  // (COUNT > 1 OR SUM > 200) AND MAX < 100: ops passes (count 3, max 70); eng fails max 200; lab fails count
  assert.deepEqual(db.query(`${g} HAVING (COUNT(*) > 1 OR SUM(salary) > 200) AND MAX(salary) < 100 ORDER BY dept`), [
    { dept: 'ops', n: 3, total: 180, hi: 70 },
  ]);
  // nested parentheses and a group of one predicate
  assert.deepEqual(db.query(`${g} HAVING ((COUNT(*) > 1) AND (SUM(salary) > 200 OR MAX(salary) > 150)) ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
  ]);
  // parentheses on both sides of an OR, and the whole expression wrapped
  assert.deepEqual(db.query(`${g} HAVING (MAX(salary) < 100) OR (COUNT(*) = 1) ORDER BY dept`), [
    { dept: 'lab', n: 1, total: 10, hi: 10 },
    { dept: 'ops', n: 3, total: 180, hi: 70 },
  ]);
  assert.deepEqual(db.query(`${g} HAVING (COUNT(*) > 2 AND MAX(salary) > 100) ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
  ]);
  db.close();
});

test('slice 22: NOT negates a predicate or a parenthesised group', () => {
  const db = Database.open(fresh('not'));
  seed(db);
  // NOT on one predicate
  assert.deepEqual(db.query(`${g} HAVING NOT COUNT(*) = 1 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
    { dept: 'ops', n: 3, total: 180, hi: 70 },
  ]);
  // NOT on a group: NOT (COUNT > 1 AND MAX > 100) is true for ops and lab
  assert.deepEqual(db.query(`${g} HAVING NOT (COUNT(*) > 1 AND MAX(salary) > 100) ORDER BY dept`), [
    { dept: 'lab', n: 1, total: 10, hi: 10 },
    { dept: 'ops', n: 3, total: 180, hi: 70 },
  ]);
  // NOT (A OR B) = NOT A AND NOT B
  assert.deepEqual(db.query(`${g} HAVING NOT (COUNT(*) > 1 OR MAX(salary) > 100) ORDER BY dept`), [
    { dept: 'lab', n: 1, total: 10, hi: 10 },
  ]);
  // double negation cancels
  assert.deepEqual(db.query(`${g} HAVING NOT NOT COUNT(*) = 1 ORDER BY dept`), [
    { dept: 'lab', n: 1, total: 10, hi: 10 },
  ]);
  // NOT mixes with AND/OR: NOT COUNT = 1 AND SUM > 200
  assert.deepEqual(db.query(`${g} HAVING NOT COUNT(*) = 1 AND SUM(salary) > 200 ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
  ]);
  // NOT (COUNT > 2) OR MAX < 100
  assert.deepEqual(db.query(`${g} HAVING NOT (COUNT(*) > 2) OR MAX(salary) < 100 ORDER BY dept`), [
    { dept: 'lab', n: 1, total: 10, hi: 10 },
    { dept: 'ops', n: 3, total: 180, hi: 70 },
  ]);
  db.close();
});

test('slice 22: HAVING parentheses and NOT compose with aliases, joined groups and empty results', () => {
  const db = Database.open(fresh('compose'));
  seed(db);
  db.exec('CREATE TABLE dept (id INT PRIMARY KEY, name TEXT)');
  for (const [id, name] of [[1, 'eng'], [2, 'ops'], [3, 'empty']]) db.exec(`INSERT INTO dept VALUES (${id}, '${name}')`);
  // an aggregate alias inside a group and under NOT
  assert.deepEqual(db.query(`${g} HAVING NOT (n = 1) ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
    { dept: 'ops', n: 3, total: 180, hi: 70 },
  ]);
  assert.deepEqual(db.query(`${g} HAVING (n > 1 AND hi > 100) ORDER BY dept`), [
    { dept: 'eng', n: 3, total: 440, hi: 200 },
  ]);
  // a group that matches nothing is an empty result, not an error
  assert.deepEqual(db.query(`${g} HAVING NOT (COUNT(*) > 0)`), []);
  // a parenthesised group on a joined, grouped query
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, SUM(e.salary) AS total FROM emp e ' +
    'JOIN dept d ON e.dept = d.name GROUP BY d.name ' +
    'HAVING (COUNT(*) > 1 AND SUM(e.salary) > 100) OR NOT (MAX(e.salary) > 50) ORDER BY team'), [
    { team: 'eng', n: 3, total: 440 },
    { team: 'ops', n: 3, total: 180 },
  ]);
  // and a parenthesised group that excludes both
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept = d.name GROUP BY d.name ' +
    'HAVING NOT (COUNT(*) > 2) ORDER BY team'), []);
  // the same expression on a LEFT JOIN keeps the NULL-fill semantics:
  // COUNT(right.col) counts only matched rows, COUNT(*) counts the group row
  assert.deepEqual(db.query(
    'SELECT e.dept, COUNT(*) AS n, COUNT(d.id) AS matched FROM emp e ' +
    'LEFT JOIN dept d ON e.dept = d.name GROUP BY e.dept ' +
    "HAVING (COUNT(*) > 1 AND COUNT(d.id) = 0) OR (COUNT(*) = 1 AND NOT (COUNT(d.id) > 0)) ORDER BY e.dept"), [
    { 'e.dept': 'lab', n: 1, matched: 0 },
  ]);
  // the aggregate alias under NOT in the plain grouped path
  assert.deepEqual(db.query('SELECT dept, COUNT(*) AS n, AVG(salary) AS avg FROM emp GROUP BY dept ' +
    'HAVING NOT (n = 3) AND avg > 0 ORDER BY dept'), [
    { dept: 'lab', n: 1, avg: 10 },
  ]);
  db.close();
});

test('slice 22: parentheses and NOT stay boolean-only and malformed forms are named', () => {
  const db = Database.open(fresh('named'));
  seed(db);
  // an unclosed or empty group
  assert.throws(() => db.query(`${g} HAVING (COUNT(*) > 1`), /HAVING has unbalanced parentheses/);
  assert.throws(() => db.query(`${g} HAVING ()`), /HAVING needs an aggregate comparison/);
  // NOT needs something after it
  assert.throws(() => db.query(`${g} HAVING NOT`), /HAVING needs an aggregate comparison/);
  // a non-aggregate branch inside parentheses is still rejected
  assert.throws(() => db.query(`${g} HAVING (dept = 'eng')`), /HAVING needs an aggregate comparison/);
  // an aggregate compared with an aggregate is not supported
  assert.throws(() => db.query(`${g} HAVING COUNT(*) > SUM(salary)`), /HAVING needs an aggregate comparison|bad literal/);
  // a parenthesis where a predicate is expected
  assert.throws(() => db.query(`${g} HAVING COUNT(*) > (1)`), /HAVING needs an aggregate comparison|bad literal/);
  // IN / BETWEEN / EXISTS stay out
  assert.throws(() => db.query(`${g} HAVING COUNT(*) IN (1, 2)`), /HAVING needs an aggregate comparison/);
  // parentheses do not leak into WHERE
  assert.throws(() => db.query('SELECT * FROM emp WHERE (salary > 100)'), /unsupported predicate/);
  db.close();
});

test('slice 22: every earlier named rejection and invariant still holds', () => {
  const db = Database.open(fresh('invariants'));
  seed(db);
  db.exec('CREATE TABLE dept (id INT PRIMARY KEY, name TEXT)');
  for (const [id, name] of [[1, 'eng'], [2, 'ops'], [3, 'empty']]) db.exec(`INSERT INTO dept VALUES (${id}, '${name}')`);
  // the earlier named rejections stay named
  assert.throws(() => db.query('SELECT * FROM emp, dept, dept d2, dept d3'), /only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept USING (id)'), /USING is not supported/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.id > dept.id'), /only equality joins are supported/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d ON e.dept = d.name'), /CROSS JOIN does not take ON/);
  assert.throws(() => db.query('SELECT * FROM emp WHERE salary IS NULL'), /unsupported predicate/);
  assert.throws(() => db.query('SELECT * FROM emp WHERE salary = id'), /bad literal: id/);
  assert.throws(() => db.query('SELECT COUNT(DISTINCT dept) AS n FROM emp'), /COUNT\(DISTINCT \.\.\.\) is not supported/);
  assert.throws(() => db.query('SELECT name, COUNT(*) OVER () AS n FROM emp'), /window functions are not supported/);
  assert.throws(() => db.query('SELECT * FROM emp GROUP BY dept'), /SELECT \* with GROUP BY is not supported/);
  // LEFT NULL-fill order and the WHERE-runs-after-fill rule
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept = d.name ORDER BY e.id'), [
    { who: 'ada', team: 'eng' }, { who: 'grace', team: 'eng' }, { who: 'linus', team: 'eng' },
    { who: 'mira', team: 'ops' }, { who: 'zed', team: 'ops' }, { who: 'solo', team: 'ops' },
    { who: 'nova', team: null },
  ]);
  assert.deepEqual(db.query(
    "SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept = d.name WHERE d.name = 'ops' ORDER BY e.id"),
    [{ who: 'mira' }, { who: 'zed' }, { who: 'solo' }]);
  // RIGHT and FULL still mirror it
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(e.id) AS people FROM dept d LEFT JOIN emp e ON e.dept = d.name GROUP BY d.name ORDER BY team'), [
    { team: 'empty', people: 0 }, { team: 'eng', people: 3 }, { team: 'ops', people: 3 },
  ]);
  // AVG is always a float, and the empty set keeps its shape
  assert.deepEqual(db.query('SELECT dept, AVG(salary) AS avg FROM emp GROUP BY dept ORDER BY dept'), [
    { dept: 'eng', avg: 440 / 3 }, { dept: 'lab', avg: 10 }, { dept: 'ops', avg: 60 },
  ]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS n, COUNT(salary) AS c, SUM(salary) AS total, AVG(salary) AS avg FROM emp WHERE id = 999'), [
    { n: 0, c: 0, total: null, avg: null },
  ]);
  // DISTINCT and DISTINCT ON are untouched
  assert.deepEqual(db.query('SELECT DISTINCT dept FROM emp ORDER BY dept'), [
    { dept: 'eng' }, { dept: 'lab' }, { dept: 'ops' },
  ]);
  assert.deepEqual(db.query('SELECT DISTINCT ON (dept) dept, name, salary FROM emp ORDER BY dept, salary DESC'), [
    { dept: 'eng', name: 'ada', salary: 200 },
    { dept: 'lab', name: 'nova', salary: 10 },
    { dept: 'ops', name: 'mira', salary: 70 },
  ]);
  db.close();
});
