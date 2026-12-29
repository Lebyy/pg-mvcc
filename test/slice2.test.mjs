import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc2-')), name + '.db');

test('slice 2: a row deleted while a snapshot is open stays visible to that snapshot', () => {
  const db = Database.open(fresh('delvis'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  const s = db.snapshot();
  db.exec('DELETE FROM t WHERE id = 1');
  // the open snapshot still sees the row; a fresh read does not
  assert.deepEqual(s.query('SELECT * FROM t'), [{ id: 1, v: 'one' }]);
  assert.equal(db.query('SELECT * FROM t').length, 0);
  // the version chain keeps the tombstone with xmax set
  const chain = db.versions('t', 1);
  assert.equal(chain.length, 1);
  assert.ok(chain[0].xmax > 0);
  s.close();
  db.close();
});

test('slice 2: GC drops only versions below the oldest live snapshot', () => {
  const db = Database.open(fresh('gc'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  const s1 = db.snapshot(); // xid 3: needs the 'one' version
  db.exec("UPDATE t SET v = 'two' WHERE id = 1");
  const droppedWhileOpen = db.vacuum();
  assert.equal(droppedWhileOpen, 0);
  assert.equal(db.versions('t', 1).length, 2);
  assert.deepEqual(s1.query('SELECT * FROM t'), [{ id: 1, v: 'one' }]);
  // once the oldest snapshot is gone, the superseded version can go
  s1.close();
  const droppedAfterClose = db.vacuum();
  assert.equal(droppedAfterClose, 1);
  const chain = db.versions('t', 1);
  assert.equal(chain.length, 1);
  assert.equal(chain[0].values.v, 'two');
  assert.equal(chain[0].xmax, 0);
  // the surviving version is still readable
  assert.deepEqual(db.query('SELECT * FROM t'), [{ id: 1, v: 'two' }]);
  db.close();
});

test('slice 2: re-running vacuum is idempotent', () => {
  const db = Database.open(fresh('idem'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  db.exec("UPDATE t SET v = 'two' WHERE id = 1");
  db.exec("UPDATE t SET v = 'three' WHERE id = 1");
  const first = db.vacuum();
  assert.equal(first, 2);
  const afterFirst = db.versions('t', 1);
  const second = db.vacuum();
  assert.equal(second, 0);
  assert.deepEqual(db.versions('t', 1), afterFirst);
  assert.deepEqual(db.query('SELECT * FROM t'), [{ id: 1, v: 'three' }]);
  db.close();
});

test('slice 2: a row created and deleted in the same transaction leaves no version', () => {
  const db = Database.open(fresh('netzero'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  const tx = db.transaction();
  tx.exec("INSERT INTO t VALUES (1, 'temp')");
  tx.exec('DELETE FROM t WHERE id = 1');
  tx.commit();
  assert.deepEqual(db.versions('t', 1), []);
  assert.equal(db.query('SELECT * FROM t').length, 0);
  db.close();
});

test('slice 2: versions() after GC returns the surviving chain with the deleted version xmax set', () => {
  const db = Database.open(fresh('chain'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  db.exec("UPDATE t SET v = 'two' WHERE id = 1");
  db.exec('DELETE FROM t WHERE id = 1');
  const dropped = db.vacuum();
  assert.equal(dropped, 1); // the superseded 'one' version
  const chain = db.versions('t', 1);
  assert.equal(chain.length, 1);
  assert.equal(chain[0].values.v, 'two');
  assert.ok(chain[0].xmax > 0);
  assert.equal(chain[0].xmin < chain[0].xmax, true);
  assert.equal(db.query('SELECT * FROM t').length, 0);
  db.close();
});
