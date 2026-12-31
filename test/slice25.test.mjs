import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc25-')), name + '.db');

// l has 5 rows, r has 3 rows, so the two sides are different sizes and the
// build side can be chosen by a real count rather than a guess. Duplicate
// keys exist on both sides (l.k=1 twice, r.k=1 twice) and l has a NULL key.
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

test('slice 25: explain reports which side builds the hash table, from the real row counts', () => {
  const db = Database.open(fresh('explain'));
  seed(db);
  // 5 left rows, 3 right rows: the smaller side (right) builds
  let x = db.explain('SELECT l.id AS lid, r.id AS rid FROM l JOIN r ON l.k = r.k');
  assert.equal(x.join, 'hash');
  assert.equal(x.buildSide, 'right');
  assert.deepEqual(x.joinRows, [5, 3]);
  // reversed: 3 left rows, 5 right rows: the smaller side (left) builds
  x = db.explain('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k');
  assert.equal(x.join, 'hash');
  assert.equal(x.buildSide, 'left');
  assert.deepEqual(x.joinRows, [3, 5]);
  // a WHERE that only touches an INNER side narrows that side before the
  // count, so the build side flips with the filtered rows, not the table size
  x = db.explain('SELECT l.id AS lid, r.id AS rid FROM l JOIN r ON l.k = r.k WHERE l.id <= 2');
  assert.deepEqual(x.joinRows, [2, 3]);
  assert.equal(x.buildSide, 'left');
  // no join at all: no build side
  assert.equal(db.explain('SELECT * FROM l').buildSide, null);
  assert.deepEqual(db.explain('SELECT * FROM l').joinRows, null);
  // CROSS has no key, so it is the nested loop and has no build side
  assert.equal(db.explain('SELECT * FROM r CROSS JOIN l').buildSide, null);
  // a non-equality ON is still rejected by name at parse time, so it never
  // reaches a hash or nested-loop plan at all
  assert.throws(() => db.explain('SELECT * FROM l JOIN r ON l.id < r.id'), /only equality joins are supported/);
});

test('slice 25: building on the left side returns the same rows in left-major order', () => {
  const db = Database.open(fresh('order'));
  seed(db);
  // r is the left side here (3 rows) and l the right side (5 rows), so the
  // smaller left side builds the table and the right rows are probed
  const q = 'SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k';
  assert.equal(db.explain(q).buildSide, 'left');
  // left-major: r1 pairs with l1, l3; r2 pairs with l1, l3; r3 pairs with l2
  assert.deepEqual(pair(db.query(q)), ['1/1', '3/1', '1/2', '3/2', '2/3']);
  // the opposite orientation builds on the right and keeps the same left-major
  // order over l
  const q2 = 'SELECT l.id AS lid, r.id AS rid FROM l JOIN r ON l.k = r.k';
  assert.equal(db.explain(q2).buildSide, 'right');
  assert.deepEqual(pair(db.query(q2)), ['1/1', '1/2', '2/3', '3/1', '3/2']);
  // a NULL key never matches on either side, whichever side builds
  assert.deepEqual(db.query('SELECT l.id AS lid, r.id AS rid FROM r JOIN l ON r.k = l.k WHERE l.id = 4'), []);
});

test('slice 25: LEFT, RIGHT and FULL keep their NULL-fill when the left side builds', () => {
  const db = Database.open(fresh('outer'));
  seed(db);
  db.exec("INSERT INTO r VALUES (4, 9, 'r4')"); // unmatched right row
  // r (4 rows) LEFT JOIN l (5 rows): left side is smaller and builds
  const left = 'SELECT r.id AS rid, l.id AS lid FROM r LEFT JOIN l ON r.k = l.k';
  assert.equal(db.explain(left).buildSide, 'left');
  assert.deepEqual(pair(db.query(left)), [
    '1/1', '3/1', '1/2', '3/2', '2/3', 'null/4',
  ]);
  // RIGHT keeps the unmatched l rows (l4 NULL key, l5 key 3) with NULL r
  const right = 'SELECT r.id AS rid, l.id AS lid FROM r RIGHT JOIN l ON r.k = l.k';
  assert.equal(db.explain(right).buildSide, 'left');
  assert.deepEqual(pair(db.query(right)), [
    '1/1', '3/1', '1/2', '3/2', '2/3', '4/null', '5/null',
  ]);
  // FULL keeps both unmatched sides
  const full = 'SELECT r.id AS rid, l.id AS lid FROM r FULL JOIN l ON r.k = l.k';
  assert.equal(db.explain(full).buildSide, 'left');
  assert.deepEqual(pair(db.query(full)), [
    '1/1', '3/1', '1/2', '3/2', '2/3', 'null/4', '4/null', '5/null',
  ]);
  // the mirror orientation (right side builds) is unchanged
  const mirror = 'SELECT l.id AS lid, r.id AS rid FROM l LEFT JOIN r ON l.k = r.k';
  assert.equal(db.explain(mirror).buildSide, 'right');
  assert.deepEqual(pair(db.query(mirror)), [
    '1/1', '1/2', '2/3', '3/1', '3/2', '4/null', '5/null',
  ]);
});

