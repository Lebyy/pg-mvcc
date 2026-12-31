import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc26-')), name + '.db');

// l has 5 rows, r has 3 rows, duplicate keys on both sides and a NULL key in
// l — the same shape as slice 25, so the build side and the row order are
// both pinned.
function seed(db) {
  db.exec('CREATE TABLE l (id INT PRIMARY KEY, k INT, v TEXT)');
  db.exec('CREATE TABLE r (id INT PRIMARY KEY, k INT, w TEXT)');
  db.exec("INSERT INTO l VALUES (1, 1, 'l1')");
  db.exec("INSERT INTO l VALUES (2, 2, 'l2')");
  db.exec("INSERT INTO l VALUES (3, 1, 'l3')");
  db.exec("INSERT INTO l VALUES (4, null, 'l4')");
  db.exec("INSERT INTO l VALUES (5, 3, 'l5')");
  db.exec("INSERT INTO r VALUES (1, 1, 'r1')");
  db.exec("INSERT INTO r VALUES (2, 1, 'r2')");
  db.exec("INSERT INTO r VALUES (3, 2, 'r3')");
}

const pair = (rows) => rows.map((x) => `${x.lid}/${x.rid}`);

test('slice 26: the hash table is always built on the right side again (slice 24 plan), while buildSide reports what a cost-based planner would pick', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  // 5 left, 3 right: slice 25 built on the left; the default is the right
  // side again (slice 24), and explain() still says what the row-count
  // heuristic WOULD choose
  let x = db.explain('SELECT l.id AS lid, r.id AS rid FROM l JOIN r ON l.k = r.k');
  assert.equal(x.join, 'hash');
  assert.equal(x.buildSide, 'right');
  assert.equal(x.builtSide, 'right');
  assert.deepEqual(x.joinRows, [5, 3]);
  // 3 left, 5 right: the default stays right (the right side hashes), and
  // buildSide reports that the left would be the cheaper build
  x = db.explain('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k');
  assert.equal(x.join, 'hash');
  // the heuristic WOULD pick the left, but the executor still hashes the right
  assert.equal(x.buildSide, 'left');
  assert.equal(x.builtSide, 'right');
  assert.deepEqual(x.joinRows, [3, 5]);
  // no join / CROSS: no build side at all
  assert.equal(db.explain('SELECT * FROM l').buildSide, null);
  assert.equal(db.explain('SELECT * FROM l').builtSide, null);
  assert.equal(db.explain('SELECT * FROM r CROSS JOIN l').buildSide, null);
  assert.equal(db.explain('SELECT * FROM r CROSS JOIN l').builtSide, null);
});

test('slice 26: row identity and order are exactly the slice 24 hash-join output, in both directions', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  // r JOIN l: left-major over r (r1, r2, r3), each with l in scan order
  const q = 'SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k';
  assert.equal(db.explain(q).buildSide, 'left');
  assert.deepEqual(pair(db.query(q)), ['1/1', '3/1', '1/2', '3/2', '2/3']);
  // l JOIN r: left-major over l (l1, l2, l3, l4, l5)
  const q2 = 'SELECT l.id AS lid, r.id AS rid FROM l JOIN r ON l.k = r.k';
  assert.equal(db.explain(q2).buildSide, 'right');
  assert.deepEqual(pair(db.query(q2)), ['1/1', '1/2', '2/3', '3/1', '3/2']);
  // a NULL key never matches, whichever side the heuristic would pick
  assert.deepEqual(db.query('SELECT l.id AS lid, r.id AS rid FROM r JOIN l ON r.k = l.k WHERE l.id = 4'), []);
});

test('slice 26: LEFT/RIGHT/FULL NULL-fill per stage is unchanged when the heuristic would pick the left', () => {
  const db = Database.open(fresh('outer'));
  seed(db);
  db.exec("INSERT INTO r VALUES (4, 9, 'r4')");
  const left = 'SELECT r.id AS rid, l.id AS lid FROM r LEFT JOIN l ON r.k = l.k';
  assert.equal(db.explain(left).buildSide, 'left');
  assert.deepEqual(pair(db.query(left)), ['1/1', '3/1', '1/2', '3/2', '2/3', 'null/4']);
  const right = 'SELECT r.id AS rid, l.id AS lid FROM r RIGHT JOIN l ON r.k = l.k';
  assert.equal(db.explain(right).buildSide, 'left');
  assert.deepEqual(pair(db.query(right)), ['1/1', '3/1', '1/2', '3/2', '2/3', '4/null', '5/null']);
  const full = 'SELECT r.id AS rid, l.id AS lid FROM r FULL JOIN l ON r.k = l.k';
  assert.equal(db.explain(full).buildSide, 'left');
  assert.deepEqual(pair(db.query(full)), ['1/1', '3/1', '1/2', '3/2', '2/3', 'null/4', '4/null', '5/null']);
  const mirror = 'SELECT l.id AS lid, r.id AS rid FROM l LEFT JOIN r ON l.k = r.k';
  assert.equal(db.explain(mirror).buildSide, 'right');
  assert.deepEqual(pair(db.query(mirror)), ['1/1', '1/2', '2/3', '3/1', '3/2', '4/null', '5/null']);
});

