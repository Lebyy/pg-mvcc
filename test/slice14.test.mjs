import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc14-')), name + '.db');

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

const who = (rows) => rows.map((r) => r.who);
const pair = (rows) => rows.map((r) => `${r.who}/${r.team}`);

test('slice 14: aliases qualify both sides of a join and replace the table name', () => {
  const db = Database.open(fresh('alias'));
  seed(db);
  // the output columns are keyed by the alias, left table first
  assert.deepEqual(db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id'), [
    { 'e.id': 1, 'e.name': 'ada', 'e.dept_id': 1, 'e.salary': 100, 'e.note': null, 'd.id': 1, 'd.name': 'eng' },
    { 'e.id': 2, 'e.name': 'grace', 'e.dept_id': 1, 'e.salary': 120, 'e.note': 'x', 'd.id': 1, 'd.name': 'eng' },
    { 'e.id': 3, 'e.name': 'linus', 'e.dept_id': 2, 'e.salary': 90, 'e.note': null, 'd.id': 2, 'd.name': 'ops' },
  ]);
  // AS is optional and means the same thing
  assert.deepEqual(db.query('SELECT * FROM emp AS e JOIN dept AS d ON e.dept_id = d.id'),
    db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id'));
  // an alias replaces the table name as the qualifier
  assert.throws(() => db.query('SELECT emp.name FROM emp e JOIN dept d ON e.dept_id = d.id'),
    /unknown table qualifier: emp/);
  assert.throws(() => db.query('SELECT dept.name FROM emp e JOIN dept d ON e.dept_id = d.id'),
    /unknown table qualifier: dept/);
  // the bare table name is not an alias either
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON emp.dept_id = d.id'),
    /unknown table qualifier: emp/);
  // projection aliases over aliased columns keep the AS name as the key
  assert.deepEqual(db.query('SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id ORDER BY e.salary DESC'),
    [{ who: 'grace', team: 'eng' }, { who: 'ada', team: 'eng' }, { who: 'linus', team: 'ops' }]);
  // same column name on both sides still needs the alias; a unique one does not
  assert.deepEqual(db.query('SELECT e.id, d.id FROM emp e JOIN dept d ON e.dept_id = d.id ORDER BY e.id'),
    [{ 'e.id': 1, 'd.id': 1 }, { 'e.id': 2, 'd.id': 1 }, { 'e.id': 3, 'd.id': 2 }]);
  assert.throws(() => db.query('SELECT name FROM emp e JOIN dept d ON e.dept_id = d.id'),
    /ambiguous column: name/);
  assert.deepEqual(db.query('SELECT e.name AS who, salary FROM emp e JOIN dept d ON e.dept_id = d.id ORDER BY salary'),
    [{ who: 'linus', salary: 90 }, { who: 'ada', salary: 100 }, { who: 'grace', salary: 120 }]);
  db.close();
});

test('slice 14: aliases resolve in SELECT, WHERE, ORDER BY and ON, and in a single-table query', () => {
  const db = Database.open(fresh('resolve'));
  seed(db);
  assert.deepEqual(who(db.query("SELECT e.name AS who FROM emp e JOIN dept d ON e.dept_id = d.id WHERE d.name = 'eng' ORDER BY e.salary DESC")),
    ['grace', 'ada']);
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e JOIN dept d ON e.dept_id = d.id WHERE e.salary > 80 ORDER BY e.name')),
    ['ada', 'grace', 'linus']);
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id ORDER BY d.name, e.salary DESC')),
    ['grace/eng', 'ada/eng', 'linus/ops']);
  // the ON condition may name the aliased columns in either order
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e JOIN dept d ON d.id = e.dept_id ORDER BY e.id')),
    ['ada', 'grace', 'linus']);
  // aliases work in a plain single-table query too (a plain SELECT returns
  // the whole row, as it always has; the alias only changes the qualifier)
  assert.deepEqual(db.query('SELECT * FROM emp e WHERE e.salary > 100'),
    [{ id: 2, name: 'grace', dept_id: 1, salary: 120, note: 'x' }]);
  assert.deepEqual(db.query('SELECT * FROM emp AS e ORDER BY e.salary DESC LIMIT 2').map((r) => r.name),
    ['grace', 'ada']);
  assert.throws(() => db.query('SELECT emp.name FROM emp e'), /unknown table qualifier: emp/);
  assert.throws(() => db.query('SELECT e.nope FROM emp e JOIN dept d ON e.dept_id = d.id'), /no such column: e.nope/);
  assert.throws(() => db.query('SELECT e.name FROM emp e JOIN dept d ON e.dept_id = d.id ORDER BY d.nope'),
    /no such column: d.nope/);
  db.close();
});