test('slice 25: build-side choice composes with GROUP BY, HAVING, DISTINCT, ORDER BY and snapshots', () => {
  const db = Database.open(fresh('compose'));
  seed(db);
  // GROUP BY + aggregate over the chain where the left side builds
  const g = 'SELECT r.k AS k, COUNT(*) AS n, SUM(l.id) AS total FROM r JOIN l ON r.k = l.k GROUP BY r.k ORDER BY r.k';
  assert.equal(db.explain(g).buildSide, 'left');
  assert.deepEqual(db.query(g), [
    { k: 1, n: 4, total: 8 },
    { k: 2, n: 1, total: 2 },
  ]);
  // HAVING with parentheses and NOT still works on top
  const h = 'SELECT r.k AS k, COUNT(*) AS n FROM r JOIN l ON r.k = l.k GROUP BY r.k HAVING NOT (COUNT(*) > 3) ORDER BY r.k';
  assert.deepEqual(db.query(h), [{ k: 2, n: 1 }]);
  // DISTINCT / ORDER BY with NULLS still work
  assert.deepEqual(
    db.query('SELECT DISTINCT r.k AS k FROM r JOIN l ON r.k = l.k ORDER BY k DESC'),
    [{ k: 2 }, { k: 1 }]);
  // an alias-qualified ambiguous column is still an error
  assert.throws(() => db.query('SELECT id FROM r JOIN l ON r.k = l.k'), /ambiguous column: id/);
  // snapshot visibility: an uncommitted insert on the building side is unseen
  const before = db.snapshot();
  const t = db.transaction();
  t.exec("INSERT INTO r VALUES (5, 2, 'wip')");
  assert.equal(db.query('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k').length, 5);
  t.commit();
  assert.equal(before.query('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k').length, 5);
  assert.equal(db.query('SELECT r.id AS rid, l.id AS lid FROM r JOIN l ON r.k = l.k').length, 6);
  before.close();
});

test('slice 25: a three-table chain reports a build side for the first step only', () => {
  const db = Database.open(fresh('chain'));
  seed(db);
  db.exec('CREATE TABLE m (id INT PRIMARY KEY, l_id INT, tag TEXT)');
  db.exec("INSERT INTO m VALUES (1, 1, 'm1')");
  db.exec("INSERT INTO m VALUES (2, 3, 'm2')");
  db.exec("INSERT INTO m VALUES (3, 9, 'm3')");
  // r (3) -> l (5) -> m (3): the first step builds on the left (r is smaller),
  // the second step stays the nested loop
  const q = 'SELECT r.id AS rid, l.id AS lid, m.id AS mid FROM r JOIN l ON r.k = l.k JOIN m ON m.l_id = l.id';
  const x = db.explain(q);
  assert.equal(x.join, 'hash');
  assert.deepEqual(x.joinSteps, ['hash', 'nested-loop']);
  assert.equal(x.buildSide, 'left');
  assert.deepEqual(x.joinRows, [3, 5]);
  assert.deepEqual(
    db.query(q).map((row) => `${row.rid}/${row.lid}/${row.mid}`),
    ['1/1/1', '1/3/2', '2/1/1', '2/3/2']);
});

test('slice 25: every earlier named rejection and invariant still holds', () => {
  const db = Database.open(fresh('reject'));
  seed(db);
  // non-equality ON, multi-predicate ON, USING, CROSS ... ON stay named
  assert.throws(() => db.query('SELECT * FROM l JOIN r ON l.id < r.id'), /only equality joins are supported/);
  assert.throws(() => db.query('SELECT * FROM l JOIN r ON l.k = r.k AND l.id = r.id'), /only one equality ON predicate is supported/);
  assert.throws(() => db.query('SELECT * FROM l JOIN r USING (k)'), /USING is not supported/);
  assert.throws(() => db.query('SELECT * FROM l CROSS JOIN r ON l.k = r.k'), /CROSS JOIN does not take ON/);
  // join must connect the new table to an earlier side
  assert.throws(() => db.query('SELECT * FROM l JOIN r ON l.id = l.k'), /join must connect l and r/);
  // a fourth table is still the named error
  assert.throws(
    () => db.query('SELECT * FROM l JOIN r ON l.k = r.k JOIN m ON m.l_id = l.id JOIN z ON z.id = m.id'),
    /no such table: m|only a three-table JOIN is supported/);
  // unknown qualifier and no such column stay named
  assert.throws(() => db.query('SELECT z.id FROM r JOIN l ON r.k = l.k'), /unknown table qualifier: z/);
  assert.throws(() => db.query('SELECT r.nope FROM r JOIN l ON r.k = l.k'), /no such column: r.nope/);
  // LEFT JOIN right-side WHERE still runs after the join
  assert.deepEqual(
    db.query("SELECT r.id AS rid, l.id AS lid FROM r LEFT JOIN l ON r.k = l.k WHERE l.v = 'l2'").map((x) => `${x.rid}/${x.lid}`),
    ['3/2']);
});
