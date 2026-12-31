import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc28-')), name + '.db');

// same fixture as slice 27: a NULL in the sort column, duplicate sort keys,
// duplicate group keys
function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g TEXT, n INT, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'a', 3, 'alpha')");
  db.exec("INSERT INTO t VALUES (2, 'a', 1, 'beta')");
  db.exec("INSERT INTO t VALUES (3, 'b', 2, 'alpha')");
  db.exec("INSERT INTO t VALUES (4, 'b', 4, null)");
  db.exec("INSERT INTO t VALUES (5, 'a', 2, 'gamma')");
  db.exec("INSERT INTO t VALUES (6, 'c', 1, 'beta')");
}

const ids = (rows) => rows.map((r) => r.id);

test('slice 28: explain() reports the ordered index path when ORDER BY on a single-column secondary index is bounded by LIMIT', () => {
  const db = Database.open(fresh('plan'));
  seed(db); // id 4 has v = null: slice 30 moved the NULL-bearing index onto the cursor
  db.exec('CREATE INDEX ON t (v)');
  // the ordered index scan replaces the heap read and the sort. slice 30:
  // a NULL-bearing index now reports index-limit-stream-null (the cursor
  // starts at the NULL end); the slice-28 whole-key-list walk is the guard.
  const r = db.explain('SELECT * FROM t ORDER BY v LIMIT 3');
  assert.equal(r.order, 'index-limit-stream-null');
  assert.equal(r.plan, 'secondary-index');
  assert.equal(r.column, 'v');
  // DESC reads the same index the other way
  assert.equal(db.explain('SELECT * FROM t ORDER BY v DESC LIMIT 3').order, 'index-limit-stream-null');
  // without LIMIT the index is not used to order: full sort
  assert.equal(db.explain('SELECT * FROM t ORDER BY v').order, 'sort');
  // a non-indexed sort key still uses the bounded heap
  assert.equal(db.explain('SELECT * FROM t ORDER BY n LIMIT 3').order, 'top-n');
  // the primary key is not a secondary index (top-N heap stays)
  assert.equal(db.explain('SELECT * FROM t ORDER BY id LIMIT 3').order, 'top-n');
  db.close();
});

test('slice 28: a predicate, a non-indexed key, a multi-key ORDER BY, DISTINCT, a composite index, a join or grouping all force the fallback', () => {
  const db = Database.open(fresh('fallback'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  // any WHERE predicate: the index narrows but the top-N heap orders
  assert.equal(db.explain("SELECT * FROM t WHERE v >= 'alpha' ORDER BY v LIMIT 3").order, 'top-n');
  // ORDER BY on a column without an index
  assert.equal(db.explain('SELECT * FROM t ORDER BY n LIMIT 3').order, 'top-n');
  // more than one sort key: only the single-key shape is index-ordered
  assert.equal(db.explain('SELECT * FROM t ORDER BY v, n LIMIT 3').order, 'top-n');
  // DISTINCT dedupes before LIMIT, so the full sort is still needed
  assert.equal(db.explain('SELECT DISTINCT v FROM t ORDER BY v LIMIT 3').order, 'sort');
  // joins and grouping keep their slice 27 paths
  assert.equal(db.explain('SELECT x.id AS a FROM t x JOIN t y ON x.n = y.n ORDER BY a LIMIT 2').order, 'top-n');
  assert.equal(db.explain('SELECT g, COUNT(*) AS c FROM t GROUP BY g ORDER BY c LIMIT 2').order, 'top-n');
  db.close();
  // a composite secondary index is ordered by (g, v), not by g with a pk
  // tie-break, so ORDER BY g falls back
  const comp = Database.open(fresh('composite'));
  seed(comp);
  comp.exec('CREATE INDEX ON t (g, v)');
  assert.equal(comp.explain('SELECT * FROM t ORDER BY g LIMIT 3').order, 'top-n');
  assert.equal(comp.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'top-n');
  comp.close();
});

test('slice 28: index-ordered scan returns exactly the full-sort slice, with NULLS and ties', () => {
  const db = Database.open(fresh('identity'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  const cases = [
    'SELECT * FROM t ORDER BY v LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC LIMIT 3',
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 2',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 4',
    'SELECT * FROM t ORDER BY v LIMIT 1',
    'SELECT * FROM t ORDER BY v LIMIT 4',
    'SELECT * FROM t ORDER BY v LIMIT 0',
    'SELECT * FROM t ORDER BY v LIMIT 99',
  ];
  for (const sql of cases) {
    const bounded = db.query(sql);
    const full = db.query(sql.replace(/ LIMIT \d+$/, '')).slice(0, Number(sql.match(/LIMIT (\d+)$/)[1]));
    assert.deepEqual(ids(bounded), ids(full), sql);
  }
  // the tie-break stays the primary key ascending in both directions
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 3')), [1, 3, 2]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC LIMIT 2')), [4, 5]);
  db.close();
});

test('slice 28: index-ordered scan keeps snapshot visibility and one row per key', () => {
  const db = Database.open(fresh('snap'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  const old = db.snapshot();
  db.exec("UPDATE t SET v = 'delta' WHERE id = 1");
  db.exec('DELETE FROM t WHERE id = 3');
  db.exec("INSERT INTO t VALUES (7, 'a', 5, 'alpha')");
  // the old snapshot still sees the pre-change order through the index
  assert.deepEqual(ids(old.query('SELECT * FROM t ORDER BY v LIMIT 3')), [1, 3, 2]);
  assert.deepEqual(ids(old.query('SELECT * FROM t ORDER BY v LIMIT 6')), [1, 3, 2, 6, 5, 4]);
  // a new snapshot sees the committed state, no duplicate for the updated pk:
  // alpha(7), beta(2,6), delta(1), gamma(5), NULL(4)
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 3')), [7, 2, 6]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 99')), [7, 2, 6, 1, 5, 4]);
  db.close();
});

test('slice 28: index-ordered scan composes with a qualified ORDER BY, a projection and a reopened index', () => {
  const path = fresh('reopen');
  let db = Database.open(path);
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  assert.equal(db.explain('SELECT id, v FROM t ORDER BY t.v LIMIT 2').order, 'index-limit-stream-null');
  assert.deepEqual(ids(db.query('SELECT id, v FROM t ORDER BY t.v LIMIT 2')), [1, 3]);
  db.close();
  // reopen: the index is loaded from its page image, and the order still holds
  db = Database.open(path);
  assert.equal(db.explain('SELECT * FROM t ORDER BY v LIMIT 2').order, 'index-limit-stream-null');
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 2')), [1, 3]);
  db.close();
});
