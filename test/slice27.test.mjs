import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc27-')), name + '.db');

// t has 6 rows with a NULL in the sort column, duplicate sort keys and
// duplicate group keys — enough to pin ordering, ties and the LIMIT cut.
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

test('slice 27: explain() reports a top-N plan when ORDER BY is bounded by LIMIT', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  // a bounded ORDER BY does not sort every surviving row
  assert.equal(db.explain('SELECT * FROM t ORDER BY v LIMIT 3').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM t ORDER BY v LIMIT 3').plan, 'seq');
  // without LIMIT it is still the full sort
  assert.equal(db.explain('SELECT * FROM t ORDER BY v').order, 'sort');
  // LIMIT with no ORDER BY has no sort step at all
  assert.equal(db.explain('SELECT * FROM t LIMIT 3').order, null);
  // every path that sorts reports it: joined, grouped, grouped-join
  assert.equal(db.explain('SELECT x.id AS a FROM t x JOIN t y ON x.n = y.n ORDER BY a LIMIT 2').order, 'top-n');
  assert.equal(db.explain('SELECT g, COUNT(*) AS c FROM t GROUP BY g ORDER BY c LIMIT 2').order, 'top-n');
  assert.equal(db.explain(
    'SELECT x.g AS g, COUNT(*) AS c FROM t x JOIN t y ON x.n = y.n GROUP BY x.g ORDER BY c LIMIT 2').order, 'top-n');
  // DISTINCT dedupes before LIMIT, so the full sort is still needed
  assert.equal(db.explain('SELECT DISTINCT g FROM t ORDER BY g LIMIT 2').order, 'sort');
  db.close();
});

test('slice 27: single-table top-N returns exactly the full-sort slice, with NULLS and ties', () => {
  const db = Database.open(fresh('single'));
  seed(db);
  const cases = [
    'SELECT * FROM t ORDER BY v LIMIT 3',
    'SELECT * FROM t ORDER BY v DESC LIMIT 3',
    'SELECT * FROM t ORDER BY v ASC NULLS FIRST LIMIT 2',
    'SELECT * FROM t ORDER BY v DESC NULLS LAST LIMIT 4',
    'SELECT * FROM t ORDER BY g ASC, n DESC LIMIT 3',
    'SELECT * FROM t ORDER BY n ASC LIMIT 2',
    'SELECT * FROM t ORDER BY n ASC LIMIT 99',
    'SELECT * FROM t ORDER BY n ASC LIMIT 0',
  ];
  for (const sql of cases) {
    const bounded = db.query(sql);
    const full = db.query(sql.replace(/ LIMIT \d+$/, '')).slice(0, Number(sql.match(/LIMIT (\d+)$/)[1]));
    assert.deepEqual(ids(bounded), ids(full), sql);
  }
  // ties on n break on the primary key ascending, the same as the full sort
  assert.deepEqual(ids(db.query('SELECT * FROM t ORDER BY n LIMIT 3')), [2, 6, 3]);
  db.close();
});

test('slice 27: top-N composes with JOIN, GROUP BY and grouped JOIN, and keeps row identity', () => {
  const db = Database.open(fresh('join'));
  seed(db);
  // joined rows: t JOIN t2 ON t.n = t2.n, ordered by the right id, bounded
  const sqlJ = 'SELECT x.id AS a, y.id AS b FROM t x JOIN t y ON x.n = y.n ORDER BY y.id DESC, x.id ASC LIMIT 4';
  assert.deepEqual(db.query(sqlJ), db.query(sqlJ.replace(' LIMIT 4', '')).slice(0, 4));
  // grouped rows
  const sqlG = 'SELECT g, COUNT(*) AS c FROM t GROUP BY g ORDER BY c DESC, g ASC LIMIT 2';
  assert.deepEqual(db.query(sqlG), db.query(sqlG.replace(' LIMIT 2', '')).slice(0, 2));
  // grouped-join rows
  const sqlGJ = 'SELECT x.g AS g, COUNT(*) AS c FROM t x JOIN t y ON x.n = y.n GROUP BY x.g ORDER BY c DESC LIMIT 2';
  assert.deepEqual(db.query(sqlGJ), db.query(sqlGJ.replace(' LIMIT 2', '')).slice(0, 2));
  // a LIMIT at or above the row count returns every row, unchanged
  const all = 'SELECT x.id AS a, y.id AS b FROM t x JOIN t y ON x.n = y.n ORDER BY y.id DESC, x.id ASC';
  assert.deepEqual(db.query(all + ' LIMIT 100'), db.query(all));
  // LIMIT 0 returns no rows on every path
  assert.deepEqual(db.query('SELECT x.id AS a FROM t x JOIN t y ON x.n = y.n ORDER BY a LIMIT 0'), []);
  assert.deepEqual(db.query('SELECT g FROM t GROUP BY g ORDER BY g LIMIT 0'), []);
  db.close();
});

test('slice 27: top-N preserves left-major tie order for joined rows (stable, like the full sort)', () => {
  const db = Database.open(fresh('stable'));
  seed(db);
  // every joined row has the same sort key, so order is purely the stable
  // left-major order the full sort keeps; the bounded result must match it
  const sql = 'SELECT x.id AS a, y.id AS b FROM t x JOIN t y ON x.n = y.n ORDER BY x.n LIMIT 5';
  const full = db.query(sql.replace(' LIMIT 5', '')).slice(0, 5);
  assert.deepEqual(db.query(sql), full);
  // and with the LIMIT above the count the whole left-major sequence matches
  assert.deepEqual(db.query(sql.replace('LIMIT 5', 'LIMIT 100')), db.query(sql.replace(' LIMIT 5', '')));
  db.close();
});
