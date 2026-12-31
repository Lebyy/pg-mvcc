import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc20-')), name + '.db');

// dept: 1 eng, 2 ops, 3 empty. emp: 1 ada/1/100, 2 grace/1/120, 3 linus/2/90,
// 4 mira/NULL/50, 5 ghost/9/70. So ops has one person, empty has none, and
// mira + ghost have no matching dept (ghost's key 9 does not exist).
function seed(db) {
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

const pairs = (rows) => rows.map((r) => `${r.who}/${r.team}`);

test('slice 20: RIGHT JOIN keeps unmatched right rows with NULL left columns', () => {
  const db = Database.open(fresh('right-plain'));
  seed(db);
  // exact mirror of LEFT: the right rows survive, the left columns are NULL
  // when nothing matched. Row order is the join order: left rows in pk order
  // over the right rows in pk order, then the unmatched right rows in pk order.
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team, d.id AS did FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id ' +
    'ORDER BY did ASC, who ASC NULLS LAST'), [
    { who: 'ada', team: 'eng', did: 1 },
    { who: 'grace', team: 'eng', did: 1 },
    { who: 'linus', team: 'ops', did: 2 },
    { who: null, team: 'empty', did: 3 },
  ]);
  // without ORDER BY the unmatched right rows come last, in right-table pk order
  assert.deepEqual(db.query(
    'SELECT d.name AS team, e.name AS who FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id'), [
    { team: 'eng', who: 'ada' },
    { team: 'eng', who: 'grace' },
    { team: 'ops', who: 'linus' },
    { team: 'empty', who: null },
  ]);
  // RIGHT OUTER JOIN is the same thing, and a reversed ON means the same join
  assert.deepEqual(db.query('SELECT d.name AS team, e.name AS who FROM emp e RIGHT OUTER JOIN dept d ON d.id = e.dept_id'),
    db.query('SELECT d.name AS team, e.name AS who FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id'));
  // a right row whose key is NULL is unmatched too (equality with NULL is unknown)
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM dept d RIGHT JOIN emp e ON d.id = e.dept_id ' +
    'ORDER BY team ASC NULLS LAST, who ASC'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' },
    { who: 'ghost', team: null },
    { who: 'mira', team: null },
  ]);
  // SELECT * keys stay qualified, left columns first
  const star = db.query('SELECT * FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id');
  assert.equal(star.length, 4);
  assert.deepEqual(Object.keys(star[0]), ['e.id', 'e.name', 'e.dept_id', 'e.salary', 'd.id', 'd.name']);
  assert.deepEqual(star[3], {
    'e.id': null, 'e.name': null, 'e.dept_id': null, 'e.salary': null, 'd.id': 3, 'd.name': 'empty',
  });
  db.close();
});

test('slice 20: FULL JOIN emits both unmatched sides with NULL fill', () => {
  const db = Database.open(fresh('full'));
  seed(db);
  // matched rows, then unmatched left rows (mira, ghost), then unmatched right
  // rows (empty) — all with the missing side NULL-filled.
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team, e.salary AS sal, d.id AS did ' +
    'FROM emp e FULL JOIN dept d ON e.dept_id = d.id ORDER BY did ASC NULLS LAST, who ASC NULLS LAST'), [
    { who: 'ada', team: 'eng', sal: 100, did: 1 },
    { who: 'grace', team: 'eng', sal: 120, did: 1 },
    { who: 'linus', team: 'ops', sal: 90, did: 2 },
    { who: null, team: 'empty', sal: null, did: 3 },
    { who: 'ghost', team: null, sal: 70, did: null },
    { who: 'mira', team: null, sal: 50, did: null },
  ]);
  // without ORDER BY: matches, then unmatched left in left pk order, then
  // unmatched right in right pk order
  assert.deepEqual(db.query('SELECT e.name AS who, d.name AS team FROM emp e FULL OUTER JOIN dept d ON e.dept_id = d.id'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' },
    { who: 'mira', team: null },
    { who: 'ghost', team: null },
    { who: null, team: 'empty' },
  ]);
  // a self-FULL-join: every employee with a manager, plus the manager who has
  // no manager (ada) and the employees nobody manages (zed) — both NULL-filled.
  db.exec('CREATE TABLE staff (id INT PRIMARY KEY, name TEXT, mgr INT)');
  for (const [id, name, mgr] of [[1, 'ada', null], [2, 'grace', 1], [3, 'linus', 1], [4, 'zed', null]]) {
    db.exec(`INSERT INTO staff VALUES (${id}, '${name}', ${mgr === null ? 'null' : mgr})`);
  }
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.name AS manager FROM staff a FULL JOIN staff b ON a.mgr = b.id ' +
    'ORDER BY who ASC NULLS LAST, manager ASC NULLS LAST'), [
    { who: 'ada', manager: null },
    { who: 'grace', manager: 'ada' },
    { who: 'linus', manager: 'ada' },
    { who: 'zed', manager: null },
    { who: null, manager: 'grace' },
    { who: null, manager: 'linus' },
    { who: null, manager: 'zed' },
  ]);
  db.close();
});

