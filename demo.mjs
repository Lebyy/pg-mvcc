// One-command demo: two snapshots see different versions of one row, the
// version chain shows both, and a crash keeps only what committed.
import { Database } from './src/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pg-mvcc-demo-'));
const file = join(dir, 'demo.db');

const db = Database.open(file);
db.exec('CREATE TABLE accounts (id INT PRIMARY KEY, name TEXT, balance INT)');
db.exec("INSERT INTO accounts VALUES (1, 'ada', 100)");

const before = db.snapshot();
db.exec('UPDATE accounts SET balance = 60 WHERE id = 1');
const after = db.snapshot();

console.log('snapshot before update :', JSON.stringify(before.query('SELECT * FROM accounts')));
console.log('snapshot after  update :', JSON.stringify(after.query('SELECT * FROM accounts')));
console.log('version chain for id 1 :');
for (const v of db.versions('accounts', 1)) {
  console.log(`  xmin=${v.xmin} xmax=${v.xmax} ${JSON.stringify(v.values)}`);
}

const tx = db.transaction();
tx.exec("INSERT INTO accounts VALUES (2, 'grace', 50)");
const crashed = db.crash(); // process killed before tx.commit()
console.log('after crash            :', JSON.stringify(crashed.query('SELECT * FROM accounts')));
crashed.close();
rmSync(dir, { recursive: true, force: true });
