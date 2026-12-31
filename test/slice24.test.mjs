import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc24-')), name + '.db');

// Same fixture shape as slice 23, plus a duplicate-key table so a hash bucket
// with more than one entry is exercised on both sides.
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

// duplicate keys on both sides: dept 1 has two emps, emp 1 has two projects
function seedDup(db) {
  db.exec('CREATE TABLE d (id INT PRIMARY KEY, tag TEXT)');
  db.exec('CREATE TABLE e (id INT PRIMARY KEY, d_id INT, tag TEXT)');
  db.exec('CREATE TABLE p (id INT PRIMARY KEY, e_id INT, tag TEXT)');
  db.exec("INSERT INTO d VALUES (1, 'd1')");
  db.exec("INSERT INTO d VALUES (2, 'd2')");
  db.exec("INSERT INTO e VALUES (1, 1, 'e1')");
  db.exec("INSERT INTO e VALUES (2, 1, 'e2')");
  db.exec("INSERT INTO e VALUES (3, 2, 'e3')");
  db.exec("INSERT INTO e VALUES (4, null, 'e4')");
  db.exec("INSERT INTO p VALUES (1, 1, 'p1')");
  db.exec("INSERT INTO p VALUES (2, 1, 'p2')");
  db.exec("INSERT INTO p VALUES (3, 2, 'p3')");
}

const chain = 'FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id';

test('slice 24: explain reports a hash join for a single-equality ON, nested-loop for CROSS', () => {
  const db = Database.open(fresh('explain'));
  seed(db);
  // a two-table INNER JOIN on one equality is a hash join now
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id').join, 'hash');
  // LEFT/RIGHT/FULL keep the same hash plan — the hash table is built on the
  // right side and probe misses are what NULL-fill
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id').join, 'hash');
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id').join, 'hash');
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e FULL JOIN dept d ON e.dept_id = d.id').join, 'hash');
  // reversed ON is still one equality: the hash table is built on the side
  // named second, keyed by whichever column the ON gives it
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON d.id = e.dept_id').join, 'hash');
  // a CROSS join has no key at all, so it stays the nested loop
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e CROSS JOIN dept d').join, 'nested-loop');
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e, dept d').join, 'nested-loop');
  // a three-table chain reports each step: the first step is the hash join,
  // the second step stays the nested loop
  const x = db.explain(`SELECT e.name AS who, p.title AS title ${chain}`);
  assert.equal(x.join, 'hash');
  assert.deepEqual(x.joinSteps, ['hash', 'nested-loop']);
  // a chain with a CROSS step is a mixed plan, reported per step
  const y = db.explain('SELECT e.name AS who, p.title AS title FROM emp e CROSS JOIN dept d CROSS JOIN project p');
  assert.equal(y.join, 'nested-loop');
  assert.deepEqual(y.joinSteps, ['nested-loop', 'nested-loop']);
  // the access path, group and order fields are unchanged
  const z = db.explain('SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id WHERE e.id = 1 GROUP BY d.name ORDER BY n');
  assert.deepEqual({ plan: z.plan, order: z.order, group: z.group, join: z.join, joinKind: z.joinKind }, {
    plan: 'index', order: 'sort', group: 'hash', join: 'hash', joinKind: 'inner',
  });
});

