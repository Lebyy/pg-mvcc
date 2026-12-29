import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc3-')), name + '.db');
const walPath = (db) => join(db.dir, 'wal.log');

test('slice 3: checkpoint advances the recorded checkpoint LSN and a restart replays only the suffix after it', () => {
  const file = fresh('ckpt');
  const db = Database.open(file);
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  db.exec("INSERT INTO t VALUES (2, 'two')");
  const before = db.checkpointLsn;
  const ckpt = db.checkpoint();
  assert.ok(ckpt > before, 'checkpoint lsn advanced');
  assert.equal(db.checkpointLsn, ckpt);
  // a later write must be replayed on restart: it is after the checkpoint
  db.exec("INSERT INTO t VALUES (3, 'three')");
  const rowsBefore = db.query('SELECT * FROM t').map((r) => r.id);
  db.close();
  const reopened = Database.open(file);
  assert.equal(reopened.checkpointLsn, ckpt);
  assert.deepEqual(reopened.query('SELECT * FROM t').map((r) => r.id), rowsBefore);
  assert.deepEqual(reopened.query('SELECT * FROM t').map((r) => r.id), [1, 2, 3]);
  // the WAL on disk holds only the suffix after the checkpoint
  const wal = readFileSync(walPath(reopened), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(wal.length >= 1);
  assert.ok(wal.every((r) => r.lsn > ckpt), 'no pre-checkpoint record remains in the segment');
  assert.equal(wal[0].lsn, ckpt + 1);
  reopened.close();
});

test('slice 3: the truncated prefix is gone from the segment file (byte size drops)', () => {
  const file = fresh('size');
  const db = Database.open(file);
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  for (let i = 1; i <= 5; i++) db.exec(`INSERT INTO t VALUES (${i}, 'row-${i}-padding')`);
  const beforeSize = statSync(walPath(db)).size;
  const dropped = db.checkpoint();
  const afterSize = statSync(walPath(db)).size;
  assert.ok(dropped >= 5);
  assert.ok(afterSize < beforeSize, `wal size dropped: ${beforeSize} -> ${afterSize}`);
  assert.equal(afterSize, 0, 'fully checkpointed: segment is empty');
  assert.deepEqual(db.query('SELECT * FROM t').map((r) => r.id), [1, 2, 3, 4, 5]);
  db.close();
  // the row set survives a restart from heap + empty WAL
  const again = Database.open(file);
  assert.deepEqual(again.query('SELECT * FROM t').map((r) => r.id), [1, 2, 3, 4, 5]);
  again.close();
});

test('slice 3: a crash mid-sequence recovers the same row set as a clean run', () => {
  const fileA = fresh('clean');
  const fileB = fresh('crash');
  const seq = [
    'CREATE TABLE t (id INT PRIMARY KEY, v TEXT)',
    "INSERT INTO t VALUES (1, 'a')",
    "INSERT INTO t VALUES (2, 'b')",
    "UPDATE t SET v = 'b2' WHERE id = 2",
    'DELETE FROM t WHERE id = 1',
    "INSERT INTO t VALUES (3, 'c')",
  ];
  const a = Database.open(fileA);
  for (const s of seq) a.exec(s);
  const cleanRows = a.query('SELECT * FROM t');
  a.close();

  const b = Database.open(fileB);
  for (let i = 0; i < seq.length - 1; i++) b.exec(seq[i]);
  b.checkpoint(); // checkpoint mid-sequence, then one more write, then crash
  b.exec(seq[seq.length - 1]);
  const crashed = b.crash();
  const crashRows = crashed.query('SELECT * FROM t');
  assert.deepEqual(crashRows, cleanRows);
  assert.deepEqual(crashRows.map((r) => r.id), [2, 3]);
  assert.equal(crashRows.find((r) => r.id === 2).v, 'b2');
  // and a further clean restart agrees
  crashed.close();
  const reopened = Database.open(fileB);
  assert.deepEqual(reopened.query('SELECT * FROM t'), cleanRows);
  reopened.close();
});

test('slice 3: replaying a fully-checkpointed WAL yields zero ops and does not duplicate rows', () => {
  const file = fresh('zero');
  const db = Database.open(file);
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  db.exec("INSERT INTO t VALUES (2, 'two')");
  const ops = db.checkpoint(); // create + 2 inserts = 3 records folded in
  assert.equal(ops, 3);
  const ckpt = db.checkpointLsn;
  const rows = db.query('SELECT * FROM t');
  db.close();
  // WAL is empty, so a restart applies zero ops
  const again = Database.open(file);
  assert.equal(again.checkpointLsn, ckpt);
  assert.equal(readFileSync(walPath(again), 'utf8').split('\n').filter(Boolean).length, 0);
  assert.deepEqual(again.query('SELECT * FROM t'), rows);
  assert.equal(again.query('SELECT * FROM t').length, 2, 'no duplicated rows');
  // replaying the same (empty) segment a second time still yields the same rows
  again.close();
  const third = Database.open(file);
  assert.equal(third.query('SELECT * FROM t').length, 2);
  assert.deepEqual(third.query('SELECT * FROM t'), rows);
  third.close();
});

test('slice 3: an open snapshot older than the checkpoint keeps its versions readable', () => {
  const db = Database.open(fresh('snapckpt'));
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
  db.exec("INSERT INTO t VALUES (1, 'one')");
  const s = db.snapshot(); // sees 'one'
  db.exec("UPDATE t SET v = 'two' WHERE id = 1");
  const ckpt = db.checkpoint();
  assert.ok(ckpt > 0);
  // the old version is still on disk and still visible to the open snapshot
  assert.deepEqual(s.query('SELECT * FROM t'), [{ id: 1, v: 'one' }]);
  assert.deepEqual(db.query('SELECT * FROM t'), [{ id: 1, v: 'two' }]);
  const chain = db.versions('t', 1);
  assert.equal(chain.length, 2);
  assert.equal(chain[0].values.v, 'one');
  // a restart still has both versions (the checkpoint must not drop them)
  const rows = db.query('SELECT * FROM t');
  db.close();
  const again = Database.open(db.file);
  assert.equal(again.versions('t', 1).length, 2);
  assert.deepEqual(again.query('SELECT * FROM t'), rows);
  again.close();
});
