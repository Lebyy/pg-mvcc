import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc30-')), name + '.db');

// slice 27/28/29 fixture: duplicate sort keys and one NULL in the sort column
function seed(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g TEXT, n INT, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'a', 3, 'alpha')");
  db.exec("INSERT INTO t VALUES (2, 'a', 1, 'beta')");
  db.exec("INSERT INTO t VALUES (3, 'b', 2, 'alpha')");
  db.exec("INSERT INTO t VALUES (4, 'b', 4, null)");
  db.exec("INSERT INTO t VALUES (5, 'a', 2, 'gamma')");
  db.exec("INSERT INTO t VALUES (6, 'c', 1, 'beta')");
}

// two NULL rows, so the pk tie-break at the NULL / non-NULL boundary is testable
function seedNulls(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g TEXT, n INT, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'a', 3, 'alpha')");
  db.exec("INSERT INTO t VALUES (2, 'a', 1, 'beta')");
  db.exec("INSERT INTO t VALUES (3, 'b', 2, 'alpha')");
  db.exec("INSERT INTO t VALUES (4, 'b', 4, null)");
  db.exec("INSERT INTO t VALUES (5, 'a', 2, 'gamma')");
  db.exec("INSERT INTO t VALUES (7, 'c', 1, null)");
}

// no NULL in the sort column: the slice-29 fast path
function seedClean(db) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g TEXT, n INT, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'a', 3, 'alpha')");
  db.exec("INSERT INTO t VALUES (2, 'a', 1, 'beta')");
  db.exec("INSERT INTO t VALUES (3, 'b', 2, 'alpha')");
  db.exec("INSERT INTO t VALUES (5, 'a', 2, 'gamma')");
  db.exec("INSERT INTO t VALUES (6, 'c', 1, 'beta')");
}

const ids = (rows) => rows.map((r) => r.id);

test('slice 30: a NULL-bearing index streams too, with its own explain value', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  // the NULL ordering genuinely differs (the cursor starts at the NULL end),
  // so it is a distinct value, not a silent reuse of index-limit-stream
  for (const sql of [
    'SELECT * FROM t ORDER BY v LIMIT 3',
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 3',
    'SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 3',
  ]) assert.equal(db.explain(sql).order, 'index-limit-stream-null', sql);
  // the no-NULL fast path keeps its slice-29 value
  db.close();
  const clean = Database.open(fresh('clean'));
  seedClean(clean);
  clean.exec('CREATE INDEX ON t (v)');
  assert.equal(clean.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'index-limit-stream');
  clean.close();
});

test('slice 30: all four NULL-ordering clauses return exactly the full-sort slice', () => {
  const db = Database.open(fresh('clauses'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  const cases = [
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 1',
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 2',
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 3',
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 99',
    'SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 1',
    'SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 2',
    'SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 3',
    'SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 99',
    'SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 1',
    'SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 2',
    'SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 99',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 1',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 2',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 99',
  ];
  for (const sql of cases) {
    const bounded = db.query(sql);
    const full = db.query(sql.replace(/ LIMIT \d+$/, '')).slice(0, Number(sql.match(/LIMIT (\d+)$/)[1]));
    assert.deepEqual(ids(bounded), ids(full), sql);
  }
  // defaults: ASC NULLS LAST, DESC NULLS FIRST
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v LIMIT 2')), [1, 3]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC LIMIT 2')), [4, 5]);
  db.close();
});

test('slice 30: the pk tie-break holds at the NULL / non-NULL boundary in both directions', () => {
  const db = Database.open(fresh('ties'));
  seedNulls(db); // NULL rows are ids 4 and 7
  db.exec('CREATE INDEX ON t (v)');
  // NULLs first: the two NULL rows come first, ordered by pk ascending, then
  // the first non-NULL key (alpha: 1, 3)
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 2')), [4, 7]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 3')), [4, 7, 1]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 2')), [4, 7]);
  // NULLs last: the boundary is the other way round
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 2')), [1, 3]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 2')), [5, 2]);
  // every boundary case equals the full-sort slice
  for (const sql of [
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 3',
    'SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 4',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 4',
  ]) {
    const full = db.query(sql.replace(/ LIMIT \d+$/, '')).slice(0, Number(sql.match(/LIMIT (\d+)$/)[1]));
    assert.deepEqual(ids(db.query(sql)), ids(full), sql);
  }
  db.close();
});