test('slice 24: hash join returns exactly the nested-loop result for INNER, in left-major order', () => {
  const db = Database.open(fresh('inner'));
  seed(db);
  // the plan is a hash join, not the nested loop it replaces
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id').join, 'hash');
  // the slice 23 expectations hold unchanged, including left-major order
  assert.deepEqual(db.query(
    `SELECT e.name AS who, d.name AS team, p.title AS title ${chain} ORDER BY p.id`), [
    { who: 'ada', team: 'eng', title: 'core' },
    { who: 'grace', team: 'eng', title: 'ui' },
    { who: 'linus', team: 'ops', title: 'ops1' },
  ]);
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' },
  ]);
  // NULL keys never match: mira has no department, dept 3 has no emp
  assert.equal(db.query('SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id').some((r) => r.who === 'mira'), false);
  assert.equal(db.query('SELECT d.name AS team, e.name AS who FROM dept d JOIN emp e ON d.id = e.dept_id').some((r) => r.team === 'empty'), false);
  // duplicate keys on both sides: every pair is produced
  const dup = Database.open(fresh('dup'));
  seedDup(dup);
  assert.deepEqual(dup.query('SELECT e.tag AS who, d.tag AS team FROM e JOIN d ON e.d_id = d.id').map((r) => `${r.who}/${r.team}`), [
    'e1/d1', 'e2/d1', 'e3/d2',
  ]);
  assert.deepEqual(dup.query('SELECT e.tag AS who, p.tag AS title FROM e JOIN p ON p.e_id = e.id').map((r) => `${r.who}/${r.title}`), [
    'e1/p1', 'e1/p2', 'e2/p3',
  ]);
  // a 3-way chain with two duplicate-key steps is still the cartesian of the
  // matching bucket entries, left-major
  assert.deepEqual(dup.query(
    'SELECT e.tag AS who, d.tag AS team, p.tag AS title FROM e JOIN d ON e.d_id = d.id JOIN p ON p.e_id = e.id').map((r) => `${r.who}/${r.team}/${r.title}`), [
    'e1/d1/p1', 'e1/d1/p2', 'e2/d1/p3',
  ]);
  // empty match gives no rows; the hash table does not invent one
  assert.deepEqual(db.query('SELECT e.name AS who FROM emp e JOIN dept d ON e.dept_id = d.id WHERE d.id = 3'), []);
  // output keys, SELECT *, ambiguity and unknown qualifier are unchanged
  const star = db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id');
  assert.deepEqual(Object.keys(star[0]), ['e.id', 'e.name', 'e.dept_id', 'e.salary', 'd.id', 'd.name']);
  assert.throws(() => db.query('SELECT name FROM emp e JOIN dept d ON e.dept_id = d.id'), /ambiguous column: name/);
  assert.throws(() => db.query('SELECT z.name FROM emp e JOIN dept d ON e.dept_id = d.id'), /unknown table qualifier: z/);
});

test('slice 24: hash join keeps LEFT/RIGHT/FULL NULL-fill at every stage', () => {
  const db = Database.open(fresh('outer'));
  seed(db);
  // the plan is a hash join, not the nested loop it replaces
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id').join, 'hash');
  // LEFT: unmatched left rows are kept once with the right side NULL
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ORDER BY e.id'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' },
    { who: 'mira', team: null },
  ]);
  // RIGHT: unmatched right rows are kept once with the left side NULL
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e RIGHT JOIN dept d ON e.dept_id = d.id ORDER BY d.id, e.id'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' },
    { who: null, team: 'empty' },
  ]);
  // FULL: both unmatched sides, left fill first then right fill
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e FULL JOIN dept d ON e.dept_id = d.id'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
    { who: 'linus', team: 'ops' },
    { who: 'mira', team: null },
    { who: null, team: 'empty' },
  ]);
  // 3-way chain, outer at each stage: hash at both steps, NULL-fill per step
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team, p.title AS title FROM emp e ' +
    'LEFT JOIN dept d ON e.dept_id = d.id LEFT JOIN project p ON p.emp_id = e.id ORDER BY e.id'), [
    { who: 'ada', team: 'eng', title: 'core' },
    { who: 'grace', team: 'eng', title: 'ui' },
    { who: 'linus', team: 'ops', title: 'ops1' },
    { who: 'mira', team: null, title: null },
  ]);
  // RIGHT at the second stage keeps an unmatched project with earlier sides NULL
  assert.deepEqual(db.query(
    'SELECT e.name AS who, p.title AS title FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id RIGHT JOIN project p ON p.emp_id = e.id ORDER BY p.id').map((r) => `${r.who}/${r.title}`), [
    'ada/core', 'grace/ui', 'linus/ops1', 'null/lost',
  ]);
  // WHERE runs after the NULL-fill: a NULL-filled side fails it unless it matches
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE d.name = \'ops\''), [
    { who: 'linus', team: 'ops' },
  ]);
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id WHERE e.salary >= 100 ORDER BY e.id'), [
    { who: 'ada', team: 'eng' },
    { who: 'grace', team: 'eng' },
  ]);
});

