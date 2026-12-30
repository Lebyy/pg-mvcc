import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc17-')), name + '.db');

// emp: ada (boss, no manager), grace/linus report to ada, mira reports to grace,
// zed reports to nobody (9), solo has no reports
function seed(db) {
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, manager_id INT, salary INT)');
  for (const [id, name, mgr, sal] of [
    [1, 'ada', null, 200], [2, 'grace', 1, 150], [3, 'linus', 1, 90],
    [4, 'mira', 2, 70], [5, 'zed', 9, 60], [6, 'solo', null, 50],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', ${mgr === null ? 'null' : mgr}, ${sal})`);
  }
}

test('slice 17: self-join with aliases joins a table to itself', () => {
  const db = Database.open(fresh('self'));
  seed(db);
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.name AS manager FROM emp a JOIN emp b ON a.manager_id = b.id ORDER BY who'), [
    { who: 'grace', manager: 'ada' },
    { who: 'linus', manager: 'ada' },
    { who: 'mira', manager: 'grace' },
  ]);
  // an unqualified join column resolves only when one side has it; here both do,
  // so the qualified form is the one that works
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.name AS manager, b.salary AS manager_salary FROM emp a JOIN emp b ON a.manager_id = b.id ' +
    'WHERE b.salary >= 150 ORDER BY manager_salary DESC, who'), [
    { who: 'grace', manager: 'ada', manager_salary: 200 },
    { who: 'linus', manager: 'ada', manager_salary: 200 },
    { who: 'mira', manager: 'grace', manager_salary: 150 },
  ]);
  // SELECT * returns the left alias's columns, then the right alias's
  const all = db.query('SELECT * FROM emp a JOIN emp b ON a.manager_id = b.id WHERE a.id = 4');
  assert.deepEqual(all, [{
    'a.id': 4, 'a.name': 'mira', 'a.manager_id': 2, 'a.salary': 70,
    'b.id': 2, 'b.name': 'grace', 'b.manager_id': 1, 'b.salary': 150,
  }]);
  // LIMIT after the sort, and ORDER BY DESC
  assert.deepEqual(db.query('SELECT a.name AS who FROM emp a JOIN emp b ON a.manager_id = b.id ORDER BY who DESC LIMIT 2'), [
    { who: 'mira' }, { who: 'linus' },
  ]);
  db.close();
});

test('slice 17: LEFT self-join NULL-fills the right alias and keeps unmatched rows', () => {
  const db = Database.open(fresh('self-left'));
  seed(db);
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.name AS manager, COUNT(*) AS n FROM emp a LEFT JOIN emp b ON a.manager_id = b.id ' +
    'GROUP BY a.name, b.name ORDER BY who'), [
    { who: 'ada', manager: null, n: 1 },
    { who: 'grace', manager: 'ada', n: 1 },
    { who: 'linus', manager: 'ada', n: 1 },
    { who: 'mira', manager: 'grace', n: 1 },
    { who: 'solo', manager: null, n: 1 },
    { who: 'zed', manager: null, n: 1 },
  ]);
  // COUNT(*) counts the row, COUNT(b.id) skips the NULL-filled right side
  assert.deepEqual(db.query(
    'SELECT a.name AS who, COUNT(*) AS n, COUNT(b.id) AS manager_rows FROM emp a LEFT JOIN emp b ON a.manager_id = b.id ' +
    'GROUP BY a.name HAVING COUNT(b.id) = 0 ORDER BY who'), [
    { who: 'ada', n: 1, manager_rows: 0 },
    { who: 'solo', n: 1, manager_rows: 0 },
    { who: 'zed', n: 1, manager_rows: 0 },
  ]);
  // a right-side WHERE on a LEFT self-join runs after the join
  assert.deepEqual(db.query(
    'SELECT a.name AS who FROM emp a LEFT JOIN emp b ON a.manager_id = b.id WHERE b.name = \'ada\' ORDER BY who'), [
    { who: 'grace' }, { who: 'linus' },
  ]);
  // AVG stays a float over the self-join
  assert.deepEqual(db.query('SELECT AVG(a.salary) AS avg FROM emp a JOIN emp b ON a.manager_id = b.id'), [
    { avg: 310 / 3 },
  ]);
  // empty set: COUNT 0, SUM NULL
  assert.deepEqual(db.query('SELECT COUNT(*) AS n, SUM(a.salary) AS total FROM emp a JOIN emp b ON a.manager_id = b.id WHERE a.id = 999'), [
    { n: 0, total: null },
  ]);
  db.close();
});

