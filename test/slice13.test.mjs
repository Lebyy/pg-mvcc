import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc13-')), name + '.db');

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

const names = (rows) => rows.map((r) => r['emp.name']);

test('slice 13: INNER JOIN matches on equality and returns qualified columns', () => {
  const db = Database.open(fresh('join'));
  seed(db);
  assert.deepEqual(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id'), [
    { 'emp.id': 1, 'emp.name': 'ada', 'emp.dept_id': 1, 'emp.salary': 100, 'emp.note': null, 'dept.id': 1, 'dept.name': 'eng' },
    { 'emp.id': 2, 'emp.name': 'grace', 'emp.dept_id': 1, 'emp.salary': 120, 'emp.note': 'x', 'dept.id': 1, 'dept.name': 'eng' },
    { 'emp.id': 3, 'emp.name': 'linus', 'emp.dept_id': 2, 'emp.salary': 90, 'emp.note': null, 'dept.id': 2, 'dept.name': 'ops' },
  ]);
  // the ON condition is symmetric, and INNER is optional
  assert.deepEqual(db.query('SELECT * FROM emp INNER JOIN dept ON dept.id = emp.dept_id'),
    db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id'));
  // the left table determines row order; dept 3 matches no employee
  assert.deepEqual(names(db.query('SELECT * FROM dept JOIN emp ON dept.id = emp.dept_id')),
    ['ada', 'grace', 'linus']);
  // a NULL join key and an unmatched key both drop out of an INNER join
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id')).sort(), ['ada', 'grace', 'linus']);
  db.close();
});

test('slice 13: qualified and unqualified names resolve, and ambiguity is an error', () => {
  const db = Database.open(fresh('names'));
  seed(db);
  // aliases on qualified columns
  assert.deepEqual(db.query('SELECT emp.name AS who, dept.name AS team FROM emp JOIN dept ON emp.dept_id = dept.id'), [
    { who: 'ada', team: 'eng' }, { who: 'grace', team: 'eng' }, { who: 'linus', team: 'ops' },
  ]);
  // a qualified projection keeps its qualified name as the output key
  assert.deepEqual(db.query('SELECT emp.id, dept.id FROM emp JOIN dept ON emp.dept_id = dept.id'), [
    { 'emp.id': 1, 'dept.id': 1 }, { 'emp.id': 2, 'dept.id': 1 }, { 'emp.id': 3, 'dept.id': 2 },
  ]);
  // an unqualified name that exists in only one table resolves
  assert.deepEqual(db.query('SELECT salary FROM emp JOIN dept ON emp.dept_id = dept.id'),
    [{ salary: 100 }, { salary: 120 }, { salary: 90 }]);
  // name exists in both tables, so unqualified is ambiguous
  assert.throws(() => db.query('SELECT name FROM emp JOIN dept ON emp.dept_id = dept.id'),
    /ambiguous column: name/);
  assert.throws(() => db.query('SELECT nope FROM emp JOIN dept ON emp.dept_id = dept.id'),
    /no such column: nope/);
  assert.throws(() => db.query('SELECT emp.nope FROM emp JOIN dept ON emp.dept_id = dept.id'),
    /no such column: emp\.nope/);
  assert.throws(() => db.query('SELECT other.id FROM emp JOIN dept ON emp.dept_id = dept.id'),
    /unknown table qualifier: other/);
  db.close();
});

test('slice 13: WHERE on either side filters before the join', () => {
  const db = Database.open(fresh('where'));
  seed(db);
  assert.deepEqual(names(db.query("SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE dept.name = 'eng'")),
    ['ada', 'grace']);
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE emp.salary >= 100')),
    ['ada', 'grace']);
  // unqualified column that exists in one table only
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE salary > 100')),
    ['grace']);
  assert.deepEqual(names(db.query("SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE dept.name = 'eng' AND salary >= 120")),
    ['grace']);
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE dept.id = 2')),
    ['linus']);
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE dept_id = 1')),
    ['ada', 'grace']);
  // no match at all
  assert.deepEqual(db.query("SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE dept.name = 'zzz'"), []);
  // WHERE ambiguity and unknown columns are errors
  assert.throws(() => db.query("SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE name = 'eng'"),
    /ambiguous column: name/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE dept.nope = 1'),
    /no such column: dept\.nope/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE other.id = 1'),
    /unknown table qualifier: other/);
  db.close();
});

