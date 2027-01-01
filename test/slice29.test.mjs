import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc29-')), name + '.db');

// same fixture as slice 27/28: duplicate sort keys, a NULL in the sort column
function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g TEXT, n INT, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'a', 3, 'alpha')");
  db.exec("INSERT INTO t VALUES (2, 'a', 1, 'beta')");
  db.exec("INSERT INTO t VALUES (3, 'b', 2, 'alpha')");
  db.exec("INSERT INTO t VALUES (4, 'b', 4, null)");
  db.exec("INSERT INTO t VALUES (5, 'a', 2, 'gamma')");
  db.exec("INSERT INTO t VALUES (6, 'c', 1, 'beta')");
}

// no NULL in the sort column: the cursor can stop at LIMIT without ever
// needing a NULL placement decision
function seedClean(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g TEXT, n INT, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'a', 3, 'alpha')");
  db.exec("INSERT INTO t VALUES (2, 'a', 1, 'beta')");
  db.exec("INSERT INTO t VALUES (3, 'b', 2, 'alpha')");
  db.exec("INSERT INTO t VALUES (5, 'a', 2, 'gamma')");
  db.exec("INSERT INTO t VALUES (6, 'c', 1, 'beta')");
}

const ids = (rows) => rows.map((r) => r.id);

test('slice 29: a streaming ordered cursor stops at LIMIT and explain() reports index-limit-stream', () => {
  const db = Database.open(fresh('plan'));
  seedClean(db);
  db.exec('CREATE INDEX ON t (v)');
  // ASC with no NULLs in the index: the cursor stops once LIMIT rows are out
  const r = db.explain('SELECT * FROM t ORDER BY v LIMIT 3');
  assert.equal(r.order, 'index-limit-stream');
  assert.equal(r.plan, 'secondary-index');
  assert.equal(r.column, 'v');
  // the honest metric: only the keys the LIMIT needs are touched, not the
  // whole key list — 3 rows out of 5 keys stops after 2 keys (alpha has 2)
  const before = db.indexStats('t', 'v').keyReads;
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 3')), [1, 3, 2]);
  assert.equal(db.indexStats('t', 'v').keyReads - before, 2);
  const beforeDesc = db.indexStats('t', 'v').keyReads;
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC LIMIT 2')), [5, 2]);
  assert.equal(db.indexStats('t', 'v').keyReads - beforeDesc, 2);
  // DESC uses the reverse cursor: it also stops early
  assert.equal(db.explain('SELECT * FROM t ORDER BY v DESC LIMIT 3').order, 'index-limit-stream');
  // without LIMIT there is nothing to stop at: the full sort stays
  assert.equal(db.explain('SELECT * FROM t ORDER BY v').order, 'sort');
  // a non-indexed sort key still uses the bounded heap
  assert.equal(db.explain('SELECT * FROM t ORDER BY n LIMIT 3').order, 'top-n');
  db.close();
});

test('slice 29: a NULL in the index is handled, and slice 30 moves it from the whole-key-list walk onto the cursor', () => {
  const db = Database.open(fresh('nullguard'));
  seed(db); // id 4 has v = null
  db.exec('CREATE INDEX ON t (v)');
  // slice 29 walked the whole key list here ('index-limit'); slice 30 starts
  // the cursor at the NULL end, so the value is index-limit-stream-null. The
  // results below are unchanged and still match the full sort sliced.
  assert.equal(db.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 3').order, 'index-limit-stream-null');
  assert.equal(db.explain('SELECT * FROM t ORDER BY v DESC LIMIT 3').order, 'index-limit-stream-null');
  // the values still match the full sort sliced, NULLs in place
  const cases = [
    'SELECT * FROM t ORDER BY v LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC LIMIT 2',
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 2',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 4',
    'SELECT * FROM t ORDER BY v LIMIT 99',
  ];
  for (const sql of cases) {
    const bounded = db.query(sql);
    const full = db.query(sql.replace(/ LIMIT \d+$/, '')).slice(0, Number(sql.match(/LIMIT (\d+)$/)[1]));
    assert.deepEqual(ids(bounded), ids(full), sql);
  }
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 3')), [1, 3, 2]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC LIMIT 2')), [4, 5]);
  db.close();
});