test('slice 17: self-join composes with GROUP BY, HAVING and expressions', () => {
  const db = Database.open(fresh('self-group'));
  seed(db);
  assert.deepEqual(db.query(
    'SELECT b.name AS mgr, COUNT(*) AS reports, SUM(a.salary) AS payroll, AVG(a.salary) AS avg ' +
    'FROM emp a JOIN emp b ON a.manager_id = b.id GROUP BY b.name ORDER BY mgr'), [
    { mgr: 'ada', reports: 2, payroll: 240, avg: 120 },
    { mgr: 'grace', reports: 1, payroll: 70, avg: 70 },
  ]);
  // HAVING OR over self-joined aggregates: grace has 1 report and payroll 70, so it
  // matches only through the alias branch
  assert.deepEqual(db.query(
    'SELECT b.name AS mgr, COUNT(*) AS reports, SUM(a.salary) AS payroll FROM emp a JOIN emp b ON a.manager_id = b.id ' +
    'GROUP BY b.name HAVING COUNT(*) > 1 OR SUM(a.salary) > 100 ORDER BY mgr'), [
    { mgr: 'ada', reports: 2, payroll: 240 },
  ]);
  assert.deepEqual(db.query(
    'SELECT b.name AS mgr, COUNT(*) AS reports, SUM(a.salary) AS payroll FROM emp a JOIN emp b ON a.manager_id = b.id ' +
    'GROUP BY b.name HAVING COUNT(*) > 1 OR payroll < 100 ORDER BY mgr'), [
    { mgr: 'ada', reports: 2, payroll: 240 },
    { mgr: 'grace', reports: 1, payroll: 70 },
  ]);
  // GROUP BY 1 and a LOWER expression over a self-join
  assert.deepEqual(db.query(
    'SELECT LOWER(b.name) AS mgr, COUNT(*) AS reports FROM emp a JOIN emp b ON a.manager_id = b.id GROUP BY 1 ORDER BY mgr'), [
    { mgr: 'ada', reports: 2 }, { mgr: 'grace', reports: 1 },
  ]);
  // explain names the nested loop and hash group on the self-join
  const ex = db.explain('SELECT b.name AS mgr, COUNT(*) AS reports FROM emp a JOIN emp b ON a.manager_id = b.id GROUP BY b.name');
  assert.equal(ex.join, 'nested-loop');
  assert.equal(ex.joinKind, 'inner');
  assert.equal(ex.group, 'hash');
  db.close();
});

test('slice 17: a self-join without distinct aliases keeps a named rejection', () => {
  const db = Database.open(fresh('self-alias'));
  seed(db);
  assert.throws(() => db.query('SELECT emp.name FROM emp JOIN emp ON emp.manager_id = emp.id'),
    /self-join needs distinct aliases: emp/);
  assert.throws(() => db.query('SELECT e.name FROM emp e JOIN emp e ON e.manager_id = e.id'),
    /duplicate table alias: e/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.manager_id = b.id WHERE id = 1'),
    /ambiguous column: id/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.manager_id = b.id ORDER BY name'),
    /ambiguous column: name/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.manager_id = b.id GROUP BY name'),
    /ambiguous column: name/);
  // the ON condition must still connect the two aliases with one equality
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.manager_id = a.id'),
    /join must connect a and b/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.manager_id > b.id'),
    /only equality joins are supported/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.manager_id = b.id AND a.id = b.id'),
    /only one equality ON predicate is supported/);
  db.close();
});