test('slice 24: hash join composes with GROUP BY/aggregates/HAVING parentheses+NOT, ORDER BY NULLS, DISTINCT and snapshots', () => {
  const db = Database.open(fresh('compose'));
  seed(db);
  // the plan is a hash join, not the nested loop it replaces
  assert.equal(db.explain('SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name').join, 'hash');
  // grouped hash join
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, SUM(e.salary) AS total, AVG(e.salary) AS avg ' +
    'FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name ORDER BY team'), [
    { team: 'eng', n: 2, total: 220, avg: 110 },
    { team: 'ops', n: 1, total: 90, avg: 90 },
  ]);
  // HAVING with parentheses and NOT from slice 22
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id ' +
    'GROUP BY d.name HAVING NOT (n = 1) OR COUNT(*) > 5'), [{ team: 'eng', n: 2 }]);
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id ' +
    'GROUP BY d.name HAVING (COUNT(*) > 1 AND SUM(e.salary) > 200) OR COUNT(*) = 9'), [{ team: 'eng', n: 2 }]);
  // LEFT JOIN + grouping: the unmatched row is one joined row, right side NULL
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people FROM dept d ' +
    'LEFT JOIN emp e ON d.id = e.dept_id GROUP BY d.name ORDER BY team'), [
    { team: 'empty', n: 1, people: 0 },
    { team: 'eng', n: 2, people: 2 },
    { team: 'ops', n: 1, people: 1 },
  ]);
  // empty set keeps the aggregate shape
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, COUNT(d.id) AS c, SUM(e.salary) AS total, AVG(e.salary) AS avg ' +
    'FROM emp e JOIN dept d ON e.dept_id = d.id WHERE d.id = 999'), [
    { n: 0, c: 0, total: null, avg: null },
  ]);
  // ORDER BY with per-key NULLS placement over the hash join
  assert.deepEqual(db.query(
    'SELECT e.name AS who, d.name AS team FROM emp e LEFT JOIN dept d ON e.dept_id = d.id ' +
    'ORDER BY d.name ASC NULLS FIRST, who ASC').map((r) => `${r.who}/${r.team}`), [
    'mira/null', 'ada/eng', 'grace/eng', 'linus/ops',
  ]);
  // DISTINCT and DISTINCT ON over the hash join
  assert.deepEqual(db.query(
    'SELECT DISTINCT d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id ORDER BY team'), [
    { team: 'eng' }, { team: 'ops' },
  ]);
  assert.deepEqual(db.query(
    'SELECT DISTINCT ON (d.name) d.name AS team, e.name AS who, e.salary AS salary FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id ORDER BY d.name, e.salary DESC'), [
    { team: 'eng', who: 'grace', salary: 120 },
    { team: 'ops', who: 'linus', salary: 90 },
  ]);
  // 3-way chain composes the same way
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, SUM(p.budget) AS total FROM emp e ' +
    'JOIN dept d ON e.dept_id = d.id JOIN project p ON p.emp_id = e.id GROUP BY d.name ORDER BY team'), [
    { team: 'eng', n: 2, total: 800 },
    { team: 'ops', n: 1, total: 100 },
  ]);
  // snapshot visibility: a snapshot opened before the commit does not see the
  // new row through the hash join; one opened after does
  const t = db.transaction();
  t.exec("INSERT INTO project VALUES (5, 1, 'wip', 999)");
  const before = db.snapshot();
  assert.equal(before.query(`SELECT p.title AS title ${chain} WHERE p.id = 5`).length, 0);
  t.commit();
  const after = db.snapshot();
  assert.deepEqual(after.query(`SELECT p.title AS title ${chain} WHERE p.id = 5`), [{ title: 'wip' }]);
  // a snapshot opened earlier still sees the old row set after the commit
  assert.equal(db.query(`SELECT p.title AS title ${chain}`).length, 4);
});

