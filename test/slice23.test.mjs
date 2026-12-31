import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc23-')), name + '.db');

// dept: 1 eng, 2 ops, 3 empty. emp: ada/eng/100, grace/eng/120, linus/ops/90,
// mira/NULL/50. project: core (ada, 500), ui (grace, 300), ops1 (linus, 100),
// lost (ghost emp 9, 10). The 3-way chain emp -> dept -> project matches
// ada/eng/core, grace/eng/ui, linus/ops/ops1; mira has no dept, ghost has no emp.
function seed(db) {
  db.exec('CREATE TABLE dept (id INT PRIMARY KEY, name TEXT)');
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, dept_id INT, salary INT)');
  db.exec('CREATE TABLE project (id INT PRIMARY KEY, emp_id INT, title TEXT, budget INT)');
  for (const [id, name] of [[1, 'eng'], [2, 'ops'], [3, 'empty']]) {
    db.exec(`INSERT INTO dept VALUES (${id}, '${name}')`);
  }
  for (const [id, name, did, sal] of [
    [1, 'ada', 1, 100], [2, 'grace', 1, 120], [3, 'linus', 2, 90], [4, 'mira', null, 50],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', ${did === null ? 'null' : did}, ${sal})`);
  }
  for (const [id, eid, title, budget] of [
    [1, 1, 'core', 500], [2, 2, 'ui', 300], [3, 3, 'ops1', 100], [4, 9, 'lost', 10],
  ]) {
    db.exec(`INSERT INTO project VALUES (${id}, ${eid}, '${title}', ${budget})`);
  }
}

const chain = 'FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id';

test('slice 23: a three-table JOIN is a left-deep nested loop, first pair then the third', () => {
  const db = Database.open(fresh('plain'));
  seed(db);
  // ON of the second join references the first table (e) and the third (p);
  // the first pair is matched first, then project is scanned for each pair row
  assert.deepEqual(db.query(
    `SELECT e.name AS who, d.name AS team, p.title AS title ${chain} ORDER BY p.id`), [
    { who: 'ada', team: 'eng', title: 'core' },
    { who: 'grace', team: 'eng', title: 'ui' },
    { who: 'linus', team: 'ops', title: 'ops1' },
  ]);
  // the ON columns can be written in either order and qualified output works
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team, p.title AS title FROM emp e ' +
    'JOIN dept d ON d.id = e.dept_id JOIN project p ON e.id = p.emp_id ORDER BY e.id'), [
    { who: 'ada', team: 'eng', title: 'core' },
    { who: 'grace', team: 'eng', title: 'ui' },
    { who: 'linus', team: 'ops', title: 'ops1' },
  ]);
  // the ON of the second join may reference the middle table (d) and the
  // third (p): d.id = p.id keeps p.id 1 (core) with ada and grace, p.id 2
  // (ui) with linus, and drops ops1 (p.id 3, no dept 3)
  assert.deepEqual(db.query(
    'SELECT e.name AS who, p.title AS title FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id JOIN project p ON d.id = p.id ORDER BY e.id'), [
    { who: 'ada', title: 'core' },
    { who: 'grace', title: 'core' },
    { who: 'linus', title: 'ui' },
  ]);
  // unqualified columns resolve when only one table has the name, and
  // SELECT * lists the three tables' columns in chain order, all qualified
  const star = db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id');
  assert.equal(star.length, 3);
  assert.deepEqual(Object.keys(star[0]), [
    'e.id', 'e.name', 'e.dept_id', 'e.salary',
    'd.id', 'd.name',
    'p.id', 'p.emp_id', 'p.title', 'p.budget',
  ]);
  assert.deepEqual(star[0], {
    'e.id': 1, 'e.name': 'ada', 'e.dept_id': 1, 'e.salary': 100,
    'd.id': 1, 'd.name': 'eng',
    'p.id': 1, 'p.emp_id': 1, 'p.title': 'core', 'p.budget': 500,
  });
  // a column that exists in more than one table is ambiguous when unqualified
  assert.throws(() => db.query(`SELECT name ${chain}`), /ambiguous column: name/);
  assert.throws(() => db.query(`SELECT id ${chain}`), /ambiguous column: id/);
  // an unqualified column only one table has resolves to that table
  assert.deepEqual(db.query(
    `SELECT title, salary ${chain} ORDER BY salary DESC`).map((r) => `${r.title}/${r.salary}`),
  ['ui/120', 'core/100', 'ops1/90']);
  // a qualifier that is not one of the three aliases stays named
  assert.throws(() => db.query(`SELECT z.name ${chain}`), /unknown table qualifier: z/);
});