test('slice 17: self-join still rejects the join forms that stay out', () => {
  const db = Database.open(fresh('self-out'));
  seed(db);
  const base = 'SELECT a.name FROM emp a JOIN emp b ON a.manager_id = b.id';
  assert.throws(() => db.query('SELECT a.name FROM emp a RIGHT JOIN emp b ON a.manager_id = b.id'),
    /only INNER or LEFT JOIN are supported: RIGHT JOIN/);
  assert.throws(() => db.query('SELECT a.name FROM emp a FULL JOIN emp b ON a.manager_id = b.id'),
    /only INNER or LEFT JOIN are supported: FULL JOIN/);
  assert.throws(() => db.query('SELECT a.name FROM emp a CROSS JOIN emp b'),
    /only INNER or LEFT JOIN are supported: CROSS JOIN/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.manager_id = b.id JOIN emp c ON c.id = a.id'),
    /only a two-table JOIN is supported/);
  assert.throws(() => db.query('SELECT a.name FROM emp a LEFT JOIN emp b USING (manager_id)'),
    /USING is not supported/);
  assert.throws(() => db.query(`${base} ORDER BY 1`), /ORDER BY ordinal is not supported: 1/);
  // NULLS FIRST/LAST became a feature in slice 18; an unknown NULLS direction is still named
  assert.throws(() => db.query(`${base} ORDER BY a.name DESC NULLS MIDDLE`), /ORDER BY NULLS FIRST\/LAST is not supported/);
  // DISTINCT became a feature in slice 19; DISTINCT ON without ORDER BY is named
  assert.throws(() => db.query('SELECT DISTINCT ON (a.name) a.name FROM emp a JOIN emp b ON a.manager_id = b.id'),
    /DISTINCT ON needs ORDER BY/);
  assert.throws(() => db.query('SELECT COUNT(DISTINCT a.name) AS n FROM emp a JOIN emp b ON a.manager_id = b.id'),
    /COUNT\(DISTINCT \.\.\.\) is not supported/);
  assert.throws(() => db.query('SELECT a.name, COUNT(*) OVER () AS n FROM emp a JOIN emp b ON a.manager_id = b.id'),
    /window functions are not supported/);
  assert.throws(() => db.query('SELECT * FROM emp a JOIN emp b ON a.manager_id = b.id GROUP BY a.name'),
    /SELECT \* with GROUP BY is not supported/);
  db.close();
});

test('slice 17: self-join respects snapshot visibility', () => {
  const db = Database.open(fresh('self-snap'));
  seed(db);
  const before = db.snapshot();
  db.exec("UPDATE emp SET name = 'ADA' WHERE id = 1");
  db.exec('INSERT INTO emp VALUES (7, \'newbie\', 2, 40)');
  // the old snapshot sees the old manager name and no new report
  assert.deepEqual(before.query(
    'SELECT a.name AS who, b.name AS manager FROM emp a JOIN emp b ON a.manager_id = b.id WHERE a.id = 4'), [
    { who: 'mira', manager: 'grace' },
  ]);
  assert.deepEqual(before.query(
    'SELECT a.name AS who, b.name AS manager FROM emp a JOIN emp b ON a.manager_id = b.id ORDER BY who'), [
    { who: 'grace', manager: 'ada' }, { who: 'linus', manager: 'ada' }, { who: 'mira', manager: 'grace' },
  ]);
  // a new query sees the update and the new row
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.name AS manager FROM emp a JOIN emp b ON a.manager_id = b.id WHERE a.id = 4'), [
    { who: 'mira', manager: 'grace' },
  ]);
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.name AS manager FROM emp a JOIN emp b ON a.manager_id = b.id ORDER BY who'), [
    { who: 'grace', manager: 'ADA' }, { who: 'linus', manager: 'ADA' },
    { who: 'mira', manager: 'grace' }, { who: 'newbie', manager: 'grace' },
  ]);
  db.close();
});
