import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc18-')), name + '.db');

// emp: ada/grace/linus in eng, mira/zed/solo in ops; managers: grace+linus->ada,
// mira->grace, zed->9 (dangling), solo->NULL; salaries are all distinct.
function seed(db) {
  db.exec('CREATE TABLE emp (id INT PRIMARY KEY, name TEXT, dept TEXT, mgr INT, salary INT)');
  for (const [id, name, dept, mgr, sal] of [
    [1, 'ada', 'eng', null, 200], [2, 'grace', 'eng', 1, 150], [3, 'linus', 'eng', 1, 90],
    [4, 'mira', 'ops', 2, 70], [5, 'zed', 'ops', 9, 60], [6, 'solo', 'ops', null, 50],
  ]) {
    db.exec(`INSERT INTO emp VALUES (${id}, '${name}', '${dept}', ${mgr === null ? 'null' : mgr}, ${sal})`);
  }
}

test('slice 18: NULLS LAST/FIRST on single-table ORDER BY', () => {
  const db = Database.open(fresh('nulls-single'));
  seed(db);
  const row = (name, dept, mgr, salary, id) => ({ id, name, dept, mgr, salary });
  // default ASC puts NULL last; NULLS LAST says so explicitly
  assert.deepEqual(db.query('SELECT name, mgr FROM emp ORDER BY mgr ASC NULLS LAST'), [
    row('grace', 'eng', 1, 150, 2), row('linus', 'eng', 1, 90, 3), row('mira', 'ops', 2, 70, 4),
    row('zed', 'ops', 9, 60, 5), row('ada', 'eng', null, 200, 1), row('solo', 'ops', null, 50, 6),
  ]);
  // NULLS FIRST overrides the default
  assert.deepEqual(db.query('SELECT name, mgr FROM emp ORDER BY mgr ASC NULLS FIRST'), [
    row('ada', 'eng', null, 200, 1), row('solo', 'ops', null, 50, 6),
    row('grace', 'eng', 1, 150, 2), row('linus', 'eng', 1, 90, 3), row('mira', 'ops', 2, 70, 4), row('zed', 'ops', 9, 60, 5),
  ]);
  // DESC puts NULL first by default; NULLS LAST moves them to the end
  assert.deepEqual(db.query('SELECT name, mgr FROM emp ORDER BY mgr DESC NULLS LAST'), [
    row('zed', 'ops', 9, 60, 5), row('mira', 'ops', 2, 70, 4),
    row('grace', 'eng', 1, 150, 2), row('linus', 'eng', 1, 90, 3),
    row('ada', 'eng', null, 200, 1), row('solo', 'ops', null, 50, 6),
  ]);
  assert.deepEqual(db.query('SELECT name, mgr FROM emp ORDER BY mgr DESC NULLS FIRST'), [
    row('ada', 'eng', null, 200, 1), row('solo', 'ops', null, 50, 6),
    row('zed', 'ops', 9, 60, 5), row('mira', 'ops', 2, 70, 4), row('grace', 'eng', 1, 150, 2), row('linus', 'eng', 1, 90, 3),
  ]);
  db.close();
});

test('slice 18: multi-column ORDER BY mixes NULLS placement per key', () => {
  const db = Database.open(fresh('multi-single'));
  seed(db);
  const row = (name, dept, mgr, salary, id) => ({ id, name, dept, mgr, salary });
  // dept ASC (eng first), then mgr DESC with NULLs last inside each dept
  assert.deepEqual(db.query('SELECT name, dept, mgr FROM emp ORDER BY dept ASC, mgr DESC NULLS LAST'), [
    row('grace', 'eng', 1, 150, 2), row('linus', 'eng', 1, 90, 3),
    row('ada', 'eng', null, 200, 1),
    row('zed', 'ops', 9, 60, 5), row('mira', 'ops', 2, 70, 4),
    row('solo', 'ops', null, 50, 6),
  ]);
  // second key NULLS FIRST, first key DESC
  assert.deepEqual(db.query('SELECT name, dept, mgr FROM emp ORDER BY dept DESC, mgr ASC NULLS FIRST'), [
    row('solo', 'ops', null, 50, 6), row('mira', 'ops', 2, 70, 4), row('zed', 'ops', 9, 60, 5),
    row('ada', 'eng', null, 200, 1), row('grace', 'eng', 1, 150, 2), row('linus', 'eng', 1, 90, 3),
  ]);
  // LIMIT after the sorted order, and the sort key does not need to be projected
  assert.deepEqual(db.query('SELECT name FROM emp ORDER BY dept ASC, mgr ASC NULLS FIRST LIMIT 4'), [
    row('ada', 'eng', null, 200, 1), row('grace', 'eng', 1, 150, 2),
    row('linus', 'eng', 1, 90, 3), row('solo', 'ops', null, 50, 6),
  ]);
  db.close();
});

