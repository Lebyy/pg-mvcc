import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc4-')), name + '.db');
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

function seeded(name) {
  const db = Database.open(fresh(name));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT, n INT)');
  for (const [i, v, n] of [[1, 'a', 10], [2, 'b', 20], [3, 'c', 30], [4, 'd', 40], [5, 'e', 50]]) {
    db.exec(`INSERT INTO t VALUES (${i}, '${v}', ${n})`);
  }
  return db;
}

test('slice 4: a range predicate on the primary key returns exactly the matching rows', () => {
  const db = seeded('range');
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id > 2')), [3, 4, 5]);
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id >= 4')), [4, 5]);
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id < 3')), [1, 2]);
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id <= 2')), [1, 2]);
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id = 3')), [3]);
  // a conjunction of two range predicates
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id > 1 AND id <= 3')), [2, 3]);
  // an empty range
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id > 9')), []);
  db.close();
});

test('slice 4: an index scan applies the same snapshot visibility as the heap scan', () => {
  const db = seeded('snap');
  const old = db.snapshot(); // sees 1..5
  db.exec('DELETE FROM t WHERE id = 2');
  db.exec("UPDATE t SET v = 'c2' WHERE id = 3");
  db.exec('UPDATE t SET n = 999 WHERE id = 3');
  db.exec("INSERT INTO t VALUES (6, 'f', 60)");
  // the old snapshot's range scan must still see the pre-change rows
  assert.deepEqual(ids(old.query('SELECT * FROM t WHERE id >= 2 AND id <= 6')), [2, 3, 4, 5]);
  assert.equal(old.query('SELECT * FROM t WHERE id = 3')[0].v, 'c');
  // a new snapshot sees the committed state
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id >= 2 AND id <= 6')), [3, 4, 5, 6]);
  assert.equal(db.query('SELECT * FROM t WHERE id = 3')[0].v, 'c2');
  assert.deepEqual(ids(db.query('SELECT * FROM t WHERE id > 5')), [6]);
  old.close();
  db.close();
});

test('slice 4: an index scan returns no duplicate rows for a key with several versions', () => {
  const db = seeded('dups');
  db.exec('UPDATE t SET n = 21 WHERE id = 2');
  db.exec('UPDATE t SET n = 22 WHERE id = 2');
  db.exec('UPDATE t SET n = 23 WHERE id = 2');
  assert.equal(db.versions('t', 2).length, 4);
  const rows = db.query('SELECT * FROM t WHERE id >= 2 AND id <= 2');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].n, 23);
  // and across a wider range every key appears exactly once
  const all = db.query('SELECT * FROM t WHERE id >= 1');
  assert.equal(all.length, 5);
  assert.deepEqual(ids(all), [1, 2, 3, 4, 5]);
  db.close();
});

test('slice 4: index results match a full heap scan across writes, vacuum, and a restart', () => {
  const db = seeded('diff');
  const check = (pred, expected) => assert.deepEqual(ids(db.query(`SELECT * FROM t WHERE ${pred}`)), expected);
  check('id > 0', [1, 2, 3, 4, 5]);
  db.exec('DELETE FROM t WHERE id = 1');
  check('id > 0', [2, 3, 4, 5]);
  db.exec("UPDATE t SET v = 'v99' WHERE id = 4");
  db.exec("INSERT INTO t VALUES (7, 'g', 70)");
  check('id > 0', [2, 3, 4, 5, 7]);
  check('id >= 4', [4, 5, 7]);
  db.vacuum();
  check('id > 0', [2, 3, 4, 5, 7]);
  db.close();
  const again = Database.open(db.file);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id > 0')), [2, 3, 4, 5, 7]);
  assert.deepEqual(ids(again.query('SELECT * FROM t WHERE id >= 5 AND id < 7')), [5]);
  assert.equal(again.query('SELECT * FROM t WHERE id = 4')[0].v, 'v99');
  again.close();
});

test('slice 4: explain() reports an index plan for an indexed column and a seq plan otherwise', () => {
  const db = seeded('explain');
  const r = db.explain('SELECT * FROM t WHERE id > 2');
  assert.equal(r.plan, 'index');
  assert.equal(r.column, 'id');
  const eq = db.explain('SELECT * FROM t WHERE id = 2');
  assert.equal(eq.plan, 'index');
  // v is not the primary key: no index, heap scan
  const s = db.explain("SELECT * FROM t WHERE v = 'c'");
  assert.equal(s.plan, 'seq');
  // no WHERE at all: heap scan
  assert.equal(db.explain('SELECT * FROM t').plan, 'seq');
  db.close();
});