test('slice 23: the comma form chains three tables as a cartesian product, left-major', () => {
  const db = Database.open(fresh('comma'));
  seed(db);
  // 4 emp x 3 dept x 4 project = 48 rows; emp is the outer loop, then dept,
  // then project, so ada/eng comes first with all four projects
  const rows = db.query('SELECT e.name AS who, d.name AS team, p.title AS title FROM emp e, dept d, project p');
  assert.equal(rows.length, 48);
  assert.deepEqual(rows.slice(0, 5).map((r) => `${r.who}/${r.team}/${r.title}`), [
    'ada/eng/core', 'ada/eng/ui', 'ada/eng/ops1', 'ada/eng/lost',
    'ada/ops/core',
  ]);
  assert.deepEqual(rows.slice(45).map((r) => `${r.who}/${r.team}/${r.title}`), [
    'mira/empty/ui', 'mira/empty/ops1', 'mira/empty/lost',
  ]);
  // the comma form is the same as explicit CROSS JOIN chain
  const cross = db.query('SELECT e.name AS who, d.name AS team, p.title AS title FROM emp e CROSS JOIN dept d CROSS JOIN project p');
  assert.deepEqual(cross, rows);
  // a NULL key is an ordinary value for the product: mira (dept NULL) still crosses
  assert.equal(rows.filter((r) => r.who === 'mira').length, 12);
  // COUNT(*) over the product is the product of the counts
  assert.deepEqual(db.query('SELECT COUNT(*) AS n FROM emp e, dept d, project p'), [{ n: 48 }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS n FROM emp e CROSS JOIN dept d CROSS JOIN project p'), [{ n: 48 }]);
});

test('slice 23: outer joins at each stage NULL-fill and WHERE runs after all joins', () => {
  const db = Database.open(fresh('outer'));
  seed(db);
  // LEFT at the first stage, LEFT at the second: mira keeps NULL dept and
  // NULL project; each unmatched side is NULL-filled exactly once
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team, p.title AS title FROM emp e ' +
    'LEFT JOIN dept d ON e.dept_id = d.id LEFT JOIN project p ON p.emp_id = e.id ORDER BY e.id'), [
    { who: 'ada', team: 'eng', title: 'core' },
    { who: 'grace', team: 'eng', title: 'ui' },
    { who: 'linus', team: 'ops', title: 'ops1' },
    { who: 'mira', team: null, title: null },
  ]);
  // INNER first, then RIGHT at the second stage: the unmatched project
  // (ghost, emp 9) is kept once with every earlier column NULL
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team, p.title AS title FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id RIGHT JOIN project p ON p.emp_id = e.id ORDER BY p.id'), [
    { who: 'ada', team: 'eng', title: 'core' },
    { who: 'grace', team: 'eng', title: 'ui' },
    { who: 'linus', team: 'ops', title: 'ops1' },
    { who: null, team: null, title: 'lost' },
  ]);
  // FULL at the second stage keeps both the matched rows and both orphans
  const full = db.query(
    'SELECT e.name AS who, d.name AS team, p.title AS title FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id FULL JOIN project p ON p.emp_id = e.id ORDER BY p.id');
  assert.deepEqual(full.map((r) => `${r.who}/${r.team}/${r.title}`), [
    'ada/eng/core', 'grace/eng/ui', 'linus/ops/ops1', 'null/null/lost',
  ]);
  // LEFT first, then INNER on project: mira is NULL-filled then dropped by the
  // second join because p.emp_id = e.id cannot match a NULL e.id
  assert.deepEqual(db.query(
    'SELECT e.name AS who, p.title AS title FROM emp e ' +
    'LEFT JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id ORDER BY e.id'), [
    { who: 'ada', title: 'core' },
    { who: 'grace', title: 'ui' },
    { who: 'linus', title: 'ops1' },
  ]);
  // WHERE runs after the last join, so a NULL-filled column fails it:
  // e.salary > 50 keeps ada, grace, linus (mira 50 fails), and the ghost row
  // has a NULL e.salary so it fails too
  assert.deepEqual(db.query(
    'SELECT e.name AS who, p.title AS title FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id RIGHT JOIN project p ON p.emp_id = e.id ' +
    "WHERE e.salary > 50 ORDER BY p.id"), [
    { who: 'ada', title: 'core' },
    { who: 'grace', title: 'ui' },
    { who: 'linus', title: 'ops1' },
  ]);
  // and a WHERE on the right-most table works on the same final rows
  assert.deepEqual(db.query(
    "SELECT e.name AS who, p.title AS title FROM emp e " +
    "JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id WHERE p.title = 'ui'"), [
    { who: 'grace', title: 'ui' },
  ]);
});