test('slice 14: LEFT JOIN keeps unmatched left rows with NULL right columns', () => {
  const db = Database.open(fresh('left'));
  seed(db);
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.id')),
    ['ada/eng', 'grace/eng', 'linus/ops', 'mira/null', 'ghost/null']);
  // every right column is NULL-filled, including the key
  const rows = db.query('SELECT * FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.id');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[3], {
    'e.id': 4, 'e.name': 'mira', 'e.dept_id': null, 'e.salary': 50, 'e.note': 'y',
    'd.id': null, 'd.name': null,
  });
  assert.deepEqual(rows[4], {
    'e.id': 5, 'e.name': 'ghost', 'e.dept_id': 9, 'e.salary': 70, 'e.note': 'z',
    'd.id': null, 'd.name': null,
  });
  // a NULL join key never matches a right row
  assert.equal(db.query('SELECT * FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE e.id = 4')[0]['d.name'], null);
  // matched rows are unchanged, and INNER JOIN still drops the unmatched ones
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE d.name = \'eng\' ORDER BY e.id')),
    ['ada/eng', 'grace/eng']);
  assert.equal(db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id').length, 3);
  db.close();
});

test('slice 14: LEFT OUTER JOIN is the same, and an empty right side still yields the left row', () => {
  const db = Database.open(fresh('outer'));
  seed(db);
  // reversed direction: every dept keeps its row, and the empty dept gets NULL emp columns
  assert.deepEqual(db.query('SELECT d.name AS team, e.name AS who FROM dept d LEFT JOIN emp e ON e.dept_id = d.id ORDER BY d.id'),
    [{ team: 'eng', who: 'ada' }, { team: 'eng', who: 'grace' }, { team: 'ops', who: 'linus' }, { team: 'empty', who: null }]);
  // OUTER is optional noise
  assert.deepEqual(db.query('SELECT * FROM dept d LEFT OUTER JOIN emp e ON e.dept_id = d.id ORDER BY d.id'),
    db.query('SELECT * FROM dept d LEFT JOIN emp e ON e.dept_id = d.id ORDER BY d.id'));
  const rows = db.query('SELECT * FROM dept d LEFT OUTER JOIN emp e ON e.dept_id = d.id ORDER BY d.id');
  assert.deepEqual(rows[3], {
    'd.id': 3, 'd.name': 'empty',
    'e.id': null, 'e.name': null, 'e.dept_id': null, 'e.salary': null, 'e.note': null,
  });
  db.close();
});

test('slice 14: LEFT JOIN with WHERE on the left keeps NULL rows, WHERE on the right drops them', () => {
  const db = Database.open(fresh('where'));
  seed(db);
  // a left predicate filters the left rows before the join
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE e.salary >= 90 ORDER BY e.id')),
    ['ada/eng', 'grace/eng', 'linus/ops']);
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE e.dept_id = 9')),
    ['ghost/null']);
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE e.id = 4')),
    ['mira/null']);
  // a right predicate is a real WHERE over the joined row, so NULL-filled rows fail it
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE d.name = \'ops\'')),
    ['linus/ops']);
  assert.deepEqual(pair(db.query("SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE e.salary > 80 AND d.name = 'ops'")),
    ['linus/ops']);
  assert.deepEqual(db.query("SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE d.name = 'nope'"), []);
  db.close();
});

