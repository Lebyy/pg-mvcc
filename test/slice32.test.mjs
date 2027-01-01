import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc32-')), name + '.db');
const ids = (rows, q) => rows.map((r) => r[q + '.id']);

// a: 4 rows, b: 4 rows, c: 4 rows with an indexed key k and an identical
// unindexed twin cn, so the step-2 probe can be compared with the step-2
// nested loop on the same data. c.k has a duplicate (2, 2) and a NULL (id 5).
function seed(db) {
  db.exec('CREATE TABLE a (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE b (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT, note TEXT)');
  db.exec('CREATE TABLE cn (id INT PRIMARY KEY, k INT, note TEXT)');
  for (const t of ['a', 'b']) {
    for (let i = 1; i <= 4; i++) db.exec(`INSERT INTO ${t} VALUES (${i}, ${i})`);
  }
  for (const t of ['c', 'cn']) {
    db.exec(`INSERT INTO ${t} VALUES (1, 1, 'a')`);
    db.exec(`INSERT INTO ${t} VALUES (2, 2, 'b')`);
    db.exec(`INSERT INTO ${t} VALUES (3, 2, 'c')`);
    db.exec(`INSERT INTO ${t} VALUES (4, 3, 'd')`);
    db.exec(`INSERT INTO ${t} VALUES (5, null, 'e')`);
  }
  db.exec('CREATE INDEX ON c (k)');
}

const Q = 'SELECT * FROM a JOIN b ON a.k = b.k JOIN c ON b.k = c.k';

test('slice 32: a 3-way chain reports index-nested-loop for a step-2 probe, never nested-loop', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  const r = db.explain(Q);
  // step 1: b has no index -> hash. step 2: c.k is a single-column index -> probe.
  assert.deepEqual(r.joinSteps, ['hash', 'index-nested-loop']);
  // both steps indexed: each step reports the probe
  db.exec('CREATE TABLE b2 (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE INDEX ON b2 (k)');
  db.exec('INSERT INTO b2 VALUES (1, 1)');
  assert.deepEqual(db.explain('SELECT * FROM a JOIN b2 ON a.k = b2.k JOIN c ON b2.k = c.k').joinSteps,
    ['index-nested-loop', 'index-nested-loop']);
  // step 1 hash (b unindexed), step 2 index (c indexed)
  assert.deepEqual(db.explain('SELECT * FROM a JOIN b ON a.k = b.k JOIN cn ON b.k = cn.k').joinSteps,
    ['hash', 'nested-loop']);
  // composite index on the third table: step 2 stays nested-loop
  db.exec('CREATE TABLE c3 (id INT PRIMARY KEY, k INT, m INT)');
  db.exec('CREATE INDEX ON c3 (k, m)');
  db.exec('INSERT INTO c3 VALUES (1, 1, 1)');
  assert.deepEqual(db.explain('SELECT * FROM a JOIN b ON a.k = b.k JOIN c3 ON b.k = c3.k').joinSteps,
    ['hash', 'nested-loop']);
  // a CROSS chain: no key at all, both steps stay nested-loop
  assert.deepEqual(db.explain('SELECT * FROM a CROSS JOIN b CROSS JOIN c').joinSteps,
    ['nested-loop', 'nested-loop']);
  // and a CROSS+ON mix is still the named rejection
  assert.throws(() => db.explain('SELECT * FROM a JOIN b ON a.k = b.k CROSS JOIN c'),
    /CROSS JOIN and ON JOIN cannot be mixed in a chain/);
  db.close();
});

test('slice 32: the step-2 probe returns exactly the step-2 nested-loop rows, left-major', () => {
  const db = Database.open(fresh('rows'));
  seed(db);
  // same alias x on both c (indexed) and cn (unindexed) so the columns match
  const viaIndex = db.query('SELECT * FROM a JOIN b ON a.k = b.k JOIN c x ON b.k = x.k');
  const viaLoop = db.query('SELECT * FROM a JOIN b ON a.k = b.k JOIN cn x ON b.k = x.k');
  assert.deepEqual(viaIndex, viaLoop);
  // a.k = b.k pairs 4 rows; c matches k=1 (1 row), k=2 (2 rows), k=3 (1 row)
  assert.equal(viaIndex.length, 4);
  assert.deepEqual(ids(viaIndex, 'a'), [1, 2, 2, 3]);
  assert.deepEqual(ids(viaIndex, 'x'), [1, 2, 3, 4]);
  db.close();
});