test('slice 23: a three-table chain composes with GROUP BY, aggregates and HAVING parentheses/NOT', () => {
  const db = Database.open(fresh('group'));
  seed(db);
  // eng has two projects (core 500, ui 300); ops one (ops1 100)
  const g = 'SELECT d.name AS team, COUNT(*) AS n, SUM(p.budget) AS total, MAX(p.budget) AS hi, AVG(p.budget) AS avg FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id GROUP BY d.name';
  assert.deepEqual(db.query(`${g} ORDER BY team`), [
    { team: 'eng', n: 2, total: 800, hi: 500, avg: 400 },
    { team: 'ops', n: 1, total: 100, hi: 100, avg: 100 },
  ]);
  // HAVING with parentheses and NOT over a three-table group: (n > 1 AND total > 100) OR NOT (hi > 400)
  // eng: 2 > 1 and 800 > 100 -> true; ops: 1 > 1 false, NOT (100 > 400) -> true
  assert.deepEqual(db.query(`${g} HAVING (COUNT(*) > 1 AND SUM(p.budget) > 100) OR NOT (MAX(p.budget) > 400) ORDER BY team`), [
    { team: 'eng', n: 2, total: 800, hi: 500, avg: 400 },
    { team: 'ops', n: 1, total: 100, hi: 100, avg: 100 },
  ]);
  // aliases inside a parenthesised group and under NOT
  assert.deepEqual(db.query(`${g} HAVING NOT (n = 1) ORDER BY team`), [
    { team: 'eng', n: 2, total: 800, hi: 500, avg: 400 },
  ]);
  assert.deepEqual(db.query(`${g} HAVING NOT (n = 2 AND total > 100) ORDER BY team`), [
    { team: 'ops', n: 1, total: 100, hi: 100, avg: 100 },
  ]);
  // GROUP BY a column from the middle table, with an aggregate over the third
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(p.id) AS projects, SUM(e.salary) AS salaries FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id GROUP BY d.name ORDER BY team'), [
    { team: 'eng', projects: 2, salaries: 220 },
    { team: 'ops', projects: 1, salaries: 90 },
  ]);
  // a non-aggregate branch inside a parenthesised group is still named
  assert.throws(() => db.query(`${g} HAVING (COUNT(*) > 1 AND team = 'eng')`), /HAVING needs an aggregate comparison/);
  assert.throws(() => db.query(`${g} HAVING NOT (COUNT(*) > 1 OR team = 'eng')`), /HAVING needs an aggregate comparison/);
  // GROUP BY an ungrouped projected column stays named
  assert.throws(() => db.query(`SELECT e.name AS who, COUNT(*) AS n ${chain} GROUP BY d.name`),
    /column e.name must appear in GROUP BY or be inside an aggregate/);
});