test('slice 13: ORDER BY over joined rows keeps NULLs last for ASC and first for DESC, then LIMIT', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  // note: grace 'x', ada NULL, linus NULL — NULLs last for ASC, ties keep nested-loop order
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY emp.note ASC')),
    ['grace', 'ada', 'linus']);
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY emp.note DESC')),
    ['ada', 'linus', 'grace']);
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY salary DESC')),
    ['grace', 'ada', 'linus']);
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY dept.id DESC')),
    ['linus', 'ada', 'grace']);
  assert.deepEqual(names(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY salary DESC LIMIT 2')),
    ['grace', 'ada']);
  assert.deepEqual(db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY salary LIMIT 0'), []);
  // an unqualified ORDER BY name that exists on both sides is ambiguous
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY name'),
    /ambiguous column: name/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY nope'),
    /no such column: nope/);
  db.close();
});

test('slice 13: rejected join forms have named errors, and a join respects snapshot visibility', () => {
  const db = Database.open(fresh('forms'));
  seed(db);
  // LEFT JOIN became a feature in slice 14; the other kinds are still rejected
  assert.throws(() => db.query('SELECT * FROM emp FULL JOIN dept ON emp.dept_id = dept.id'),
    /only INNER or LEFT JOIN are supported/);
  assert.throws(() => db.query('SELECT * FROM emp RIGHT JOIN dept ON emp.dept_id = dept.id'),
    /only INNER or LEFT JOIN are supported/);
  assert.throws(() => db.query('SELECT * FROM emp CROSS JOIN dept'),
    /only INNER or LEFT JOIN are supported/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.salary > dept.id'),
    /only equality joins are supported/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.id = emp.id'),
    /join must connect emp and dept/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id JOIN dept ON dept.id = emp.id'),
    /only a two-table JOIN is supported/);
  // JOIN + GROUP BY became a feature in slice 15; a grouped join now returns groups
  assert.deepEqual(db.query('SELECT dept.name AS team, COUNT(*) AS n FROM emp JOIN dept ON emp.dept_id = dept.id GROUP BY dept.name ORDER BY team'),
    [{ team: 'eng', n: 2 }, { team: 'ops', n: 1 }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS n FROM emp JOIN dept ON emp.dept_id = dept.id'), [{ n: 3 }]);
  // explain reports the left table's access path and the nested-loop join
  const e = db.explain('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE emp.id = 1');
  assert.equal(e.plan, 'index');
  assert.equal(e.join, 'nested-loop');
  assert.equal(db.explain('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id WHERE dept.id = 1').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM emp JOIN dept ON emp.dept_id = dept.id ORDER BY salary').order, 'sort');
  // snapshot visibility: an old snapshot sees the pre-update join, the new one sees the change
  const before = db.snapshot();
  db.exec("UPDATE dept SET name = 'platform' WHERE id = 1");
  db.exec('DELETE FROM emp WHERE id = 2');
  const after = db.snapshot();
  assert.deepEqual(before.query('SELECT emp.name AS who, dept.name AS team FROM emp JOIN dept ON emp.dept_id = dept.id'),
    [{ who: 'ada', team: 'eng' }, { who: 'grace', team: 'eng' }, { who: 'linus', team: 'ops' }]);
  assert.deepEqual(after.query('SELECT emp.name AS who, dept.name AS team FROM emp JOIN dept ON emp.dept_id = dept.id'),
    [{ who: 'ada', team: 'platform' }, { who: 'linus', team: 'ops' }]);
  before.close(); after.close(); db.close();
});