test('slice 29: the streaming cursor returns exactly the full-sort slice, with ties and LIMIT 0', () => {
  const db = Database.open(fresh('identity'));
  seedClean(db);
  db.exec('CREATE INDEX ON t (v)');
  const cases = [
    'SELECT * FROM t ORDER BY v LIMIT 1',
    'SELECT * FROM t ORDER BY v LIMIT 3',
    'SELECT * FROM t ORDER BY v LIMIT 4',
    'SELECT * FROM t ORDER BY v LIMIT 0',
    'SELECT * FROM t ORDER BY v LIMIT 99',
    'SELECT * FROM t ORDER BY v DESC LIMIT 2',
    'SELECT * FROM t ORDER BY v DESC LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC LIMIT 99',
  ];
  for (const sql of cases) {
    const bounded = db.query(sql);
    const full = db.query(sql.replace(/ LIMIT \d+$/, '')).slice(0, Number(sql.match(/LIMIT (\d+)$/)[1]));
    assert.deepEqual(ids(bounded), ids(full), sql);
  }
  // ties break on the primary key ascending in both directions
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 3')), [1, 3, 2]);
  // DESC: gamma(5), then beta(2,6) — ties break on the primary key ascending
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC LIMIT 2')), [5, 2]);
  db.close();
});

test('slice 29: the streaming cursor keeps snapshot visibility and one row per key', () => {
  const db = Database.open(fresh('snap'));
  seedClean(db);
  db.exec('CREATE INDEX ON t (v)');
  const old = db.snapshot();
  db.exec("UPDATE t SET v = 'delta' WHERE id = 1");
  db.exec('DELETE FROM t WHERE id = 3');
  db.exec("INSERT INTO t VALUES (7, 'a', 5, 'zeta')");
  // the old snapshot still sees the pre-change order through the cursor
  assert.deepEqual(ids(old.query('SELECT * FROM t ORDER BY v LIMIT 3')), [1, 3, 2]);
  assert.deepEqual(ids(old.query('SELECT * FROM t ORDER BY v LIMIT 6')), [1, 3, 2, 6, 5]);
  // a new snapshot sees the committed state, no duplicate for the updated pk:
  // alpha(3 deleted), beta(2,6), delta(1), gamma(5), zeta(7)
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 3')), [2, 6, 1]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 99')), [2, 6, 1, 5, 7]);
  assert.equal(db.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'index-limit-stream');
  db.close();
});

test('slice 29: every out-of-shape ORDER BY keeps its previous path and explain value', () => {
  const db = Database.open(fresh('fallback'));
  seedClean(db);
  db.exec('CREATE INDEX ON t (v)');
  // a WHERE predicate: top-N heap, not the index
  assert.equal(db.explain("SELECT * FROM t WHERE v >= 'alpha' ORDER BY v LIMIT 3").order, 'top-n');
  // a second sort key: slice 29 had no merge, so this was the top-N heap.
  // Slice 33 adds the index-ordered merge for exactly this shape, so the
  // honest current value is 'index-limit-merge' (the single-key shapes
  // below keep their own slice-29/30 values).
  assert.equal(db.explain('SELECT * FROM t ORDER BY v, n LIMIT 3').order, 'index-limit-merge');
  // DISTINCT: the full sort, because dedupe can drop a prefix row
  assert.equal(db.explain('SELECT DISTINCT v FROM t ORDER BY v LIMIT 3').order, 'sort');
  // a join
  assert.equal(db.explain('SELECT x.id AS a FROM t x JOIN t y ON x.n = y.n ORDER BY a LIMIT 2').order, 'top-n');
  // a grouped query
  assert.equal(db.explain('SELECT g, COUNT(*) AS c FROM t GROUP BY g ORDER BY c LIMIT 2').order, 'top-n');
  // an expression ORDER BY is a named rejection, not a new path
  assert.throws(() => db.query('SELECT * FROM t ORDER BY LOWER(v) LIMIT 3'), /unsupported ORDER BY: LOWER\(v\)/);
  // an ordinal ORDER BY is a named rejection, not a new path
  assert.throws(() => db.query('SELECT * FROM t ORDER BY 1 LIMIT 3'), /ORDER BY ordinal is not supported: 1/);
  db.close();
  // a composite secondary index still falls back to the top-N heap
  const comp = Database.open(fresh('composite'));
  seedClean(comp);
  comp.exec('CREATE INDEX ON t (g, v)');
  assert.equal(comp.explain('SELECT * FROM t ORDER BY g LIMIT 3').order, 'top-n');
  assert.equal(comp.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'top-n');
  comp.close();
});

test('slice 29: the streaming cursor composes with a qualified ORDER BY, a projection and a reopened index', () => {
  const path = fresh('reopen');
  let db = Database.open(path);
  seedClean(db);
  db.exec('CREATE INDEX ON t (v)');
  assert.equal(db.explain('SELECT id, v FROM t ORDER BY t.v LIMIT 2').order, 'index-limit-stream');
  assert.deepEqual(ids(db.query('SELECT id, v FROM t ORDER BY t.v LIMIT 2')), [1, 3]);
  db.close();
  // reopen: the index is loaded from its page image and the cursor still stops early
  db = Database.open(path);
  assert.equal(db.explain('SELECT * FROM t ORDER BY v LIMIT 2').order, 'index-limit-stream');
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 2')), [1, 3]);
  db.close();
});