test('slice 23: ORDER BY, DISTINCT, WHERE and LIMIT compose on the chain, and it sees snapshots', () => {
  const db = Database.open(fresh('compose'));
  seed(db);
  // ORDER BY a projected alias with per-key NULLS placement: NULL team first
  const left = 'FROM emp e LEFT JOIN dept d ON e.dept_id = d.id LEFT JOIN project p ON p.emp_id = e.id';
  assert.deepEqual(db.query(
    `SELECT e.name AS who, d.name AS team, p.title AS title ${left} ORDER BY d.name ASC NULLS FIRST, e.id ASC`).map((r) => `${r.who}/${r.team}`), [
    'mira/null', 'ada/eng', 'grace/eng', 'linus/ops',
  ]);
  assert.deepEqual(db.query(
    `SELECT e.name AS who, d.name AS team ${left} ORDER BY d.name ASC NULLS LAST, e.id ASC`).map((r) => `${r.who}/${r.team}`), [
    'ada/eng', 'grace/eng', 'linus/ops', 'mira/null',
  ]);
  // DESC with NULLS FIRST puts the NULL first as well
  assert.deepEqual(db.query(
    `SELECT e.name AS who, d.name AS team ${left} ORDER BY d.name DESC NULLS FIRST, e.id ASC`).map((r) => `${r.who}/${r.team}`), [
    'mira/null', 'linus/ops', 'ada/eng', 'grace/eng',
  ]);
  // DISTINCT on the team column over the chain
  assert.deepEqual(db.query(
    `SELECT DISTINCT d.name AS team ${chain} ORDER BY team`), [{ team: 'eng' }, { team: 'ops' }]);
  // DISTINCT ON (team) needs the ON columns to lead the ORDER BY; one row per team
  assert.deepEqual(db.query(
    `SELECT DISTINCT ON (d.name) d.name AS team, e.name AS who, p.title AS title ${chain} ORDER BY d.name, p.budget DESC`), [
    { team: 'eng', who: 'ada', title: 'core' },
    { team: 'ops', who: 'linus', title: 'ops1' },
  ]);
  assert.throws(() => db.query(
    `SELECT DISTINCT ON (d.name) d.name AS team, e.name AS who ${chain} ORDER BY e.name`),
  /DISTINCT ON columns must be the leading ORDER BY columns: d.name/);
  // LIMIT applies after the chain, sort and distinct
  assert.deepEqual(db.query(
    `SELECT e.name AS who, p.title AS title ${chain} ORDER BY p.budget DESC LIMIT 2`).map((r) => `${r.who}/${r.title}`), [
    'ada/core', 'grace/ui',
  ]);
  // a WHERE predicate is pushed to its own table only when every join is inner
  assert.deepEqual(db.query(
    `SELECT e.name AS who, p.title AS title ${chain} WHERE e.id = 2`).map((r) => `${r.who}/${r.title}`), [
    'grace/ui',
  ]);
  // snapshot visibility: a snapshot opened before the commit does not see the
  // new project through the three-table chain; one opened after does
  const t = db.transaction();
  t.exec("INSERT INTO project VALUES (5, 2, 'wip', 999)");
  const before = db.snapshot();
  assert.equal(before.query(`SELECT p.title AS title ${chain} WHERE p.id = 5`).length, 0, 'an uncommitted insert is not visible');
  t.commit();
  const after = db.snapshot();
  assert.deepEqual(after.query(`SELECT p.title AS title ${chain} WHERE p.id = 5`), [{ title: 'wip' }]);
  // explain: the first chain step is the hash join, the second stays the
  // nested loop, and it reports the first join's kind
  const ex = db.explain(`SELECT e.name AS who ${chain}`);
  assert.equal(ex.join, 'hash');
  assert.deepEqual(ex.joinSteps, ['hash', 'nested-loop']);
  assert.equal(ex.joinKind, 'inner');
  const exl = db.explain('SELECT e.name AS who FROM emp e LEFT JOIN dept d ON e.dept_id = d.id LEFT JOIN project p ON p.emp_id = e.id');
  assert.equal(exl.joinKind, 'left');
});

