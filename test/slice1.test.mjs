import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc-')), name + '.db');

test('slice 1: a snapshot opened before a commit does not see it', () => {
  const db = Database.open(fresh('snap'));
  db.exec('CREATE TABLE users (id INT PRIMARY KEY, name TEXT, active BOOL)');
  const t = db.transaction();
  t.exec("INSERT INTO users VALUES (1, 'ada', true)");
  const before = db.snapshot();
  t.commit();
  const after = db.snapshot();
  assert.equal(before.query('SELECT * FROM users').length, 0);
  const rows = after.query('SELECT * FROM users');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { id: 1, name: 'ada', active: true });
  assert.deepEqual(after.query('SELECT * FROM users WHERE id = 1')[0], { id: 1, name: 'ada', active: true });
  assert.equal(after.query('SELECT * FROM users WHERE id = 2').length, 0);
  db.close();
});

test('slice 1: two snapshots see different versions of the same row, and the version chain has both', () => {
  const db = Database.open(fresh('versions'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  const s1 = db.snapshot();
  db.exec("UPDATE t SET v = 'two' WHERE id = 1");
  const s2 = db.snapshot();
  assert.deepEqual(s1.query('SELECT * FROM t'), [{ id: 1, v: 'one' }]);
  assert.deepEqual(s2.query('SELECT * FROM t'), [{ id: 1, v: 'two' }]);
  const chain = db.versions('t', 1);
  assert.equal(chain.length, 2);
  assert.equal(chain[0].values.v, 'one');
  assert.ok(chain[0].xmin > 0);
  assert.ok(chain[0].xmax > 0);
  assert.equal(chain[1].values.v, 'two');
  assert.ok(chain[1].xmin > chain[0].xmin);
  assert.equal(chain[1].xmax, 0);
  db.close();
});

test('slice 1: first-committer-wins — a concurrent update to the same row is a write conflict', () => {
  const db = Database.open(fresh('conflict'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'base')");
  const t1 = db.transaction();
  const t2 = db.transaction();
  t1.exec("UPDATE t SET v = 'from-t1' WHERE id = 1");
  t2.exec("UPDATE t SET v = 'from-t2' WHERE id = 1");
  t1.commit();
  assert.throws(() => t2.commit(), /WRITE_CONFLICT/);
  assert.deepEqual(db.snapshot().query('SELECT * FROM t'), [{ id: 1, v: 'from-t1' }]);
  db.close();
});

test('slice 1: rollback leaves no row behind', () => {
  const db = Database.open(fresh('rollback'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'keep')");
  const t = db.transaction();
  t.exec("INSERT INTO t VALUES (2, 'gone')");
  t.rollback();
  assert.deepEqual(db.snapshot().query('SELECT * FROM t'), [{ id: 1, v: 'keep' }]);
  db.close();
});

test('slice 1: crash mid-transaction recovers committed rows and drops uncommitted ones', () => {
  const file = fresh('crash');
  const db = Database.open(file);
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'committed')");
  const tx = db.transaction();
  tx.exec("INSERT INTO t VALUES (2, 'uncommitted')");
  const after = db.crash(); // process killed: in-memory state gone, disk is all there is
  assert.deepEqual(after.query('SELECT * FROM t'), [{ id: 1, v: 'committed' }]);
  after.exec("INSERT INTO t VALUES (3, 'after-recovery')");
  assert.deepEqual(after.query('SELECT * FROM t').map((r) => r.id), [1, 3]);
  after.close();
  // reopening again must not replay the same WAL records twice
  const again = Database.open(file);
  assert.deepEqual(again.query('SELECT * FROM t').map((r) => r.id), [1, 3]);
  again.close();
});
