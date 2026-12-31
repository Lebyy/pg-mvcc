import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc31-')), name + '.db');

const ids = (rows, q) => rows.map((r) => r[q + '.id']);

// left: 6 rows. right: an indexed copy r (key k with duplicates and a NULL)
// and an identical unindexed copy rn, so the index-nested-loop result can be
// compared against the hash-join result on the same data.
function seed(db) {
  db.exec('CREATE TABLE l (id INT PRIMARY KEY, k INT)');
  db.exec('CREATE TABLE r (id INT PRIMARY KEY, k INT, note TEXT)');
  db.exec('CREATE TABLE rn (id INT PRIMARY KEY, k INT, note TEXT)');
  for (let i = 1; i <= 6; i++) db.exec(`INSERT INTO l VALUES (${i}, ${i})`);
  for (const t of ['r', 'rn']) {
    db.exec(`INSERT INTO ${t} VALUES (1, 1, 'a')`);
    db.exec(`INSERT INTO ${t} VALUES (2, 2, 'b')`);
    db.exec(`INSERT INTO ${t} VALUES (3, 2, 'c')`);
    db.exec(`INSERT INTO ${t} VALUES (4, 3, 'd')`);
    db.exec(`INSERT INTO ${t} VALUES (5, 4, 'e')`);
    db.exec(`INSERT INTO ${t} VALUES (6, null, 'f')`);
  }
  db.exec('CREATE INDEX ON r (k)');
}

test('slice 31: explain reports index-nested-loop when the right side has a single-column index on the equality key', () => {
  const db = Database.open(fresh('plan'));
  seed(db);
  const r = db.explain('SELECT * FROM l JOIN r ON l.k = r.k');
  assert.equal(r.join, 'index-nested-loop');
  assert.equal(r.joinSteps[0], 'index-nested-loop');
  // the other join shapes keep their prior values
  assert.equal(db.explain('SELECT * FROM l JOIN r ON l.id = r.id').join, 'hash');
  assert.equal(db.explain('SELECT * FROM l CROSS JOIN r').join, 'nested-loop');
  // no index on the right key: hash again
  assert.equal(db.explain('SELECT * FROM l JOIN rn ON l.k = rn.k').join, 'hash');
  db.close();
});

test('slice 31: an index-nested-loop join returns exactly the hash-join rows in left-major order', () => {
  const db = Database.open(fresh('rows'));
  seed(db);
  // same alias on both sides so the output column names match
  const viaIndex = db.query('SELECT * FROM l JOIN r x ON l.k = x.k');
  const viaHash = db.query('SELECT * FROM l JOIN rn x ON l.k = x.k');
  assert.deepEqual(viaIndex, viaHash);
  assert.equal(viaIndex.length, 5); // k=1,2,2,3,4; the NULL key never matches
  // left-major: l rows in order, each with its matching right rows in scan order
  assert.deepEqual(ids(viaIndex, 'l'), [1, 2, 2, 3, 4]);
  assert.deepEqual(ids(viaIndex, 'x'), [1, 2, 3, 4, 5]);
  db.close();
});

test('slice 31: the probe composes with LEFT, RIGHT, FULL and inner joins and with a WHERE on either side', () => {
  const db = Database.open(fresh('outer'));
  seed(db);
  for (const kind of ['LEFT', 'RIGHT', 'FULL', 'INNER']) {
    const a = db.query(`SELECT * FROM l ${kind} JOIN r x ON l.k = x.k`);
    const b = db.query(`SELECT * FROM l ${kind} JOIN rn x ON l.k = x.k`);
    assert.deepEqual(a, b, kind);
  }
  assert.equal(db.query('SELECT * FROM l LEFT JOIN r ON l.k = r.k').length, 7); // k=5 unmatched
  assert.equal(db.query('SELECT * FROM l RIGHT JOIN r ON l.k = r.k').length, 6); // NULL-key right row kept once
  assert.equal(db.query('SELECT * FROM l FULL JOIN r ON l.k = r.k').length, 8);
  // a WHERE on the left side is pushed into the left scan and still works
  const where = db.query('SELECT * FROM l JOIN r x ON l.k = x.k WHERE l.id = 2');
  assert.deepEqual(ids(where, 'l'), [2, 2]);
  assert.deepEqual(ids(where, 'x'), [2, 3]);
  // a WHERE on the right side is pushed into the right scan (all-INNER), so
  // the probed tuples must be filtered by it too
  const rwhere = db.query("SELECT * FROM l JOIN r x ON l.k = x.k WHERE x.note = 'b'");
  assert.deepEqual(ids(rwhere, 'l'), [2]);
  assert.deepEqual(ids(rwhere, 'x'), [2]);
  db.close();
});

test('slice 31: every prior join explain value is unchanged by name', () => {
  const db = Database.open(fresh('fallback'));
  seed(db);
  assert.equal(db.explain('SELECT * FROM l JOIN r ON l.id = r.id').join, 'hash');
  assert.equal(db.explain('SELECT * FROM l CROSS JOIN r').join, 'nested-loop');
  assert.equal(db.explain('SELECT * FROM l JOIN r ON l.k = r.k').join, 'index-nested-loop');
  // three-table chain: step 1 index, step 2 nested-loop
  db.exec('CREATE TABLE c (id INT PRIMARY KEY, k INT)');
  db.exec('INSERT INTO c VALUES (1, 1)');
  const chain = db.explain('SELECT * FROM l JOIN r ON l.k = r.k JOIN c ON c.k = l.k');
  assert.deepEqual(chain.joinSteps, ['index-nested-loop', 'nested-loop']);
  // single-table explain values untouched
  assert.equal(db.explain('SELECT * FROM l ORDER BY id LIMIT 3').order, 'top-n');
  assert.equal(db.explain('SELECT * FROM l ORDER BY id').order, 'sort');
  db.close();
});

test('slice 31: the probe reads only the keys it looks up, not the whole right index (keyReads delta)', () => {
  const db = Database.open(fresh('keys'));
  seed(db);
  const before = db.indexStats('r', 'k').keyReads;
  const rows = db.query('SELECT * FROM l JOIN r ON l.k = r.k');
  const after = db.indexStats('r', 'k').keyReads;
  assert.equal(rows.length, 5);
  // one probe per left row (6), each probe reading its own key (k=2 is one
  // key with two tuples). The whole key list is 5 (1,2,3,4,null).
  assert.equal(after - before, 6);
  assert.equal(db.indexStats('r', 'k').keys, 5);
  db.close();
});

test('slice 31: a join whose right key has no index, or a composite index, keeps the hash join', () => {
  const db = Database.open(fresh('noindex'));
  seed(db);
  db.exec('CREATE TABLE r3 (id INT PRIMARY KEY, a INT, b INT)');
  db.exec('CREATE INDEX ON r3 (a, b)');
  db.exec('INSERT INTO r3 VALUES (1, 1, 1)');
  assert.equal(db.explain('SELECT * FROM l JOIN r3 ON l.k = r3.a').join, 'hash');
  // a NULL-bearing right key still probes correctly (the NULL never matches)
  assert.equal(db.query('SELECT * FROM l JOIN r ON l.k = r.k').length, 5);
  db.close();
});