test('slice 18: NULLS placement applies to joined and self-joined rows', () => {
  const db = Database.open(fresh('nulls-join'));
  seed(db);
  // INNER self-join: ada's manager is NULL, so no NULLs on the right side
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.salary AS s FROM emp a JOIN emp b ON a.mgr = b.id ORDER BY b.salary DESC NULLS LAST, who ASC'), [
    { who: 'grace', s: 200 }, { who: 'linus', s: 200 },
    { who: 'mira', s: 150 },
  ]);
  // LEFT self-join: unmatched rows carry NULL on the right side; NULLS LAST keeps them at the end
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.salary AS s FROM emp a LEFT JOIN emp b ON a.mgr = b.id ORDER BY s ASC NULLS LAST, who ASC'), [
    { who: 'mira', s: 150 },
    { who: 'grace', s: 200 }, { who: 'linus', s: 200 },
    { who: 'ada', s: null }, { who: 'solo', s: null }, { who: 'zed', s: null },
  ]);
  // NULLS FIRST puts the NULL-filled rows first, then the rest
  assert.deepEqual(db.query(
    'SELECT a.name AS who, b.salary AS s FROM emp a LEFT JOIN emp b ON a.mgr = b.id ORDER BY s ASC NULLS FIRST, who ASC'), [
    { who: 'ada', s: null }, { who: 'solo', s: null }, { who: 'zed', s: null },
    { who: 'mira', s: 150 }, { who: 'grace', s: 200 }, { who: 'linus', s: 200 },
  ]);
  // multi-column on a join: dept of the left side, then salary of the right side DESC NULLS LAST
  assert.deepEqual(db.query(
    'SELECT a.name AS who, a.dept AS d, b.salary AS s FROM emp a LEFT JOIN emp b ON a.mgr = b.id ' +
    'ORDER BY a.dept ASC, s DESC NULLS LAST, who ASC'), [
    { who: 'grace', d: 'eng', s: 200 }, { who: 'linus', d: 'eng', s: 200 },
    { who: 'ada', d: 'eng', s: null },
    { who: 'mira', d: 'ops', s: 150 }, { who: 'solo', d: 'ops', s: null }, { who: 'zed', d: 'ops', s: null },
  ]);
  // joined + GROUP BY still sorts with the same NULLS placement
  assert.deepEqual(db.query(
    'SELECT a.dept AS d, COUNT(b.id) AS managers FROM emp a LEFT JOIN emp b ON a.mgr = b.id ' +
    'GROUP BY a.dept ORDER BY d ASC'), [
    { d: 'eng', managers: 2 }, { d: 'ops', managers: 1 },
  ]);
  db.close();
});

test('slice 18: NULLS placement keeps aggregates and invariants intact', () => {
  const db = Database.open(fresh('nulls-agg'));
  seed(db);
  // AVG stays a float on the grouped joined path, even with NULLS ordering
  assert.deepEqual(db.query(
    'SELECT b.dept AS d, AVG(a.salary) AS avg FROM emp a JOIN emp b ON a.mgr = b.id ' +
    'GROUP BY b.dept ORDER BY avg DESC NULLS LAST'), [
    { d: 'eng', avg: 310 / 3 },
  ]);
  // empty-set aggregates with NULLS ordering
  assert.deepEqual(db.query(
    'SELECT COUNT(*) AS n, COUNT(b.id) AS c, SUM(a.salary) AS total, AVG(a.salary) AS avg ' +
    'FROM emp a LEFT JOIN emp b ON a.mgr = b.id WHERE a.id = 999 ORDER BY n ASC NULLS LAST'), [
    { n: 0, c: 0, total: null, avg: null },
  ]);
  // LEFT NULL-fill with NULLS ordering: COUNT(*) 1, COUNT(b.id) 0 for unmatched
  assert.deepEqual(db.query(
    'SELECT a.name AS who, COUNT(*) AS n, COUNT(b.id) AS c FROM emp a LEFT JOIN emp b ON a.mgr = b.id ' +
    'GROUP BY a.name ORDER BY c ASC NULLS FIRST, who ASC'), [
    { who: 'ada', n: 1, c: 0 }, { who: 'solo', n: 1, c: 0 }, { who: 'zed', n: 1, c: 0 },
    { who: 'grace', n: 1, c: 1 }, { who: 'linus', n: 1, c: 1 }, { who: 'mira', n: 1, c: 1 },
  ]);
  db.close();
});

test('slice 18: the older named rejections stay named', () => {
  const db = Database.open(fresh('nulls-named'));
  seed(db);
  // unknown qualifier, duplicate alias, ambiguous unqualified column
  assert.throws(() => db.query('SELECT z.name FROM emp a JOIN emp b ON a.id = b.id'), /unknown table qualifier: z/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp a ON a.id = a.mgr'), /duplicate table alias: a/);
  assert.throws(() => db.query('SELECT a.name FROM emp a JOIN emp b ON a.mgr = b.id WHERE id = 1'), /ambiguous column: id/);
  // LOWER/UPPER over non-text, HAVING branch that is not an aggregate comparison
  assert.throws(() => db.query('SELECT LOWER(salary) AS l, COUNT(*) AS n FROM emp GROUP BY LOWER(salary)'),
    /LOWER requires TEXT values: salary/);
  assert.throws(() => db.query('SELECT UPPER(id) AS u, COUNT(*) AS n FROM emp GROUP BY UPPER(id)'),
    /UPPER requires TEXT values: id/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept HAVING dept = \'eng\''),
    /HAVING needs an aggregate comparison/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept HAVING COUNT(*) > 1 OR dept = \'eng\''),
    /HAVING needs an aggregate comparison/);
  // parentheses and NOT became features in slice 22; what stays out is an
  // aggregate-to-aggregate comparison and a non-aggregate branch
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept HAVING (COUNT(*) > 1 AND MAX(salary) > 100) OR dept = \'eng\''),
    /HAVING needs an aggregate comparison/);
  assert.throws(() => db.query('SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept HAVING NOT (COUNT(*) > 1 OR dept = \'eng\')'),
    /HAVING needs an aggregate comparison/);
  // an unknown NULLS direction and a stray ORDER BY item stay named
  assert.throws(() => db.query('SELECT name FROM emp ORDER BY name NULLS MIDDLE'),
    /ORDER BY NULLS FIRST\/LAST is not supported|unsupported ORDER BY/);
  assert.throws(() => db.query('SELECT name FROM emp ORDER BY 1'), /ORDER BY ordinal is not supported: 1/);
  db.close();
});