test('slice 20: RIGHT/FULL compose with LEFT, aliases and GROUP BY/HAVING', () => {
  const db = Database.open(fresh('grouped'));
  seed(db);
  // RIGHT JOIN grouped: every dept is a group, including the empty one
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people, SUM(e.salary) AS total ' +
    'FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id GROUP BY d.name ORDER BY team ASC'), [
    { team: 'empty', n: 1, people: 0, total: null },
    { team: 'eng', n: 2, people: 2, total: 220 },
    { team: 'ops', n: 1, people: 1, total: 90 },
  ]);
  // FULL JOIN grouped: the unmatched left rows form their own group with NULL dept
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, SUM(e.salary) AS total FROM emp e FULL JOIN dept d ON e.dept_id = d.id ' +
    'GROUP BY d.name ORDER BY team ASC NULLS LAST'), [
    { team: 'empty', n: 1, total: null },
    { team: 'eng', n: 2, total: 220 },
    { team: 'ops', n: 1, total: 90 },
    { team: null, n: 2, total: 120 },
  ]);
  // HAVING over a FULL JOIN: only the unmatched group has COUNT(e.id) = 0
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people FROM emp e FULL JOIN dept d ON e.dept_id = d.id ' +
    'GROUP BY d.name HAVING COUNT(e.id) = 0 ORDER BY team ASC NULLS LAST'), [
    { team: 'empty', n: 1, people: 0 },
  ]);
  // AVG stays a float on a RIGHT JOIN group, and an empty join keeps the shape
  assert.deepEqual(db.query(
    'SELECT d.name AS team, AVG(e.salary) AS avg FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id ' +
    'WHERE d.name = \'eng\' GROUP BY d.name ORDER BY team ASC'), [
    { team: 'eng', avg: 110 },
  ]);
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, COUNT(e.id) AS c, SUM(e.salary) AS total, AVG(e.salary) AS avg ' +
    'FROM emp e FULL JOIN dept d ON e.dept_id = d.id WHERE e.id = 999'), [
    { n: 0, c: 0, total: null, avg: null },
  ]);
  // LEFT JOIN + WHERE keeps its NULL-fill semantics; RIGHT JOIN + WHERE on the
  // left side drops NULL-filled rows because the predicate is on the left
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE d.name = \'eng\' ORDER BY who ASC'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
  ]);
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id WHERE e.salary >= 100 ' +
    'ORDER BY who ASC'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
  ]);
  // GROUP BY an aggregate and an expression still works on the new joins
  assert.deepEqual(db.query(
    'SELECT LOWER(d.name) AS team, COUNT(*) AS n FROM emp e FULL JOIN dept d ON e.dept_id = d.id ' +
    'GROUP BY LOWER(d.name) ORDER BY team ASC NULLS LAST'), [
    { team: 'empty', n: 1 },
    { team: 'eng', n: 2 },
    { team: 'ops', n: 1 },
    { team: null, n: 2 },
  ]);
  db.close();
});

test('slice 20: RIGHT/FULL compose with DISTINCT ON, NULLS placement and explain', () => {
  const db = Database.open(fresh('distinct'));
  seed(db);
  // DISTINCT ON over a RIGHT JOIN: one row per dept, the highest paid person
  // in it, and the empty dept has no person (NULL) — its row is kept once.
  assert.deepEqual(db.query(
    'SELECT DISTINCT ON (d.name) d.name AS team, e.name AS who, e.salary AS sal ' +
    'FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id ORDER BY d.name ASC, e.salary DESC NULLS LAST'), [
    { team: 'empty', who: null, sal: null },
    { team: 'eng', who: 'grace', sal: 120 },
    { team: 'ops', who: 'linus', sal: 90 },
  ]);
  // DISTINCT over a FULL JOIN: the two unmatched-left rows both have a NULL
  // dept, so they collapse to one NULL group; the unmatched right row is kept.
  assert.deepEqual(db.query(
    'SELECT DISTINCT d.name AS team FROM emp e FULL JOIN dept d ON e.dept_id = d.id ORDER BY team ASC NULLS LAST'), [
    { team: 'empty' }, { team: 'eng' }, { team: 'ops' }, { team: null },
  ]);
  // NULLS placement is per key on the new joins too
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e FULL JOIN dept d ON e.dept_id = d.id ' +
    'ORDER BY team DESC NULLS FIRST, who ASC NULLS LAST').map((r) => `${r.team}/${r.who}`), [
    'null/ghost', 'null/mira', 'ops/linus', 'eng/ada', 'eng/grace', 'empty/null',
  ]);
  // explain names the join kind; a single equality is a hash join
  const r = db.explain('SELECT d.name AS team, COUNT(*) AS n FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id GROUP BY d.name');
  assert.equal(r.join, 'hash');
  assert.equal(r.joinKind, 'right');
  assert.equal(r.group, 'hash');
  const f = db.explain('SELECT e.name AS who, d.name AS team FROM emp e FULL JOIN dept d ON e.dept_id = d.id ORDER BY team ASC');
  assert.equal(f.joinKind, 'full');
  assert.equal(f.order, 'sort');
  // LIMIT applies after the sort
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e FULL JOIN dept d ON e.dept_id = d.id ' +
    'ORDER BY team DESC NULLS FIRST, who ASC NULLS LAST LIMIT 2'), [
    { who: 'ghost', team: null }, { who: 'mira', team: null },
  ]);
  db.close();
});