test('slice 23: a fourth table and mixed CROSS+ON chains stay named, and earlier rejections still hold', () => {
  const db = Database.open(fresh('named'));
  seed(db);
  // a fourth table is the next out-set item
  assert.throws(() => db.query('SELECT * FROM emp e, dept d, project p, dept d2'), /only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id JOIN dept d2 ON d2.id = e.dept_id'),
    /only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d CROSS JOIN project p CROSS JOIN dept d2'),
    /only a three-table JOIN is supported/);
  // a mixed CROSS + ON chain is rejected by name
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d JOIN project p ON p.emp_id = e.id'),
    /only equality joins are supported|CROSS JOIN and ON JOIN cannot be mixed in a chain/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id CROSS JOIN project p'),
    /CROSS JOIN and ON JOIN cannot be mixed in a chain/);
  // a comma after an ON join is the same mixed form
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id, project p'),
    /CROSS JOIN and ON JOIN cannot be mixed in a chain|only equality joins are supported/);
  // the ON of the second join must connect the new table to an earlier one
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON e.id = d.id'),
    /join must connect p and an earlier table/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.id = p.emp_id'),
    /join must connect p and an earlier table/);
  // the first join's ON must still connect its two tables
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.id = e.dept_id'),
    /join must connect e and d/);
  // USING, non-equality ON, multi-predicate ON, CROSS-with-ON stay named
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d USING (id)'), /USING is not supported/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id > d.id'), /only equality joins are supported/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id AND e.id = d.id'),
    /only one equality ON predicate is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d ON e.dept_id = d.id'),
    /CROSS JOIN does not take ON/);
  // a duplicate alias across the chain and a self-join without aliases
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project e ON e.id = d.id'),
    /duplicate table alias: e/);
  // without aliases the table name is the qualifier, so a three-table chain
  // by table name works; unqualified `name` is ambiguous across emp/dept
  assert.deepEqual(db.query('SELECT emp.name AS who FROM emp JOIN dept ON emp.dept_id = dept.id JOIN project ON project.emp_id = emp.id ORDER BY emp.id').map((r) => r.who), ['ada', 'grace', 'linus']);
  assert.throws(() => db.query('SELECT name FROM emp JOIN dept ON emp.dept_id = dept.id JOIN project ON project.emp_id = emp.id'),
    /ambiguous column: name/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN emp f ON f.id = e.id JOIN emp g ON g.id = e.id'),
    /only a three-table JOIN is supported/);
  // earlier named rejections and invariants still hold
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id WHERE e.dept_id IS NULL'),
    /unsupported predicate/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id WHERE e.id = d.id'),
    /bad literal: d\.id/);
  assert.throws(() => db.query('SELECT COUNT(DISTINCT d.name) AS n FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id'),
    /COUNT\(DISTINCT \.\.\.\) is not supported/);
  assert.throws(() => db.query('SELECT name, COUNT(*) OVER () AS n FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id'),
    /window functions are not supported/);
  // empty set over the chain: COUNT 0, other aggregates NULL
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, COUNT(p.id) AS c, SUM(p.budget) AS total, AVG(p.budget) AS avg FROM emp e ' +
    "JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id WHERE p.budget = 999999"), [
    { n: 0, c: 0, total: null, avg: null },
  ]);
  // AVG is still a float over the chain
  assert.deepEqual(db.query(
    'SELECT AVG(p.budget) AS avg FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id WHERE p.id = 2'),
  [{ avg: 300 }]);
  assert.equal(typeof db.query('SELECT AVG(p.budget) AS avg FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id')[0].avg, 'number');
});