test('slice 26: the heuristic stays observable next to GROUP BY/HAVING, DISTINCT, ORDER BY NULLS and snapshots', () => {
  const db = Database.open(fresh('compose'));
  seed(db);
  const g = 'SELECT r.k AS k, COUNT(*) AS n, SUM(l.id) AS total FROM r JOIN l ON r.k = l.k GROUP BY r.k ORDER BY r.k';
  assert.equal(db.explain(g).buildSide, 'left');
  assert.deepEqual(db.query(g), [{ k: 1, n: 4, total: 8 }, { k: 2, n: 1, total: 2 }]);
  const h = 'SELECT r.k AS k, COUNT(*) AS n FROM r JOIN l ON r.k = l.k GROUP BY r.k HAVING NOT (COUNT(*) > 3) ORDER BY r.k';
  assert.deepEqual(db.query(h), [{ k: 2, n: 1 }]);
  assert.deepEqual(
    db.query('SELECT DISTINCT r.k AS k FROM r JOIN l ON r.k = l.k ORDER BY k DESC'),
    [{ k: 2 }, { k: 1 }]);
  assert.throws(() => db.query('SELECT id FROM r JOIN l ON r.k = l.k'), /ambiguous column: id/);
  // snapshot visibility: an uncommitted insert is unseen by an open snapshot
  const before = db.snapshot();
  const t = db.transaction();
  t.exec("INSERT INTO r VALUES (5, 2, 'wip')");
  assert.equal(db.query('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k').length, 5);
  t.commit();
  assert.equal(before.query('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k').length, 5);
  assert.equal(db.query('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k').length, 6);
  before.close();
});

test('slice 26: a three-table chain keeps the slice 24 plan and reports the heuristic build side for the first step only', () => {
  const db = Database.open(fresh('chain'));
  seed(db);
  db.exec('CREATE TABLE m (id INT PRIMARY KEY, l_id INT, tag TEXT)');
  db.exec("INSERT INTO m VALUES (1, 1, 'm1')");
  db.exec("INSERT INTO m VALUES (2, 3, 'm2')");
  db.exec("INSERT INTO m VALUES (3, 9, 'm3')");
  const q = 'SELECT r.id AS rid, l.id AS lid, m.id AS mid FROM r JOIN l ON r.k = l.k JOIN m ON m.l_id = l.id';
  const x = db.explain(q);
  assert.equal(x.join, 'hash');
  assert.deepEqual(x.joinSteps, ['hash', 'nested-loop']);
  assert.equal(x.buildSide, 'left');
  assert.equal(x.builtSide, 'right');
  assert.deepEqual(x.joinRows, [3, 5]);
  assert.deepEqual(
    db.query(q).map((row) => `${row.rid}/${row.lid}/${row.mid}`),
    ['1/1/1', '1/3/2', '2/1/1', '2/3/2']);
});

test('slice 26: every earlier named rejection and invariant still holds', () => {
  const db = Database.open(fresh('reject'));
  seed(db);
  assert.throws(() => db.query('SELECT * FROM l JOIN r ON l.id < r.id'), /only equality joins are supported/);
  assert.throws(() => db.query('SELECT * FROM l JOIN r ON l.k = r.k AND l.id = r.id'), /only one equality ON predicate is supported/);
  assert.throws(() => db.query('SELECT * FROM l JOIN r USING (k)'), /USING is not supported/);
  assert.throws(() => db.query('SELECT * FROM l CROSS JOIN r ON l.k = r.k'), /CROSS JOIN does not take ON/);
  assert.throws(() => db.query('SELECT * FROM l JOIN r ON l.id = l.k'), /join must connect l and r/);
  assert.throws(
    () => db.query('SELECT * FROM l JOIN r ON l.k = r.k JOIN m ON m.l_id = l.id JOIN z ON z.id = m.id'),
    /no such table: m|only a three-table JOIN is supported/);
  assert.throws(() => db.query('SELECT z.id FROM r JOIN l ON r.k = l.k'), /unknown table qualifier: z/);
  assert.throws(() => db.query('SELECT r.nope FROM r JOIN l ON r.k = l.k'), /no such column: r.nope/);
  // the named rejections from the rest of the engine are unchanged too
  assert.throws(() => db.query('SELECT COUNT(DISTINCT k) FROM l'), /COUNT\(DISTINCT \.\.\.\) is not supported/);
  assert.throws(() => db.query('SELECT ROW_NUMBER() OVER () FROM l'), /window functions are not supported/);
  assert.throws(() => db.query('SELECT k FROM l ORDER BY 1'), /ORDER BY ordinal is not supported/);
  assert.throws(
    () => db.query('SELECT * FROM l CROSS JOIN r JOIN l ON l.k = r.k'),
    /CROSS JOIN and ON JOIN cannot be mixed in a chain/);
  assert.deepEqual(
    db.query("SELECT r.id AS rid, l.id AS lid FROM r LEFT JOIN l ON r.k = l.k WHERE l.v = 'l2'").map((x) => `${x.rid}/${x.lid}`),
    ['3/2']);
});
