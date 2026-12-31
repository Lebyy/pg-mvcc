import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc21-')), name + '.db');

// dept: 1 eng, 2 ops. emp: 1 ada/1/100, 2 grace/1/120, 3 linus/2/90,
// 4 mira/NULL/50. mira's key is NULL: NULL is an ordinary value for a
// CROSS JOIN, so mira still crosses with every dept.
function seed(db) {
  db.exec('CREATE TABLE dept (id INT PRIMARY KEY, name TEXT)');
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, dept_id INT, salary INT)');
  for (const [id, name] of [[1, 'eng'], [2, 'ops']]) {
    db.exec(`INSERT INTO dept VALUES (${id}, '${name}')`);
  }
  for (const [id, name, did, sal] of [
    [1, 'ada', 1, 100], [2, 'grace', 1, 120], [3, 'linus', 2, 90], [4, 'mira', null, 50],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', ${did === null ? 'null' : did}, ${sal})`);
  }
}

const pairs = (rows) => rows.map((r) => `${r.who}/${r.team}`);

test('slice 21: explicit CROSS JOIN is a cartesian product, left-major then right', () => {
  const db = Database.open(fresh('cross-plain'));
  seed(db);
  // every left row pairs with every right row; the left row is the outer
  // loop, so all right rows for ada come before any for grace
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e CROSS JOIN dept d'), [
    { who: 'ada', team: 'eng' },
    { who: 'ada', team: 'ops' },
    { who: 'grace', team: 'eng' },
    { who: 'grace', team: 'ops' },
    { who: 'linus', team: 'eng' },
    { who: 'linus', team: 'ops' },
    { who: 'mira', team: 'eng' },
    { who: 'mira', team: 'ops' },
  ]);
  // the left side is the first table named: dept first means dept-major
  assert.deepEqual(db.query(
    'SELECT d.name AS team, e.name AS who FROM dept d CROSS JOIN emp e').map((r) => `${r.team}/${r.who}`), [
    'eng/ada', 'eng/grace', 'eng/linus', 'eng/mira',
    'ops/ada', 'ops/grace', 'ops/linus', 'ops/mira',
  ]);
  // a NULL join key is an ordinary value here: mira crosses with both depts
  assert.deepEqual(pairs(db.query("SELECT e.name AS who, d.name AS team FROM emp e CROSS JOIN dept d WHERE e.name = 'mira'")),
    ['mira/eng', 'mira/ops']);
  db.close();
});

test('slice 21: the comma form is the same cartesian product', () => {
  const db = Database.open(fresh('cross-comma'));
  seed(db);
  const explicit = db.query('SELECT e.name AS who, d.name AS team FROM emp e CROSS JOIN dept d');
  assert.deepEqual(db.query('SELECT e.name AS who, d.name AS team FROM emp e, dept d'), explicit);
  assert.deepEqual(db.query('SELECT e.name AS who, d.name AS team FROM emp e, dept d ORDER BY who, team'), [
    { who: 'ada', team: 'eng' }, { who: 'ada', team: 'ops' },
    { who: 'grace', team: 'eng' }, { who: 'grace', team: 'ops' },
    { who: 'linus', team: 'eng' }, { who: 'linus', team: 'ops' },
    { who: 'mira', team: 'eng' }, { who: 'mira', team: 'ops' },
  ]);
  // no aliases: the table names are the qualifiers
  assert.deepEqual(db.query('SELECT emp.name AS who, dept.name AS team FROM emp, dept LIMIT 3'), [
    { who: 'ada', team: 'eng' }, { who: 'ada', team: 'ops' }, { who: 'grace', team: 'eng' },
  ]);
  db.close();
});

test('slice 21: CROSS JOIN takes no ON clause, and the ON-less forms stay named', () => {
  const db = Database.open(fresh('cross-on'));
  seed(db);
  // an ON clause on a CROSS JOIN is a named error, explicit and comma form
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d ON e.dept_id = d.id'),
    /CROSS JOIN does not take ON/);
  assert.throws(() => db.query('SELECT * FROM emp e, dept d ON e.dept_id = d.id'),
    /CROSS JOIN does not take ON/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d USING (dept_id)'),
    /USING is not supported/);
  // a third table is still out, in every spelling
  assert.throws(() => db.query('SELECT * FROM emp e, dept d, dept d2, dept d3'), /only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d CROSS JOIN dept d2 CROSS JOIN dept d3'), /only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d JOIN emp x ON x.id = e.id'), /only equality joins are supported|CROSS JOIN and ON JOIN cannot be mixed in a chain/);
  // a self CROSS JOIN still needs two distinct aliases
  assert.throws(() => db.query('SELECT * FROM emp CROSS JOIN emp'), /self-join needs distinct aliases: emp/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN emp e'), /duplicate table alias: e/);
  assert.deepEqual(db.query('SELECT COUNT(*) AS n FROM emp a CROSS JOIN emp b'), [{ n: 16 }]);
  db.close();
});