test('slice 32: the step-2 probe composes with outer joins, a WHERE on the third table and snapshots', () => {
  const db = Database.open(fresh('compose'));
  seed(db);
  for (const kind of ['LEFT', 'RIGHT', 'FULL', 'INNER']) {
    const a = db.query(`SELECT * FROM a JOIN b ON a.k = b.k ${kind} JOIN c x ON b.k = x.k`);
    const b = db.query(`SELECT * FROM a JOIN b ON a.k = b.k ${kind} JOIN cn x ON b.k = x.k`);
    assert.deepEqual(a, b, kind);
  }
  // a WHERE on the third table is pushed into its scan only when all INNER;
  // the probed tuples must still be filtered by it
  const where = db.query("SELECT * FROM a JOIN b ON a.k = b.k JOIN c x ON b.k = x.k WHERE x.note = 'b'");
  assert.deepEqual(ids(where, 'a'), [2]);
  assert.deepEqual(ids(where, 'x'), [2]);
  // a snapshot opened before an update must not see the new value through the probe
  const snap = db.snapshot();
  db.exec("UPDATE c SET note = 'z' WHERE id = 1");
  const old = snap.query('SELECT * FROM a JOIN b ON a.k = b.k JOIN c x ON b.k = x.k');
  assert.equal(old.find((r) => r['x.id'] === 1)['x.note'], 'a');
  const now = db.query('SELECT * FROM a JOIN b ON a.k = b.k JOIN c x ON b.k = x.k');
  assert.equal(now.find((r) => r['x.id'] === 1)['x.note'], 'z');
  db.close();
});

test('slice 32: the step-2 probe reads one index key per accumulated row (keyReads delta)', () => {
  const db = Database.open(fresh('keys'));
  seed(db);
  const before = db.indexStats('c', 'k').keyReads;
  const rows = db.query(Q);
  const after = db.indexStats('c', 'k').keyReads;
  assert.equal(rows.length, 4);
  // 4 accumulated rows after step 1, one probe each; c.k has 4 keys (1,2,3,null)
  assert.equal(after - before, 4);
  assert.equal(db.indexStats('c', 'k').keys, 4);
  db.close();
});

test('slice 32: every prior join shape keeps its prior value, and a fourth table is still rejected', () => {
  const db = Database.open(fresh('prior'));
  seed(db);
  // step 1 indexed, step 2 not: the values stay per step
  assert.deepEqual(db.explain('SELECT * FROM a JOIN b ON a.k = b.k JOIN cn ON b.k = cn.k').joinSteps,
    ['hash', 'nested-loop']);
  // two-table shapes unchanged
  assert.equal(db.explain('SELECT * FROM a JOIN b ON a.k = b.k').join, 'hash');
  assert.equal(db.explain('SELECT * FROM a CROSS JOIN b').join, 'nested-loop');
  // a fourth table is still the named error
  db.exec('CREATE TABLE d (id INT PRIMARY KEY, k INT)');
  db.exec('INSERT INTO d VALUES (1, 1)');
  assert.throws(() => db.query('SELECT * FROM a JOIN b ON a.k = b.k JOIN c ON b.k = c.k JOIN d ON c.k = d.k'),
    /only a three-table JOIN is supported/);
  db.close();
});

test('slice 32: a step-2 probe where the third table is tiny still returns the right rows (a loss row is measured in docs/perf.md)', () => {
  const db = Database.open(fresh('tiny'));
  seed(db);
  // c has 5 rows; a and b have 4 each, so the probe reads 4 keys for 5 rows.
  // The result must be exact even when the probe is not a key-read win.
  const rows = db.query('SELECT * FROM a JOIN b ON a.k = b.k JOIN c x ON b.k = x.k');
  assert.equal(rows.length, 4);
  db.close();
});
