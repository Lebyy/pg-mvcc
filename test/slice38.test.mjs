import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/index.js';

const fresh = (name) => join(mkdtempSync(join(tmpdir(), 'pgmvcc38-')), name + '.db');

function seed(db, rows = 50) {
  db.exec('CREATE TABLE t (id INT PRIMARY KEY, g INT, n INT)');
  const tx = db.transaction();
  for (let i = 1; i <= rows; i++) tx.exec(`INSERT INTO t VALUES (${i}, ${i % 10}, ${i})`);
  tx.commit();
}

// the heap oracle: a plain row read takes the seq scan and its visibility rules
const heapRows = (db, where = '') => db.query(`SELECT id FROM t ${where}`).length;

test('slice 38: a composite index (g, n) does not answer a COUNT(*) whose predicate is only on the trailing column n', () => {
  const db = Database.open(fresh('trailing'));
  seed(db, 50);
  db.exec('CREATE INDEX ON t (g, n)');
  // n = 5 matches exactly one row (id 5); the composite range needs a bound
  // on the LEADING column g, so n alone must not take the index-only path.
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE n = 5').plan, 'seq');
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE n = 5'), [{ c: 1 }]);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE n = 5')[0].c, heapRows(db, 'WHERE n = 5'));
  // the leading column still works
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 3').plan, 'index-only');
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 3'), [{ c: 5 }]);
  db.close();
});

test('slice 38: a composite index (g, n) does not answer a COUNT(*) whose predicate is only on the trailing column when both columns appear', () => {
  const db = Database.open(fresh('trailing2'));
  seed(db, 50);
  db.exec('CREATE INDEX ON t (g, n)');
  // n = 5 AND g = 5 matches (id 5 has g = 5); n = 5 alone matches (id 5)
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 5 AND n = 5'), [{ c: 1 }]);
  // g = 5 AND n = 15 -> id 15 (g = 5)
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 5 AND n = 15'), [{ c: 1 }]);
  // and the heap agrees for both
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 5 AND n = 5')[0].c, heapRows(db, 'WHERE g = 5 AND n = 5'));
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 5 AND n = 15')[0].c, heapRows(db, 'WHERE g = 5 AND n = 15'));
  db.close();
});

test('slice 38: a single-column secondary index keeps its slice-37 behaviour (g = 3 counts from the index)', () => {
  const db = Database.open(fresh('single'));
  seed(db, 50);
  db.exec('CREATE INDEX ON t (g)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 3').plan, 'index-only');
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 3'), [{ c: 5 }]);
  // an unindexed column still falls back to the heap
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE n = 5').plan, 'seq');
  assert.deepEqual(db.query('SELECT COUNT(*) AS c FROM t WHERE n = 5'), [{ c: 1 }]);
  db.close();
});

test('slice 38: a delete-heavy churn does not over-count through dead version chains', () => {
  const db = Database.open(fresh('churn'));
  seed(db, 100);
  db.exec('CREATE INDEX ON t (g)');
  for (let i = 1; i <= 90; i++) db.exec(`DELETE FROM t WHERE id = ${i}`);
  for (let i = 91; i <= 100; i++) db.exec(`UPDATE t SET g = 2 WHERE id = ${i}`);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, heapRows(db));
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, 10);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 2')[0].c, heapRows(db, 'WHERE g = 2'));
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 2')[0].c, 10);
  // delete everything: the count is zero, not the dead chain length
  for (let i = 91; i <= 100; i++) db.exec(`DELETE FROM t WHERE id = ${i}`);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t')[0].c, 0);
  assert.equal(db.query('SELECT COUNT(*) AS c FROM t WHERE g = 2')[0].c, 0);
  db.close();
});

test('slice 38: the composite-index count agrees with the heap for every WHERE shape it accepts', () => {
  const db = Database.open(fresh('shapes'));
  seed(db, 60);
  db.exec('CREATE INDEX ON t (g, n)');
  for (const w of ['g = 3', 'g = 3 AND n = 33', 'g >= 3', 'g = 3 AND n >= 30', 'g != 3']) {
    const q = `SELECT COUNT(*) AS c FROM t WHERE ${w}`;
    const r = `SELECT id FROM t WHERE ${w}`;
    assert.equal(db.query(q)[0].c, db.query(r).length, `count agrees with the heap for WHERE ${w}`);
  }
  db.close();
});

test('slice 38: every prior plan value is unchanged by name', () => {
  const db = Database.open(fresh('priors'));
  seed(db, 60);
  db.exec('CREATE INDEX ON t (g, n)');
  assert.equal(db.explain('SELECT COUNT(*) FROM t').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 3').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE n = 3').plan, 'seq');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 3 AND n = 33').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(*) FROM t WHERE g = 3 AND n = 33').plan, 'index-only');
  assert.equal(db.explain('SELECT COUNT(g) FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT SUM(n) FROM t').plan, 'seq');
  assert.equal(db.explain('SELECT g, COUNT(*) FROM t GROUP BY g').plan, 'seq');
  assert.equal(db.explain('SELECT * FROM t WHERE id = 5').plan, 'index');
  db.close();
});