test('slice 20: CROSS, 3-way, USING and the rest of the out-set stay named', () => {
  const db = Database.open(fresh('named'));
  seed(db);
  // RIGHT/FULL are features now, CROSS became one in slice 21 and a third
  // table in slice 23; a mixed CROSS+ON chain and a fourth table stay named
  assert.throws(() => db.query('SELECT * FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id CROSS JOIN dept d2'),
    /CROSS JOIN and ON JOIN cannot be mixed in a chain/);
  // a fourth table and USING stay out
  assert.throws(() => db.query('SELECT * FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id JOIN emp x ON x.dept_id = d.id JOIN dept d3 ON d3.id = d.id'),
    /only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e RIGHT JOIN dept d USING (id)'), /USING is not supported/);
  // non-equality and multi-predicate ON stay out
  assert.throws(() => db.query('SELECT * FROM emp e RIGHT JOIN dept d ON e.dept_id > d.id'),
    /only equality joins are supported: ON <left column> = <right column>/);
  assert.throws(() => db.query('SELECT * FROM emp e FULL JOIN dept d ON e.dept_id = d.id AND e.id = d.id'),
    /only one equality ON predicate is supported: ON <left column> = <right column>/);
  // a FULL JOIN with an ON that does not connect the two sides
  assert.throws(() => db.query('SELECT * FROM emp e FULL JOIN dept d ON e.dept_id = e.id'),
    /join must connect e and d/);
  // duplicate alias and self-join without aliases stay named
  assert.throws(() => db.query('SELECT * FROM emp e FULL JOIN emp e ON e.dept_id = e.id'),
    /duplicate table alias: e/);
  assert.throws(() => db.query('SELECT * FROM emp FULL JOIN emp ON emp.dept_id = emp.id'),
    /self-join needs distinct aliases: emp/);
  // the rest of the out-set: ORDER BY expression/ordinal, NULLS MIDDLE,
  // COUNT(DISTINCT ...), window OVER (), SELECT * with GROUP BY, HAVING parens/NOT
  assert.throws(() => db.query('SELECT name FROM emp ORDER BY name NULLS MIDDLE'),
    /ORDER BY NULLS FIRST\/LAST is not supported/);
  assert.throws(() => db.query('SELECT name FROM emp ORDER BY 1'), /ORDER BY ordinal is not supported: 1/);
  assert.throws(() => db.query('SELECT name FROM emp ORDER BY salary + 1'),
    /unsupported ORDER BY: salary \+ 1/);
  assert.throws(() => db.query('SELECT COUNT(DISTINCT dept_id) AS n FROM emp'), /COUNT\(DISTINCT \.\.\.\) is not supported/);
  assert.throws(() => db.query('SELECT name, COUNT(*) OVER () AS n FROM emp'), /window functions are not supported/);
  assert.throws(() => db.query('SELECT * FROM emp GROUP BY dept_id'), /SELECT \* with GROUP BY is not supported/);
  assert.throws(() => db.query('SELECT dept_id, COUNT(*) AS n FROM emp GROUP BY dept_id HAVING (COUNT(*) > 1 AND MAX(salary) > 100) OR dept_id = 1'),
    /HAVING needs an aggregate comparison/);
  assert.throws(() => db.query('SELECT dept_id, COUNT(*) AS n FROM emp GROUP BY dept_id HAVING NOT (COUNT(*) > 1 OR dept_id = 1)'),
    /HAVING needs an aggregate comparison/);
  // prior named rejections that must not have moved
  assert.throws(() => db.query('SELECT z.name FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id'),
    /unknown table qualifier: z/);
  assert.throws(() => db.query('SELECT e.name FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id WHERE name = \'ada\''),
    /ambiguous column: name/);
  assert.throws(() => db.query('SELECT LOWER(salary) AS l FROM emp e GROUP BY LOWER(salary)'),
    /LOWER requires TEXT values: salary/);
  // LEFT NULL-fill still holds, and DISTINCT ON still needs a leading ORDER BY
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY who ASC'), [
    { who: 'ada', team: 'eng' }, { who: 'ghost', team: null }, { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' }, { who: 'mira', team: null },
  ]);
  assert.throws(() => db.query('SELECT DISTINCT ON (d.name) d.name FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id'),
    /DISTINCT ON needs ORDER BY/);
  db.close();
});