test('slice 14: LEFT JOIN keeps the slice 11/12 ordering rules and LIMIT applies after the sort', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  // NULLs last for ASC: the two unmatched employees come last
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY d.name ASC')),
    ['ada', 'grace', 'linus', 'mira', 'ghost']);
  // NULLs first for DESC
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY d.name DESC')),
    ['mira', 'ghost', 'linus', 'ada', 'grace']);
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.salary DESC LIMIT 3')),
    ['grace', 'ada', 'linus']);
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id LIMIT 2')),
    ['ada', 'grace']);
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.name DESC LIMIT 1')),
    ['mira']);
  // an unqualified ORDER BY name that is unique still resolves
  assert.deepEqual(who(db.query('SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY salary')),
    ['mira', 'ghost', 'linus', 'ada', 'grace']);
  db.close();
});

test('slice 14: bad alias and join forms keep named errors', () => {
  const db = Database.open(fresh('forms'));
  seed(db);
  assert.throws(() => db.query('SELECT * FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id'),
    /only INNER or LEFT JOIN are supported: RIGHT JOIN/);
  assert.throws(() => db.query('SELECT * FROM emp e FULL JOIN dept d ON e.dept_id = d.id'),
    /only INNER or LEFT JOIN are supported: FULL JOIN/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d'),
    /only INNER or LEFT JOIN are supported: CROSS JOIN/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.salary > d.id'),
    /only equality joins are supported/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.id = e.dept_id'),
    /join must connect e and d/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN dept d2 ON d2.id = e.dept_id'),
    /only a two-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e LEFT JOIN dept d USING (dept_id)'),
    /USING is not supported/);
  // self-join with distinct aliases became a feature in slice 17; without aliases it is named
  assert.throws(() => db.query('SELECT * FROM emp JOIN emp ON emp.dept_id = emp.id'),
    /self-join needs distinct aliases: emp/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept e ON e.dept_id = e.id'),
    /duplicate table alias: e/);
  // LEFT JOIN + GROUP BY became a feature in slice 15 (NULL-fill composes)
  assert.deepEqual(db.query('SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY d.name ORDER BY team'),
    [{ team: 'empty', n: 1, people: 0 }, { team: 'eng', n: 2, people: 2 }, { team: 'ops', n: 1, people: 1 }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS n FROM emp e LEFT JOIN dept d ON e.dept_id = d.id'), [{ n: 5 }]);
  db.close();
});

test('slice 14: explain names the join kind, and a LEFT JOIN respects snapshot visibility', () => {
  const db = Database.open(fresh('explain'));
  seed(db);
  const left = db.explain('SELECT * FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE e.id = 1');
  assert.equal(left.plan, 'index');
  assert.equal(left.join, 'nested-loop');
  assert.equal(left.joinKind, 'left');
  const inner = db.explain('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id WHERE d.id = 1');
  assert.equal(inner.plan, 'seq');
  assert.equal(inner.join, 'nested-loop');
  assert.equal(inner.joinKind, 'inner');
  assert.equal(db.explain('SELECT * FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.salary').order, 'sort');
  // snapshot visibility: an old snapshot sees the pre-update left join, the new one sees the change
  const before = db.snapshot();
  db.exec("UPDATE dept SET name = 'platform' WHERE id = 1");
  db.exec('DELETE FROM emp WHERE id = 2');
  assert.deepEqual(pair(before.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.id')),
    ['ada/eng', 'grace/eng', 'linus/ops', 'mira/null', 'ghost/null']);
  assert.deepEqual(pair(db.query('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.id')),
    ['ada/platform', 'linus/ops', 'mira/null', 'ghost/null']);
  db.close();
});