test('slice 21: CROSS JOIN composes with WHERE, ORDER BY NULLS placement, aliases and LIMIT', () => {
  const db = Database.open(fresh('cross-compose'));
  seed(db);
  // WHERE splits by side and filters each scan before the product
  assert.deepEqual(db.query(
    "SELECT e.name AS who, d.name AS team FROM emp e CROSS JOIN dept d WHERE d.name = 'ops' ORDER BY who"), [
    { who: 'ada', team: 'ops' }, { who: 'grace', team: 'ops' },
    { who: 'linus', team: 'ops' }, { who: 'mira', team: 'ops' },
  ]);
  // ORDER BY with per-key NULLS placement: a missing key (no match under an
  // equality) sorts per key; NULLS LAST keeps the NULL keys at the end
  assert.deepEqual(db.query(
    "SELECT e.name AS who, d.name AS team FROM emp e CROSS JOIN dept d WHERE d.name = 'ops' " +
    'ORDER BY e.dept_id ASC NULLS LAST, who ASC').map((r) => r.who), ['ada', 'grace', 'linus', 'mira']);
  // ORDER BY an output alias, then LIMIT
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e, dept d ORDER BY team DESC, who ASC LIMIT 3'), [
    { who: 'ada', team: 'ops' }, { who: 'grace', team: 'ops' }, { who: 'linus', team: 'ops' },
  ]);
  // a column = column predicate is not supported (a literal only), so the
  // comma form filters by value, not by comparing two columns
  assert.deepEqual(db.query(
    "SELECT e.name AS who, d.name AS team FROM emp e, dept d WHERE e.dept_id = 1 AND d.name = 'eng' ORDER BY who"), [
    { who: 'ada', team: 'eng' }, { who: 'grace', team: 'eng' },
  ]);
  // ambiguous unqualified names are still named
  assert.throws(() => db.query('SELECT id FROM emp e CROSS JOIN dept d'), /ambiguous column: id/);
  db.close();
});

test('slice 21: CROSS JOIN composes with GROUP BY, aggregates and HAVING', () => {
  const db = Database.open(fresh('cross-group'));
  seed(db);
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people FROM emp e CROSS JOIN dept d GROUP BY d.name ORDER BY team'), [
    { team: 'eng', n: 4, people: 4 }, { team: 'ops', n: 4, people: 4 },
  ]);
  assert.deepEqual(db.query(
    "SELECT d.name AS team, COUNT(*) AS n FROM emp e CROSS JOIN dept d WHERE e.name <> 'mira' GROUP BY d.name ORDER BY team"), [
    { team: 'eng', n: 3 }, { team: 'ops', n: 3 },
  ]);
  assert.deepEqual(db.query(
    'SELECT e.name AS who, SUM(d.id) AS total FROM emp e CROSS JOIN dept d GROUP BY e.name HAVING SUM(d.id) > 2 ORDER BY who'), [
    { who: 'ada', total: 3 }, { who: 'grace', total: 3 }, { who: 'linus', total: 3 }, { who: 'mira', total: 3 },
  ]);
  assert.deepEqual(db.query(
    'SELECT d.name AS team, MIN(e.salary) AS lo, MAX(e.salary) AS hi, AVG(e.salary) AS avg FROM emp e CROSS JOIN dept d GROUP BY d.name ORDER BY team'), [
    { team: 'eng', lo: 50, hi: 120, avg: 90 }, { team: 'ops', lo: 50, hi: 120, avg: 90 },
  ]);
  db.close();
});

test('slice 21: CROSS JOIN composes with DISTINCT/DISTINCT ON, explain, and outer joins stay put', () => {
  const db = Database.open(fresh('cross-distinct'));
  seed(db);
  // DISTINCT dedupes the projected tuple
  assert.deepEqual(db.query('SELECT DISTINCT d.name AS team FROM emp e CROSS JOIN dept d ORDER BY team'),
    [{ team: 'eng' }, { team: 'ops' }]);
  // DISTINCT ON keeps the first row per key in ORDER BY order
  assert.deepEqual(db.query(
    'SELECT DISTINCT ON (d.name) d.name AS team, e.name AS who, e.salary AS salary FROM emp e CROSS JOIN dept d ' +
    'ORDER BY d.name, salary DESC'), [
    { team: 'eng', who: 'grace', salary: 120 },
    { team: 'ops', who: 'grace', salary: 120 },
  ]);
  // explain reports the cartesian nested loop; a CROSS step has no key
  assert.deepEqual(db.explain('SELECT * FROM emp e CROSS JOIN dept d'), {
    plan: 'seq', column: null, order: null, join: 'nested-loop', joinKind: 'cross', joinSteps: ['nested-loop'], buildSide: null, builtSide: null, joinRows: null, group: null,
  });
  assert.equal(db.explain('SELECT COUNT(*) AS n FROM emp e, dept d').joinKind, 'cross');
  // the outer joins are untouched: LEFT still NULL-fills, RIGHT still mirrors
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY who'), [
    { who: 'ada', team: 'eng' }, { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' }, { who: 'mira', team: null },
  ]);
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id ' +
    'ORDER BY team, who NULLS LAST'), [
    { who: 'ada', team: 'eng' }, { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' },
  ]);
  db.close();
});
