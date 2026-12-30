// The "bad" demo: forms the SQL surface deliberately does not accept, and the
// named error each one raises. Every line here is a rejection, so this demo
// exits 1 — it is the negative half of the demo pair (demo.mjs exits 0).
// If a form below stops throwing, the engine grew a feature and this script
// exits 0 so CI notices.
import { Database } from './src/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pg-mvcc-bad-'));
const db = Database.open(join(dir, 'bad.db'));
db.exec('CREATE TABLE people (id INT PRIMARY KEY, dept TEXT, name TEXT, salary INT)');
db.exec("INSERT INTO people VALUES (1, 'eng', 'Ada', 100)");
db.exec("INSERT INTO people VALUES (2, 'eng', 'ada', 120)");
db.exec('CREATE TABLE dept (id INT PRIMARY KEY, name TEXT)');
db.exec("INSERT INTO dept VALUES (1, 'eng')");

const bad = [
  // a projected column that is not grouped and not aggregated
  ['SELECT name, COUNT(*) AS n FROM people GROUP BY LOWER(name)', /must appear in GROUP BY/],
  // an ordinal that names an aggregate, not a column or expression
  ['SELECT COUNT(*) AS n, dept FROM people GROUP BY 1', /GROUP BY ordinal must name a projected column or expression: 1/],
  // a HAVING branch that is not an aggregate comparison
  ["SELECT dept, COUNT(*) AS n FROM people GROUP BY dept HAVING COUNT(*) > 1 OR dept = 'eng'", /HAVING needs an aggregate comparison/],
  // join and SQL forms still out of scope
  ['SELECT COUNT(*) AS n FROM dept d CROSS JOIN people p ON p.dept_id = d.id', /only INNER, LEFT, RIGHT or FULL JOIN are supported: CROSS JOIN/],
  ['SELECT COUNT(*) AS n FROM dept d LEFT JOIN people p USING (dept_id)', /USING is not supported/],
  ['SELECT COUNT(DISTINCT dept) AS n FROM people', /COUNT\(DISTINCT \.\.\.\) is not supported/],
  ['SELECT dept, COUNT(*) OVER () AS n FROM people', /window functions are not supported/],
  ['SELECT dept, COUNT(*) AS n FROM people GROUP BY 1 ORDER BY 1', /ORDER BY ordinal is not supported: 1/],
];

let rejected = 0;
for (const [sql, expected] of bad) {
  try {
    db.query(sql);
    console.log('NOT REJECTED :', sql);
  } catch (err) {
    const ok = expected.test(err.message);
    if (ok) rejected++;
    console.log(`${ok ? 'rejected' : 'WRONG ERROR'} : ${sql}`);
    console.log(`  -> ${err.message}`);
  }
}

db.close();
rmSync(dir, { recursive: true, force: true });

console.log(`${rejected}/${bad.length} forms rejected with the named error`);
// exit 1 when every form was rejected as expected (the negative demo), 0 otherwise
process.exit(rejected === bad.length ? 1 : 0);