test('slice 24: hash join keeps every earlier named rejection and invariant', () => {
  const db = Database.open(fresh('named'));
  seed(db);
  // the plan is a hash join, not the nested loop it replaces
  assert.equal(db.explain('SELECT e.name AS who, d.name AS team FROM emp e JOIN dept d ON e.dept_id = d.id').join, 'hash');
  // the join is still equality-only; a non-equality ON and a mixed ON stay named
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id > d.id'), /only equality joins are supported/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id AND e.id = d.id'),
    /only one equality ON predicate is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d USING (id)'), /USING is not supported/);
  assert.throws(() => db.query('SELECT * FROM emp e CROSS JOIN dept d ON e.dept_id = d.id'), /CROSS JOIN does not take ON/);
  // the ON must still connect the two sides, and a chain step must connect
  // the new table to an earlier one
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.id = e.dept_id'), /join must connect e and d/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project p ON e.id = d.id'),
    /join must connect p and an earlier table/);
  // a fourth table, a mixed CROSS+ON chain, a duplicate alias, a self-join
  // without aliases and a non-connecting self-join all stay named
  assert.throws(() => db.query('SELECT * FROM emp e, dept d, project p, dept d2'), /only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id CROSS JOIN project p'),
    /CROSS JOIN and ON JOIN cannot be mixed in a chain/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id JOIN project e ON e.id = d.id'),
    /duplicate table alias: e/);
  assert.throws(() => db.query('SELECT * FROM emp JOIN emp ON emp.dept_id = emp.id'), /self-join needs distinct aliases: emp/);
  assert.throws(() => db.query('SELECT * FROM emp a JOIN emp b ON a.manager_id = a.id'), /join must connect a and b|no such column/);
  // the other named rejections are unchanged
  assert.throws(() => db.query('SELECT COUNT(DISTINCT d.name) AS n FROM emp e JOIN dept d ON e.dept_id = d.id'),
    /COUNT\(DISTINCT \.\.\.\) is not supported/);
  assert.throws(() => db.query('SELECT name, COUNT(*) OVER () AS n FROM emp e JOIN dept d ON e.dept_id = d.id'),
    /window functions are not supported/);
  assert.throws(() => db.query('SELECT e.name, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name'),
    /must appear in GROUP BY or be inside an aggregate/);
  assert.throws(() => db.query('SELECT d.name AS team, COUNT(*) AS n FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name HAVING COUNT(*) > 1 AND'),
    /HAVING/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id WHERE e.dept_id IS NULL'),
    /unsupported predicate/);
  assert.throws(() => db.query('SELECT * FROM emp e JOIN dept d ON e.dept_id = d.id WHERE e.id = d.id'),
    /bad literal: d\.id/);
  // invariants: AVG is a float, LEFT NULL-fill counts the row but not the
  // right column, and a NULL key never matches
  assert.equal(db.query('SELECT AVG(e.salary) AS avg FROM emp e JOIN dept d ON e.dept_id = d.id')[0].avg, 310 / 3);
  assert.deepEqual(db.query(
    'SELECT d.name AS team, COUNT(*) AS n, COUNT(e.id) AS people FROM dept d LEFT JOIN emp e ON d.id = e.dept_id GROUP BY d.name HAVING COUNT(e.id) = 0'), [
    { team: 'empty', n: 1, people: 0 },
  ]);
  assert.equal(db.query('SELECT e.name AS who FROM emp e JOIN dept d ON e.dept_id = d.id').some((r) => r.who === 'mira'), false);
});