test('slice 30: the cursor stops at the LIMIT with a NULL key (key reads, not ms)', () => {
  const db = Database.open(fresh('keys'));
  seed(db); // 3 non-NULL keys (alpha, beta, gamma) + 1 NULL key = 4 keys
  db.exec('CREATE INDEX ON t (v)');
  const reads = (sql) => {
    const before = db.indexStats('t', 'v').keyReads;
    db.query(sql);
    return db.indexStats('t', 'v').keyReads - before;
  };
  // ASC NULLS FIRST LIMIT 2: NULL key (id 4) then alpha (ids 1, 3) → 2 keys
  assert.equal(reads('SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 2'), 2);
  // ASC NULLS LAST LIMIT 3: alpha (1, 3) then beta (2) → 2 keys, NULL never read
  assert.equal(reads('SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 3'), 2);
  // DESC NULLS FIRST LIMIT 2: NULL key (4) then gamma (5) → 2 keys
  assert.equal(reads('SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 2'), 2);
  // DESC NULLS LAST LIMIT 3: gamma (5), beta (2, 6) → 2 keys, NULL never read
  assert.equal(reads('SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 3'), 2);
  // the whole key list is 4; every clause above stops at 2 keys
  assert.equal(db.indexStats('t', 'v').keys, 4);
  db.close();
});

test('slice 30: every named fallback still reaches its previous explain value', () => {
  const db = Database.open(fresh('fallback'));
  seedClean(db);
  db.exec('CREATE INDEX ON t (v)');
  assert.equal(db.explain("SELECT * FROM t WHERE v >= 'alpha' ORDER BY v LIMIT 3").order, 'top-n');
  // a second sort key now takes the slice-33 merge (slice 30 had no merge)
  assert.equal(db.explain('SELECT * FROM t ORDER BY v, n LIMIT 3').order, 'index-limit-merge');
  assert.equal(db.explain('SELECT DISTINCT v FROM t ORDER BY v LIMIT 3').order, 'sort');
  assert.equal(db.explain('SELECT x.id AS a FROM t x JOIN t y ON x.n = y.n ORDER BY a LIMIT 2').order, 'top-n');
  assert.equal(db.explain('SELECT g, COUNT(*) AS c FROM t GROUP BY g ORDER BY c LIMIT 2').order, 'top-n');
  assert.throws(() => db.query('SELECT * FROM t ORDER BY LOWER(v) LIMIT 3'), /unsupported ORDER BY: LOWER\(v\)/);
  assert.throws(() => db.query('SELECT * FROM t ORDER BY 1 LIMIT 3'), /ORDER BY ordinal is not supported: 1/);
  db.close();
  const comp = Database.open(fresh('composite'));
  seedClean(comp);
  comp.exec('CREATE INDEX ON t (g, v)');
  assert.equal(comp.explain('SELECT * FROM t ORDER BY g LIMIT 3').order, 'top-n');
  assert.equal(comp.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'top-n');
  comp.close();
});

test('slice 30: a NULL-bearing cursor keeps snapshot visibility and one row per key', () => {
  const db = Database.open(fresh('snap'));
  seed(db);
  db.exec('CREATE INDEX ON t (v)');
  const old = db.snapshot();
  db.exec("UPDATE t SET v = 'delta' WHERE id = 1");
  db.exec('DELETE FROM t WHERE id = 3');
  db.exec("INSERT INTO t VALUES (7, 'a', 5, null)");
  // the old snapshot sees the pre-change NULL order: NULL(4), alpha(1, 3)
  assert.deepEqual(ids(old.query('SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 3')), [4, 1, 3]);
  assert.deepEqual(ids(old.query('SELECT * FROM t ORDER BY v ASC NULLS LAST LIMIT 2')), [1, 3]);
  // the new snapshot: NULL(4, 7), beta(2, 6), delta(1), gamma(5)
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 3')), [4, 7, 2]);
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY v DESC NULLS FIRST LIMIT 3')), [4, 7, 5]);
  assert.equal(db.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'index-limit-stream-null');
  db.close();
});
