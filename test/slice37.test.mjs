import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc37-')), name + '.db');

function big(db, rows = 200) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT)');
  const tx = db.transaction();
  for (let i = 1; i <= rows; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 10}, ${i})`);
  tx.commit();
  db.exec('CREATE INDEX ON t (g)');
}

test('slice 37: COUNT(*) over the whole table counts from the primary-key index, no heap scan', () => {
  const db = Database.open(fresh('all'));
  big(db, 200);
  const before = db.heapRowsScanned;
  assert.deepEqual(db.query('SELECT COUNT(*) FROM t'), [{ count: 200 }]);
  assert.equal(db.heapRowsScanned - before, 0, 'no heap row was scanned for the count');
  assert.equal(db.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  db.close();
});

test('slice 37: COUNT(*) with a primary-key predicate counts from the index range', () => {
  const db = Database.open(fresh('pk'));
  big(db, 200);
  const before = db.heapRowsScanned;
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE id >= 10 AND id <= 19'), [{ c: 10 }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE id = 7'), [{ c: 1 }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE id > 190'), [{ c: 10 }]);
  assert.equal(db.heapRowsScanned - before, 0, 'no heap row was scanned for the range counts');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE id >= 10 AND id <= 19').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE id = 7').plan, 'index-only');
  db.close();
});

test('slice 37: COUNT(*) with a predicate on an indexed column counts from the secondary index', () => {
  const db = Database.open(fresh('sec'));
  big(db, 300);
  const before = db.heapRowsScanned;
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 7'), [{ c: 30 }]);
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE g >= 8'), [{ c: 60 }]);
  assert.equal(db.heapRowsScanned - before, 0, 'no heap row was scanned for the secondary-index counts');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 7').plan, 'index-only');
  db.close();
});

test('slice 37: the index-only count follows the same visibility as the heap (updates, deletes, in-flight)', () => {
  const db = Database.open(fresh('mvcc'));
  big(db, 60);
  // the heap oracle: a plain row read takes the seq scan and its visibility rules
  const heapCount = () => db.query('SELECT id FROM t').length;
  db.exec('UPDATE t SET g = 1 WHERE id = 4'); // moves the key; old version stays in the old chain
  db.exec('DELETE FROM t WHERE id = 5');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, 59); // 60 inserted - 1 deleted
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 1')[0].c, 7); // 6 original + id 4
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, heapCount());
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 1')[0].c, db.query('SELECT id FROM t WHERE g = 1').length);
  // an in-flight insert is not visible to the count, exactly as on the heap
  const tx = db.transaction();
  tx.exec('INSERT INTO t VALUES (61, 1, 61)');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, 59);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 1')[0].c, 7);
  tx.commit();
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, 60);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 1')[0].c, 8);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, heapCount());
  // a superseded version in the same key chain is counted once, not twice
  db.exec('UPDATE t SET n = 99 WHERE id = 61');
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, 60);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 1')[0].c, 8);
  db.close();
});

test('slice 37: every other aggregate shape keeps its plan by name', () => {
  const db = Database.open(fresh('shapes'));
  big(db, 100);
  assert.equal(db.explain('SELECT g, COUNT(*) FROM t GROUP BY g').plan, 'seq');
  assert.equal(db.explain('SELECT COUNT(*) FROM t GROUP BY g').plan, 'seq');
  assert.equal(db.explain('SELECT COUNT(g) FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT SUM(n) FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE n = 3').plan, 'seq');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 1 AND n = 21').plan, 'secondary-index');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 1 AND g < 5').plan, 'index-only');
  assert.equal(db.explain('SELECT * FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t WHERE id = 5').plan, 'index');
  assert.equal(db.explain('SELECT * FROM t WHERE g = 5').plan, 'secondary-index');
  // the counts themselves still agree with the heap
  assert.equal(db.query('SELECT COUNT(g) FROM t')[0].count, 100);
  assert.equal(db.query('SELECT COUNT(*) FROM t WHERE n = 3')[0].count, 1);
  assert.equal(db.query('SELECT COUNT(*) FROM t WHERE g = 1 AND n = 21')[0].count, 1);
  db.close();
});

test('slice 37: a reopened index counts without a heap scan and reports the keys it read', () => {
  const file = fresh('reopen');
  const db = Database.open(file);
  big(db, 200);
  db.close();
  const again = Database.open(file);
  const st0 = again.indexStats('t');
  const before = again.heapRowsScanned;
  assert.equal(again.query('SELECT COUNT(*) FROM t')[0].count, 200);
  assert.equal(again.heapRowsScanned - before, 0);
  assert.equal(again.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  const st1 = again.indexStats('t');
  assert.equal(st1.source, 'disk', 'the count used the persisted index image');
  assert.equal(st1.rebuiltFromHeap, 0);
  assert.ok(st1.keyReads - st0.keyReads >= 200, `expected the count to walk the keys, read ${st1.keyReads - st0.keyReads}`);
  again.close();
});
