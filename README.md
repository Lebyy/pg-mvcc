<div align="center">

<img src="assets/banner.svg" alt="pg-mvcc: a Postgres-flavoured SQL engine in Node.js with MVCC, a write-ahead log and crash recovery" width="100%" />

### 🐘 A SQL engine whose insides you can actually look at

A small **Postgres-flavoured storage engine** in plain Node.js: heap pages, tuple headers with `xmin`/`xmax`, snapshot isolation, first-committer-wins write conflicts, a **write-ahead log**, and a `crash()` hook that keeps committed rows and drops uncommitted ones. Zero runtime dependencies.

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Runtime dependencies](https://img.shields.io/badge/runtime_dependencies-0-3B82F6?style=for-the-badge)](#-how-it-works)
[![Tests](https://img.shields.io/badge/tests-81_passing-22D3A6?style=for-the-badge)](#-tests)
[![License](https://img.shields.io/badge/license-MIT-22C55E?style=for-the-badge)](LICENSE)
[![Status](https://img.shields.io/badge/status-slice_15-FBBF24?style=for-the-badge)](#-scope-and-limits)

[**Demo**](#-the-one-command-demo) · [**API**](#-api) · [**How it works**](#-how-it-works) · [**Limits**](#-scope-and-limits)

</div>

---

## ✨ Why this exists

For running SQL in JS the prior art is huge: **pg-mem** (~3.75M npm downloads/month, 2,376★, a query-level Postgres emulator) and **@electric-sql/pglite** (~202M dl/mo, 16,488★, real Postgres compiled to WASM; numbers pulled 2026-12-26 from the npm downloads API and GitHub). Neither exposes the **storage engine**:

- `pg-mem` has no WAL, no disk, no crash recovery — it is a query-level emulator.
- `pglite` *is* Postgres, so its internals are Postgres, not inspectable JS, behind a multi-megabyte wasm binary.

`pg-mvcc` is the missing third thing: a **small engine whose version chains, snapshots and WAL replay are ordinary values you can print**. The claim is not SQL compatibility — it is **inspectable MVCC with a recovery test suite**. Honest label: a **subset**, slice 1 of a build (see [Limits](#-scope-and-limits)).

> Demand is **inferred** from prior-art scale, not observed. No user has asked for this yet; the validation notes are in the team repo (see `team/research/validation-gate-lua54-ts.md` §7, 2026-12-26).

## 🎬 The one-command demo

```bash
node demo.mjs
```

```text
snapshot before update : [{"id":1,"name":"ada","balance":100}]
snapshot after  update : [{"id":1,"name":"ada","balance":60}]
version chain for id 1 :
  xmin=2 xmax=3 {"id":1,"name":"ada","balance":100}
  xmin=3 xmax=0 {"id":1,"name":"ada","balance":60}
after crash            : [{"id":1,"name":"ada","balance":60}]
```

Two snapshots, same row, two different answers. The version chain is what the engine actually stores. The uncommitted `INSERT` of `grace` is gone after `crash()`.

## 📦 API

```js
import { Database } from './src/index.js';

const db = Database.open('/tmp/app.db');

db.exec('CREATE TABLE accounts (id INT PRIMARY KEY, name TEXT, balance INT)');
db.exec("INSERT INTO accounts VALUES (1, 'ada', 100)");

const before = db.snapshot();                    // pins the committed set + xid
db.exec('UPDATE accounts SET balance = 60 WHERE id = 1');
const after = db.snapshot();

before.query('SELECT * FROM accounts');          // [{ id: 1, name: 'ada', balance: 100 }]
after.query('SELECT * FROM accounts WHERE id = 1'); // [{ id: 1, name: 'ada', balance: 60 }]

db.versions('accounts', 1);                      // [{xmin, xmax, values}, ...] oldest first
db.query('SELECT * FROM accounts');              // one-shot read at the current xid

const tx = db.transaction();
tx.exec("INSERT INTO accounts VALUES (2, 'grace', 50)");
tx.commit();                                      // WAL append → fsync → heap + meta
// or: tx.rollback()

const recovered = db.crash();                     // kill the process; reopen from disk
recovered.query('SELECT * FROM accounts');
```

| Call | What it does |
|---|---|
| `Database.open(file)` | create/open a database directory (`file` + `.pgmvcc/`) |
| `db.exec(sql)` | autocommit statement(s) |
| `db.transaction()` | `tx.exec(sql)`, `tx.commit()` (throws `WRITE_CONFLICT`), `tx.rollback()` |
| `db.snapshot()` | a read view pinned at the current xid; `query(sql)` on it |
| `db.versions(table, pk)` | the version chain for one row, oldest first (`xmin`, `xmax`, `values`) |
| `db.explain(sql)` | `{plan: 'index' | 'secondary-index' | 'seq', column, order, join}` — which access path a `SELECT` takes, `order: 'sort'` when an `ORDER BY` will sort the fetched rows, `join: 'nested-loop'` and `joinKind: 'inner' | 'left'` for a two-table join (the plan reported is the left table's), `group: 'hash'` when the query groups |
| `db.exec('CREATE INDEX ON t (col)')` / `CREATE INDEX ON t (a, b)` | declares the one secondary index on one or more non-PK columns; maintained on commit and vacuum, persisted on flush |
| `db.indexPath(table[, col])` | path of the on-disk index page image (`index-<table>.pages`, or `index-<table>-<col>.pages`) |
| `db.indexStats(table[, col])` | `{source: 'disk' | 'rebuilt', keys, versions, pagesWritten, pagesTotal}` — where the index came from and how many data pages the last flush actually wrote |
| `Database.open(file, {recover: true})` | after a `HeapChecksumError`, rebuild `heap.pages` from the WAL instead of throwing |
| `db.vacuum()` | drop superseded versions no live snapshot can see; returns the count dropped (idempotent) |
| `db.oldestLiveXid()` | the xid below which vacuum never drops |
| `db.checkpoint()` | flush heap + meta, set `checkpointLsn = appliedLsn`, truncate `wal.log` to 0 bytes, fsync; returns the number of WAL records folded in |
| `db.checkpointLsn` | highest LSN whose records are durable in the heap; a restart replays only `lsn > checkpointLsn` |
| `db.crash()` | drop in-memory state, reopen from heap + WAL, return the new handle |
| `db.close()` | fsync and close the file handles |

SQL subset: `CREATE TABLE (INT|TEXT|BOOL, PRIMARY KEY)`, `INSERT ... VALUES`, `UPDATE ... SET ... WHERE col = lit`, `DELETE ... WHERE col = lit`, `SELECT * FROM ... [WHERE col <op> lit [AND ...]] [ORDER BY col [ASC|DESC], ...] [LIMIT n]` with `=`, `!=`, `<`, `<=`, `>`, `>=` and `AND` conjunctions, grouped `SELECT g, COUNT(*) AS c, SUM(n) AS s, MIN(n), MAX(n), AVG(n) FROM ... [WHERE ...] GROUP BY g [HAVING COUNT(*) > 1] [ORDER BY ...] [LIMIT n]` (aggregates without `GROUP BY` still return one row), and two-table `SELECT ... FROM a [AS] x [INNER|LEFT [OUTER]] JOIN b [AS] y ON x.col = y.col [WHERE ...] [GROUP BY x.col, ...] [HAVING COUNT(*) > 1] [ORDER BY out [ASC|DESC], ...] [LIMIT n]`, plus `BEGIN`-style transactions via `db.transaction()`. A predicate on the primary key uses the key index; anything else walks the heap (or the one secondary index). `db.query(sql)` returns row objects (joined rows carry qualified keys `x.col` / `y.col` (the alias when one is given, otherwise the table name)), or one scalar object such as `{count: 6}` for an aggregate.

## 🧠 How it works

<img src="assets/flow.svg" alt="Write path: transaction writes tuple versions, appends a WAL record and fsyncs, then flushes heap pages and metadata; a crash replays only committed WAL records" width="100%" />

- **Tuples, not rows.** Every write appends a tuple `{table, xmin, xmax, values}`. A tuple is visible to a snapshot with `xid` when `xmin` committed and `xmin < xid` and `xmax` is `0`, `>= xid`, or belongs to a transaction not yet committed at snapshot time. The newest visible version of a primary key is the row.
- **Snapshots capture the committed set.** A snapshot copies the set of committed xids at open, so a commit *after* it opens cannot leak into it — that is snapshot isolation, not "read the current list".
- **First-committer-wins.** Each write records the `xmin` of the version it was based on. At commit, if another committed transaction produced a newer version of that key, commit throws `WRITE_CONFLICT`.
- **WAL before heap.** Commit appends one framed JSON line per transaction — `{lsn, len, crc, payload: {xid, commit, ops}}`, where `len` is the payload byte length and `crc` is a CRC32 over the payload bytes — fsyncs it, then flushes heap pages and `meta.json`. A crash before the WAL fsync leaves nothing; a crash after leaves the whole transaction. Replay stops at the first incomplete, unparseable, wrong-length or CRC-failing frame (a torn tail from a crash mid-append) and truncates the segment back to the last whole frame, so the next append starts on a boundary. Identical ops produce identical WAL bytes (no timestamps, fixed key order).
- **Index pages (slice 5, reused by slice 7).** Each flush also rewrites `index-<table>.pages`: page 0 is a header (`format: pgmvcc-index-v1`, table, pk, `appliedLsn`, counts, sha256 of the data pages), then sorted key entries with their version chains, zero-padded to whole pages so identical ops give identical bytes. A reopen loads it when the digest and `appliedLsn` match; otherwise (corrupt, truncated, stale, missing) the index is rebuilt from the heap. Slice 7 writes the secondary index in the same shape (`index-<table>-<col>.pages`, header gains `key: <col>`), so it is loaded and rebuilt-on-mismatch by the same code, not a second format.
- **Heap page checksums (slice 9).** Every 4096-byte `heap.pages` page ends with an 8-hex-char CRC32 of the page body (the JSON is limited to `PAGE_SIZE - 8`). `open()` verifies each page and throws a named `HeapChecksumError` (`code: 'HEAP_CHECKSUM_MISMATCH'` with the page index, or `'HEAP_PAGE_TRUNCATED'` when the file is not a whole number of pages). `Database.open(file, {recover: true})` catches that error, empties the heap, replays the whole WAL from LSN 0 and writes a clean checksummed image. A zero trailer means a page written before slice 9 and is accepted, then rewritten with a checksum on the next flush.
- **Incremental index page writes (slice 8).** A flush compares each new data page with the bytes already on disk and writes only the pages that changed; the header is always rewritten because it carries `appliedLsn` and the sha256 of the whole data region. `indexStats()` reports `pagesWritten` / `pagesTotal`, so a one-key change on a 3-page index writes 1 of 3, and an unchanged index writes 0. A missing, short, or over-long file makes every page dirty, and the digest + `appliedLsn` checks in `_loadIndex` are untouched, so a partial write is still detected as stale and rebuilt from the heap.
- **JOIN with GROUP BY and aggregates (slice 15).** A two-table join can now be grouped: `SELECT d.name AS team, COUNT(*) AS n, SUM(e.salary) AS total FROM emp e JOIN dept d ON e.dept_id = d.id GROUP BY d.name HAVING COUNT(*) > 1 ORDER BY n DESC LIMIT 5`. `GROUP BY` takes plain **qualified or unambiguous unqualified column names** from either side; groups are formed by a **hash map over the joined rows** (keyed by the group columns, sorted by key ascending with NULLs last, the same as slice 12) and aggregated with `COUNT(*)`, `COUNT(col)`, `SUM`, `MIN`, `MAX`, `AVG` — no `DISTINCT`. `COUNT(*)` counts joined rows, the others ignore NULLs, `SUM`/`AVG` require numbers, `AVG` is always a float, and an empty join with no `GROUP BY` still returns one row (`COUNT` 0, the rest NULL). A **LEFT JOIN composes with grouping**: an unmatched left row is one joined row whose right side is NULL, so `COUNT(*)` counts it while `COUNT(right.col)` is 0 and `SUM`/`AVG` of a right column skip it — `dept d LEFT JOIN emp e ... GROUP BY d.name` reports the empty department with `COUNT(*) = 1` and `COUNT(e.id) = 0`. `HAVING` compares an aggregate (projected or not) or an **aggregate alias from the select list** with one literal, `AND` only. `ORDER BY` takes output names or aliases (or a projected qualified group column) with `ASC`/`DESC`; `LIMIT` applies after the sort. `explain()` adds `group: 'hash'`. Named rejections: `GROUP BY` expression or ordinal (`GROUP BY expression is not supported`, `GROUP BY ordinal is not supported: 1`), a bare column not in `GROUP BY` (`column e.name must appear in GROUP BY or be inside an aggregate`), `SELECT *` with `GROUP BY`, `HAVING` with an alias that is not a projected aggregate (`HAVING needs an aggregate comparison, or an aggregate alias from the select list: nope`), `ORDER BY` ordinal or `NULLS FIRST|LAST`, and a multi-predicate `ON` (`only one equality ON predicate is supported`), plus the slice 14 join rejections.
- **Table aliases and LEFT JOIN (slice 14).** `FROM emp [AS] e [INNER|LEFT [OUTER]] JOIN dept [AS] d ON e.dept_id = d.id` gives each table a short name that is used everywhere a qualifier is accepted — `SELECT`, `WHERE`, `ORDER BY`, `ON` and the `SELECT *` output keys. An alias **replaces** the table name as the qualifier: with `FROM emp e` the name `emp` is no longer a qualifier (`unknown table qualifier: emp`). `LEFT JOIN` (same as `LEFT OUTER JOIN`) is the existing **nested loop** with one extra rule: a left row that matches no right row is emitted once with **NULL for every right column**, including the join key; a NULL key never matches a right row, so an employee with no department keeps their row with NULL `d.*`. A right-side `WHERE` on a LEFT JOIN filters the joined rows, so a NULL-filled row fails it (it is not pushed into the right scan); a left-side `WHERE` still filters the left rows first. Matched rows and `INNER JOIN` rows are unchanged. `explain()` reports the left table's access path plus `join: 'nested-loop'` and `joinKind: 'inner'` or `'left'`. Rejected with named errors: `RIGHT`/`FULL`/`CROSS JOIN` (`only INNER or LEFT JOIN are supported`), a non-equality `ON`, an `ON` that does not connect the two tables (`join must connect e and d`), a third table, `USING` (`USING is not supported`), a self-join (`self-join is not supported: emp`), the same alias on both tables (`duplicate table alias: e`), and a join with `GROUP BY` or aggregates.
- **INNER JOIN (slice 13).** `SELECT ... FROM a [INNER] JOIN b ON a.col = b.col [WHERE ...] [ORDER BY ...] [LIMIT n]` joins two tables on one equality. Each side is read with its own snapshot-visible rows and its own `WHERE` predicates, then a **nested loop** over the left rows compares the join keys; a NULL key never matches. `SELECT *` returns the left table's columns then the right's, all qualified (`a.col`, `b.col`); a qualified name resolves against its table, an unqualified name resolves only when it exists in exactly one of the two tables, and a name in both is `ambiguous column: <name>`. A join key must be one column from each table. `ORDER BY` accepts qualified or unambiguous unqualified names and keeps the slice 11/12 ordering rules (NULLs last for ASC, first for DESC, full in-memory sort); `LIMIT` applies after the sort. `explain()` reports the left table's access path plus `join: 'nested-loop'`. Rejected with named errors: `LEFT`/`RIGHT`/`FULL`/`CROSS JOIN` (`only INNER JOIN is supported` at slice 13; from slice 14 `LEFT` is supported and the others say `only INNER or LEFT JOIN are supported`), a non-equality `ON` (`only equality joins are supported`), a third table (`only a two-table JOIN is supported`), and a join with `GROUP BY` or aggregates (`JOIN with GROUP BY or aggregates is not supported`).
- **GROUP BY, HAVING and multi-column ORDER BY (slice 12).** `GROUP BY` takes one or more columns; groups are ordered by their key ascending with NULLs last, and a projected column must either be a group column or inside an aggregate. `COUNT(*)`, `COUNT(col)`, `SUM(col)`, `MIN(col)`, `MAX(col)`, `AVG(col)` are allowed, each with an optional `AS` alias (default output key: the column name, or the lower-cased function name). `COUNT(*)` counts rows; the others ignore NULLs; `SUM` and `AVG` require a numeric column; **`AVG` is always a float** (`155 / 9` stays `17.222...`, never truncated) and an empty set gives `COUNT` 0 and `null` for the rest. `HAVING` filters groups on an aggregate comparison (`HAVING COUNT(*) > 1 AND SUM(n) > 50`), and the aggregate does not have to be projected. `ORDER BY` accepts several columns, each with its own `ASC`/`DESC` (NULLs last for ASC, first for DESC; final tie-break is the primary key ascending for plain rows, and stable group order for grouped rows); `LIMIT` applies after the sort. **The sort is still a full in-memory sort of the already-computed rows — no index-ordered merge, no top-N heap**; an indexed `WHERE` still plans `index`/`secondary-index`. **No `JOIN`** yet.
- **ORDER BY + aggregates (slice 11).** `SELECT * FROM t [WHERE ...] [ORDER BY <col> [ASC|DESC]] [LIMIT n]` filters first, then sorts the surviving rows, then applies the limit. **NULLs sort last for ASC and first for DESC** (DESC negates the same comparison, so the position flips); ties break on the primary key ascending. **ORDER BY is a full in-memory sort of the rows the plan already returned** — an indexed predicate still plans `secondary-index` and `explain()` reports `order: 'sort'`, but the index narrows *which* rows are read, not *how* they are ordered (no index-ordered merge, no top-N heap). `COUNT(*)`, `COUNT(col)`, `SUM(col)`, `MIN(col)`, `MAX(col)` are accepted in a GROUP-BY-less form only, over the same snapshot-visible rows: `COUNT(*)` counts rows, the others ignore NULLs, `SUM` requires a numeric column, an empty set gives `COUNT` 0 and `null` for the rest, and the result is one row with one key named after the function. Comparisons with NULL are unknown (a NULL never matches `=`, `>`, etc.). **GROUP BY, JOIN and HAVING are not implemented** — they are slice 12.
- **Composite secondary index (slice 10).** `CREATE INDEX ON t (a, b)` indexes several columns as one lexicographic key (element-wise comparison in column order, shorter prefix before a longer key). A lookup that bounds the leading column plans as `secondary-index`: equality on every column, equality on the leading columns plus a range on the next (`a = 'beta' AND b > 1`), or a prefix-only lookup on the leading column (`a > 'beta'`). A predicate on a trailing column alone (`b = 2`) stays `seq`, and the same snapshot visibility and newest-visible-version rule apply, so each row appears once. The image is `index-<table>-a,b.pages` with the same `pgmvcc-index-v1` header (the `key` field is the column list) + sha256 + `appliedLsn`, so the existing rebuild-on-mismatch path is unchanged. A single-column index still uses its own file and path.
- **Secondary indexes (slice 7).** `CREATE INDEX ON t (v)` declares one index on a non-PK column (stored in `meta.json` so it survives reopen and WAL replay). A bounded predicate on that column plans as `secondary-index` instead of `seq`; the scan still filters every candidate version with the same snapshot visibility and newest-visible-version rule as the heap scan, so old snapshots, tombstones and multi-version keys behave identically to a heap scan.
- **Idempotent replay.** On open, records with `lsn <= appliedLsn` are skipped, and an insert/update whose `(xid, values)` is already on the heap is not applied twice — so a crash between the heap flush and the meta write cannot duplicate a row.

## 🧪 Tests

```bash
npm test        # node --test test/*.test.mjs → 10 passing
```

| Test | What it pins |
|---|---|
| `slice 1: a snapshot opened before a commit does not see it` | snapshot isolation across a later commit; `WHERE` returns the right row |
| `slice 1: two snapshots see different versions of the same row, and the version chain has both` | two visible versions; `xmin`/`xmax` shape of the chain |
| `slice 1: first-committer-wins — a concurrent update to the same row is a write conflict` | `t2.commit()` throws `WRITE_CONFLICT`; `t1`'s value survives |
| `slice 1: rollback leaves no row behind` | uncommitted insert is gone |
| `slice 1: crash mid-transaction recovers committed rows and drops uncommitted ones` | crash recovery + idempotent reopen |
| `slice 2: a row deleted while a snapshot is open stays visible to that snapshot` | `DELETE` sets `xmax`; open snapshot keeps the row |
| `slice 2: GC drops only versions below the oldest live snapshot` | `vacuum()` = 0 while a snapshot pins the old version, 1 after it closes |
| `slice 2: re-running vacuum is idempotent` | second `vacuum()` returns 0 and the chain is byte-identical |
| `slice 2: a row created and deleted in the same transaction leaves no version` | net-zero txn leaves no tuple and no replayable insert |
| `slice 2: versions() after GC returns the surviving chain with the deleted version xmax set` | tombstone survives; superseded version dropped |
| `slice 3: checkpoint advances the recorded checkpoint LSN and a restart replays only the suffix after it` | `checkpointLsn` rises; post-checkpoint writes replay; WAL holds only `lsn > checkpointLsn` |
| `slice 3: the truncated prefix is gone from the segment file (byte size drops)` | `wal.log` shrinks from >0 bytes to 0 after a full checkpoint; rows survive a restart |
| `slice 3: a crash mid-sequence recovers the same row set as a clean run` | checkpoint in the middle, one more write, `crash()` → identical rows to a clean run |
| `slice 3: replaying a fully-checkpointed WAL yields zero ops and does not duplicate rows` | empty segment, `checkpointLsn` preserved, row count stable across two reopens |
| `slice 3: an open snapshot older than the checkpoint keeps its versions readable` | snapshot still sees the pre-update version after `checkpoint()` and after a restart |
| `slice 4: a range predicate on the primary key returns exactly the matching rows` | `=`, `<`, `<=`, `>`, `>=`, `AND`, and an empty range over the key index |
| `slice 4: an index scan applies the same snapshot visibility as the heap scan` | an old snapshot's range scan still sees pre-delete/pre-update rows; a new one sees committed state |
| `slice 4: an index scan returns no duplicate rows for a key with several versions` | 4-version key appears once, newest visible version; 5 keys appear once each |
| `slice 4: index results match a full heap scan across writes, vacuum, and a restart` | same key set after DELETE/UPDATE/INSERT, `vacuum()`, and reopen |
| `slice 4: explain() reports an index plan for an indexed column and a seq plan otherwise` | `index` for PK predicates, `seq` for non-PK or no `WHERE` |
| `slice 5: the index page image is written on flush and a reopen loads it without a rebuild` | `index-<table>.pages` exists, whole pages, reopen reports `source: 'disk'` and the right rows |
| `slice 5: the index page bytes are deterministic across two identical runs` | two fresh databases fed the same ops produce byte-identical index files |
| `slice 5: a corrupted index page is detected and the index is rebuilt from the heap` | flipped byte → `source: 'rebuilt'`, right rows, next flush writes a clean image again |
| `slice 5: a truncated index page falls back to a rebuild and still returns the right rows` | truncated and zero-length files → rebuild, correct rows, no crash |
| `slice 5: the persisted index reflects updates, deletes and vacuum after a reopen` | tombstones kept as entries until vacuum, `source: 'disk'`, rows match pre-close |
| `slice 6: WAL records are framed with LSN, byte length and a CRC32 over the payload` | every line carries `lsn`, `len`, `crc`; `len` equals the payload byte length and the CRC matches |
| `slice 6: the WAL bytes are deterministic across two identical runs` | two fresh databases fed the same ops produce byte-identical `wal.log` |
| `slice 6: a torn tail (half-written last record) is dropped on replay and the segment is truncated to the last valid frame` | valid frame applies, half frame dropped, segment trimmed to the last whole frame, next LSN continues without a gap |
| `slice 6: a corrupted payload is caught by the CRC and replay stops before it` | a payload value flipped without fixing the CRC is rejected and truncated away |
| `slice 6: opening a WAL-only suffix replays it without rewriting heap.pages` | after a checkpoint + one WAL-only insert, `open()` leaves `heap.pages` byte-identical |
| `slice 7: CREATE INDEX on a non-PK column makes explain() report secondary-index for that column` | `secondary-index` for the indexed column, `index` for the PK, `seq` for an unindexed column and no `WHERE` |
| `slice 7: a secondary-index scan returns exactly the matching rows (equality, range, empty)` | equality, `>`, `>= AND <=`, `<` and an empty key over the secondary index |
| `slice 7: a secondary-index scan applies the same snapshot visibility as the heap scan` | an old snapshot still sees pre-update/pre-delete rows; a new one sees committed state |
| `slice 7: a secondary-index scan returns no duplicate rows for a key with several versions` | 4 versions of one row under one secondary key appear once, newest visible version |
| `slice 7: the secondary index is persisted with the same page-image shape and rebuilt on mismatch` | `indexPath('t','v')` whole pages, byte-identical across runs, reopen `disk`, flipped byte → `rebuilt`, stale `appliedLsn` → rebuilt with the new value |
| `slice 8: a one-key change writes 1 data page out of N, not N of N` | `pagesWritten` / `pagesTotal` on a multi-page index; first write all pages, a one-row `UPDATE` writes 1 |
| `slice 8: untouched pages are byte-identical across an incremental flush` | page-by-page diff: only header + one data page change, reopen loads from disk with the new value |
| `slice 8: a flush with no index change writes zero data pages and keeps the file identical` | `checkpoint()` → `pagesWritten: 0` and the image is byte-for-byte unchanged |
| `slice 8: a truncated or partial index image is still detected and rebuilt from the heap` | dropped page and zero-filled page → `source: 'rebuilt'`, right rows; next flush writes a clean `disk` image |
| `slice 8: incremental flushes accumulate to the same image as a fresh full write` | 5 incremental updates produce a byte-identical image to the same final state written in one pass |
| `slice 9: a flipped byte in a heap page is detected at open with a named error` | one byte flipped → `HeapChecksumError`, `code: 'HEAP_CHECKSUM_MISMATCH'`, page index, message names `heap.pages` |
| `slice 9: open with recover:true rebuilds the heap from the WAL after a checksum failure` | corrupt page → `recover: true` → identical rows from the WAL, next write + reopen clean |
| `slice 9: a clean heap carries a valid CRC32 trailer on every page and reopens without error` | every page's last 8 bytes equal the CRC32 of its body; 200 rows reopen |
| `slice 9: a truncated checksum region is detected and rebuilt from the WAL` | file cut by 4 bytes → `HEAP_PAGE_TRUNCATED`, `recover: true` restores the rows |
| `slice 9: a page with a zeroed trailer (legacy image) still opens, and recovery survives an empty WAL` | pre-slice-9 zero trailers accepted; after `checkpoint()` a corrupted page still throws loudly |
| `slice 10: CREATE INDEX on two columns plans a full-prefix lookup as secondary-index` | `a = ... AND b = ...` → `secondary-index`; `b` alone or an unindexed column → `seq`; a second index still throws |
| `slice 10: composite index answers full-prefix equality, range on the trailing column and empty results` | equality, `b > 1`, `b <= 2`, empty result, prefix-only `a = ...` and `a > ...` |
| `slice 10: a composite scan applies snapshot visibility and returns each row once` | old snapshot sees pre-update/pre-delete rows, new snapshot sees committed state, multi-version key once |
| `slice 10: composite index order is lexicographic by column and the image persists with the same shape` | header `format`, `key: ['a','b']`, distinct keys count, byte-identical across two runs, reopen `disk` |
| `slice 10: composite index follows commit, vacuum and reopen, and a single-column index keeps its old path` | update + `vacuum()` + reopen still find the row; single-column `CREATE INDEX ON t (a)` still uses `index-t-a.pages` |
| `slice 11: ORDER BY ASC and DESC sort rows, with NULLs last for ASC and first for DESC` | ASC, DESC (exact reverse), default ASC, text and numeric columns, `ORDER BY ... LIMIT` |
| `slice 11: ORDER BY over an indexed column still plans the secondary index and sorts in memory` | `WHERE v >= ... ORDER BY v` stays `secondary-index` with `order: 'sort'`; no predicate → `seq` + sort; no ORDER BY → `order: null` |
| `slice 11: ORDER BY after WHERE with LIMIT applies filter, sort, then limit` | filter → sort → limit order; `LIMIT 0`, `LIMIT 99`; unknown column and negative LIMIT are errors |
| `slice 11: COUNT(*) / SUM / MIN / MAX return exact scalars, ignoring NULLs` | `COUNT(*)` 6 vs `COUNT(n)` 4, `SUM` 65, `MIN`/`MAX` for INT and TEXT, WHERE respected, empty set → `0`/`null`, `SUM` on TEXT throws |
| `slice 11: ordering and aggregates follow snapshot visibility and survive update/delete` | old snapshot keeps pre-update/pre-delete rows and sums; new snapshot sees the new value, no deleted row, one row per live key |
| `slice 12: GROUP BY one column computes COUNT/SUM/MIN/MAX/AVG per group` | groups ascending with NULL last; aliases and default names; `COUNT(*)` vs `COUNT(col)`; non-grouped column throws |
| `slice 12: AVG is a float, ignores NULLs, and an empty set is NULL` | `155/9` stays a float; even division is exact; all-NULL group → `null`; empty match → `0`/`null`; `AVG` on TEXT throws; grouped empty set → `[]` |
| `slice 12: HAVING filters groups on an aggregate, projected or not` | `HAVING COUNT(*) > 1`, `SUM(n) >= 48`, `AND` of two, unprojected `AVG`, bare column throws, HAVING without GROUP BY filters the single row |
| `slice 12: multi-column ORDER BY sorts by each column in its own direction` | `g ASC, n DESC`; `g DESC, n ASC`; `h DESC, n ASC LIMIT 3`; pk final tie-break; single-column form unchanged |
| `slice 12: grouped ORDER BY/LIMIT follows snapshot visibility and stays deterministic` | old vs new snapshot group sums; `c DESC, g ASC`; repeated runs equal; `LIMIT` after sort; `WHERE id = 1` still plans `index` |
| `slice 13: INNER JOIN matches on equality and returns qualified columns` | `emp JOIN dept ON emp.dept_id = dept.id` → 3 rows with `emp.*`/`dept.*` keys; `INNER` optional; symmetric `ON`; NULL and unmatched keys drop out |
| `slice 13: qualified and unqualified names resolve, and ambiguity is an error` | `AS` aliases; qualified output keys; unqualified unique column resolves; `ambiguous column: name`; unknown column and unknown qualifier errors |
| `slice 13: WHERE on either side filters before the join` | predicates on `dept`, on `emp`, unqualified unique, `AND` of both, no match → `[]`; WHERE ambiguity and unknown columns throw |
| `slice 13: ORDER BY over joined rows keeps NULLs last for ASC and first for DESC, then LIMIT` | `ORDER BY emp.note` ASC/DESC, `salary DESC`, `dept.id DESC`, `LIMIT 2`, `LIMIT 0`; ambiguous and unknown ORDER BY names throw |
| `slice 13: rejected join forms have named errors, and a join respects snapshot visibility` | LEFT/RIGHT/CROSS, non-equality `ON`, same-table `ON`, 3-way join, JOIN+GROUP BY, JOIN+aggregate all named; `explain().join`; old vs new snapshot join |
| `slice 14: aliases qualify both sides of a join and replace the table name` | `emp e JOIN dept d` → keys `e.*`/`d.*`; `AS` optional; `emp.name`/`dept.name`/`emp.dept_id` throw `unknown table qualifier`; projection aliases; `ambiguous column: name`; unique unqualified `salary` resolves |
| `slice 14: aliases resolve in SELECT, WHERE, ORDER BY and ON, and in a single-table query` | `e.name AS who` with `WHERE d.name = 'eng'`, `WHERE e.salary > 80`, `ORDER BY d.name, e.salary DESC`, reversed `ON d.id = e.dept_id`; alias in `FROM emp e` alone; `emp.name` rejected; `e.nope`/`d.nope` throw |
| `slice 14: LEFT JOIN keeps unmatched left rows with NULL right columns` | `emp e LEFT JOIN dept d` → 5 rows; `mira` (NULL key) and `ghost` (key 9) get `d.id: null, d.name: null`; matched rows unchanged; INNER still 3 |
| `slice 14: LEFT OUTER JOIN is the same, and an empty right side still yields the left row` | reversed `dept d LEFT JOIN emp e` keeps `empty` with all `e.*` null; `LEFT OUTER` equals `LEFT`; full right-side NULL-fill asserted |
| `slice 14: LEFT JOIN with WHERE on the left keeps NULL rows, WHERE on the right drops them` | left `e.salary >= 90`, `e.dept_id = 9`, `e.id = 4` keep NULL rows; right `d.name = 'ops'` drops them; `AND` of both; no match `[]` |
| `slice 14: LEFT JOIN keeps the slice 11/12 ordering rules and LIMIT applies after the sort` | `ORDER BY d.name` ASC NULLs last / DESC first; `e.salary DESC LIMIT 3`; `LIMIT 2`; `ORDER BY e.name DESC LIMIT 1`; unqualified `salary` |
| `slice 14: bad alias and join forms keep named errors` | RIGHT/FULL/CROSS, non-equality `ON`, `ON e.id = e.dept_id`, 3-way join, `USING`, self-join `emp a JOIN emp b`, duplicate alias, LEFT JOIN+GROUP BY, LEFT JOIN+aggregate |
| `slice 14: explain names the join kind, and a LEFT JOIN respects snapshot visibility` | `explain` `plan: 'index'`, `join: 'nested-loop'`, `joinKind: 'left'`/`'inner'`, `order: 'sort'`; old snapshot sees `ada/eng, grace/eng, linus/ops, mira/null, ghost/null`, new sees `ada/platform, linus/ops, mira/null, ghost/null` |
| `slice 15: GROUP BY a left-table column aggregates the joined rows` | `GROUP BY e.dept_id` with `COUNT(*)`/`SUM`/`MIN`/`MAX`/`AVG` over joined rows → `1: n 2, total 220, avg 110` and `2: n 1, total 90`; qualified output key; scalar `AVG` is `310/3` |
| `slice 15: GROUP BY right-table and multiple columns, groups ordered by key` | `GROUP BY d.name` and `d.name, e.dept_id`; INNER has no `empty` group; groups ordered by key ascending |
| `slice 15: aggregates over joined rows without GROUP BY return one row` | `COUNT(*)`, `COUNT(e.note)`, `SUM`, `MIN` over 3 joined rows; empty join → `{n: 0, total: null, avg: null, note: null}` |
| `slice 15: HAVING filters joined groups on an aggregate, projected or not` | `HAVING COUNT(*) > 1`, `SUM >= 100`, `AVG >= 95`, `AND`, `COUNT(e.note) > 0`, `MIN < 100`, no match `[]`; aggregate alias `HAVING n > 1`; unknown or plain-column alias throws |
| `slice 15: LEFT JOIN + GROUP BY NULL-fills the right side; COUNT(right.col) skips NULLs, COUNT(*) counts the row` | `dept d LEFT JOIN emp e` → `empty: n 1, people 0, total null, avg null`; `emp e LEFT JOIN dept d` → `ghost/mira: dept_rows 0, team null`; `HAVING COUNT(d.id) = 0` selects the unmatched |
| `slice 15: ORDER BY output names and aliases, LIMIT after the sort, ordinal and NULLS rejected` | `ORDER BY n DESC, team ASC`; `n ASC`; `team DESC`; `ORDER BY d.name DESC`; `LIMIT 1`/`LIMIT 0`; `ORDER BY 1` and `NULLS LAST` named errors; unknown column |
| `slice 15: bad grouped-join forms keep named errors` | `GROUP BY e.salary + 1` expression, `GROUP BY 1` ordinal, bare column not grouped, `SELECT *` with `GROUP BY`, unknown group/aggregate column, RIGHT/FULL/CROSS, self-join, 3-way, `USING`, non-equality `ON`, `ON ... AND ...`, bad HAVING alias |
| `slice 15: explain reports the group and join kind, and grouped joins respect snapshot visibility` | `explain` → `plan: 'index'`, `join: 'nested-loop'`, `joinKind: 'inner'`, `order: 'sort'`, `group: 'hash'`; LEFT variant `plan: 'seq'`, `joinKind: 'left'`; old snapshot `eng 2/220, ops 1/90`, new `ops 1/90, platform 1/100` |

## 🚧 Scope and limits

Honest list for **slice 15** — each of these is a real gap, not a TODO we claim is done:

- **Primary-key index exists (slice 4/5), with real gaps.** A sorted key map over the primary key answers `WHERE pk <op> lit [AND ...]` with `=`, `!=`, `<`, `<=`, `>`, `>=`; the index only narrows the keys visited, and each candidate version is still filtered by the same snapshot visibility and newest-visible-version rule as the heap scan, so an old snapshot never sees a dirty or too-new entry and a multi-version key is returned once. `explain()` reports `index` vs `seq`. Since slice 5 the map is **persisted** as `index-<table>.pages`: page 0 is a JSON header (format `pgmvcc-index-v1`, table, pk, `appliedLsn`, key/version counts, sha256 of the data pages), the data pages hold sorted key entries with version chains, and the bytes are **deterministic** for identical ops (no timestamps, stable key order, zero-padded pages). A reopen loads the image when the format, page count, digest and `appliedLsn` all match; a corrupted, truncated or stale file is detected and the index is **rebuilt from the heap** (`indexStats().source` says which). Since slice 8 the flush is **incremental** (`indexStats().pagesWritten`): only data pages whose bytes changed are written, the header is always rewritten. Still missing: the write is **not WAL-logged** (a crash mid-flush is caught by the digest and rebuilt, not replayed), it is a sorted map rather than a B-tree page, and `UPDATE`/`DELETE` still match a single equality predicate.
- **JOIN + GROUP BY exists (slice 15), with real gaps.** The join is still a **nested loop that re-scans the right side for every left row — O(left × right)**; **no hash join, no join ordering/planner, no index-driven join** (an index is only each side's own `WHERE` access path); **grouping is a hash map over the fully materialised joined rows — no streaming aggregate, no spill to disk, no partial aggregation**; `GROUP BY` takes plain column names only (**no expressions, no ordinals, no `GROUP BY` on an output alias**); `HAVING` compares one aggregate with one literal per predicate and only supports `AND` (no `OR`, no aggregate-to-aggregate); `COUNT(DISTINCT ...)` and `DISTINCT` are not supported; **`ORDER BY` is still a full in-memory sort of the grouped rows — no index-ordered merge, no top-N heap, so `LIMIT` does not stop the sort**; `ORDER BY` takes output names/aliases or a projected qualified group column (no expressions, no ordinals, no `NULLS FIRST|LAST`); **no outer join other than `LEFT`**; a LEFT JOIN + aggregate NULL-fills only the right side, so `COUNT(right.col)` is 0 for an unmatched row while `COUNT(*)` is 1; **a right-side `WHERE` on a LEFT JOIN is applied after the join and cannot be pushed down**; **no self-join, no 3-way join, no `USING`, one equality `ON` predicate only**; `SELECT *` with `GROUP BY` is not supported; a grouped join still scans the whole matching joined row set before grouping.
- **JOIN exists (slice 13–14), with real gaps.** Two tables only, one equality predicate only (`ON x.col = y.col`); **no `RIGHT`/`FULL`/`CROSS` join — `LEFT` is the only outer join**; **no self-join** (`emp a JOIN emp b` is rejected — both sides must be different tables), **no 3-way join, no non-equality or multi-predicate `ON`, no `USING`, no `ON` on an expression**; **no join with `GROUP BY`/`HAVING`/aggregates** in the same query; the join is a **nested loop over the left rows** — **no hash join, no join ordering/planner, no index-driven join** (an index is used only for each side's own `WHERE`, and the **right side is re-scanned for every left row**, so it is O(left × right)); **no join key on a composite or expression**; output column names are `x.col`/`y.col` only (alias when given); a `LEFT JOIN` fills **NULLs only for the right-side columns that are projected** — nothing is materialised for unprojected right columns, and the join itself only keeps the left row; **a `LEFT JOIN` cannot be the right side of another join** (no 3-way join) and **a right-side `WHERE` is applied after the join, so it cannot be pushed down**; `ORDER BY` after a join is still a **full in-memory sort** with the primary-key tie-break absent (stable nested-loop order for ties).
- **GROUP BY / HAVING / multi-column ORDER BY exist (slice 12), with real gaps.** `GROUP BY` takes plain column names only (no expressions, no `GROUP BY` on an alias); `SELECT *` with `GROUP BY` is not supported; a projected non-aggregate column must be a group column (no functional dependency on the primary key); `HAVING` compares one aggregate with one literal per predicate and only supports `AND` (no `OR`, no `NOT`, no aggregate-to-aggregate or column comparisons); the aggregate set is exactly `COUNT`/`SUM`/`MIN`/`MAX`/`AVG` (no `DISTINCT`, no `COUNT(DISTINCT col)`, no `STDDEV`); `AVG` is a JS float, not a decimal type; `ORDER BY` accepts plain output column names or aliases (no expressions, no ordinal positions, no `NULLS FIRST/LAST`), and **the sort is still a full in-memory sort of the computed rows — no index-ordered merge, no top-N heap, so `LIMIT` does not stop the sort**. **No `JOIN`** of any kind. A grouped query still scans (or index-scans) the whole matching row set before grouping — there is no hash aggregate pushdown.
- **ORDER BY and aggregates exist (slice 11), with real gaps.** One sort column, `ASC`/`DESC` only (no `NULLS FIRST/LAST`, no multi-column `ORDER BY`, no `ORDER BY` expression or alias); the sort is a **full in-memory sort of the already-fetched rows**, so an index narrows the read but does not supply the order (no index-ordered merge, no top-N heap, `LIMIT` does not stop the sort); ties break on the primary key ascending. Aggregates are **one function, no GROUP BY, no HAVING, no `ORDER BY` with an aggregate, no `DISTINCT`, no `AVG`**, one result row with one key; `COUNT(*)` counts rows while `COUNT(col)`/`SUM`/`MIN`/`MAX` ignore NULLs, an empty set returns `COUNT` 0 and `null` for the others, and `SUM` throws on a non-numeric column. Comparisons with NULL are unknown (a NULL row never matches a `WHERE` predicate), and there is no `IS NULL`/`IS NOT NULL`. **No joins** at all.
- **Secondary index exists (slice 7, composite since slice 10), with real gaps.** One index per table, on one or more non-PK columns (`CREATE INDEX ON t (col)` or `CREATE INDEX ON t (a, b)`); `explain()` reports `secondary-index` vs `seq`; the scan uses the same snapshot visibility and newest-visible-version rule as the heap scan; the image reuses the slice-5 page shape and is rebuilt when the digest or `appliedLsn` mismatches. Still missing: **one secondary index only** (a second `CREATE INDEX` throws, and a composite counts as the one index), **still a sorted map, not a B-tree**, **incremental page writes since slice 8 but not WAL-logged page writes**, **no unique enforcement**, **no joins, and ordering/aggregates are the slice 11 subset above**, a composite key is compared element-wise with a single-type comparator (mixed INT/TEXT columns compare as strings), and the declared index list is not itself a WAL-checked record beyond the `index` op.
- **`DELETE` + vacuum exist (slice 2)** — `DELETE` sets `xmax`; `vacuum()` drops superseded versions whose `xmax` is below the oldest live snapshot (0 while a snapshot is open, drops after it closes; idempotent; the newest version / tombstone always survives; a row created and deleted in one transaction leaves no version). Still missing: **no automatic vacuum** (the caller runs it), no free-space map, and `vacuum()` rewrites the whole heap file.
- **WAL checkpoint/truncate exists (slice 3), with real gaps.** `checkpoint()` flushes the heap + meta, records `checkpointLsn = appliedLsn`, truncates `wal.log` to 0 bytes and fsyncs; a restart replays only records with `lsn > checkpointLsn` (none once truncated), so replay is idempotent and yields zero ops on a fully-checkpointed log. Open snapshots are unaffected because the heap keeps every version. Still missing: **the caller must run `checkpoint()`** (no background checkpointer, no WAL size trigger), **no free-space map**, **the heap is rewritten in full** on checkpoint/vacuum, and the log is a single segment — no archives, no replication, and still **not wire-compatible** with Postgres.
- **Heap checksums exist (slice 9), with real gaps.** Every heap page has a CRC32 trailer, `open()` throws a named `HeapChecksumError` on a flipped byte or a non-whole-page file, and `open(file, {recover: true})` rebuilds the heap from the WAL. Still missing: **no `recover: true` on a checkpointed database** (the WAL is truncated, so a corrupt page after `checkpoint()` throws and the caller must rebuild from another copy), **no torn-page repair beyond the WAL**, the checksum is per page and not on the index image's header bytes, and recovery replays the whole segment (no partial-page repair, no backup blocks).
- **Framed, deterministic WAL exists (slice 6), with real gaps.** Each record is `{lsn, len, crc, payload}` with a CRC32 over the payload; replay stops at the first incomplete or CRC-failing frame and truncates the segment to the last whole frame; identical ops give identical bytes. Still missing: **no byte offset/segment file per LSN** (one flat segment), **no group commit or batched fsync**, **no checksum on the index header's own bytes beyond the sha256 it stores**, replay is still a full scan of the remaining segment, and the WAL is not wire-compatible with Postgres. Heap pages now carry a CRC32 trailer (slice 9).
- **One writer at a time in practice.** Write conflicts are detected at commit, but there is no lock manager, no serializable isolation, and no predicate locking.
- **No type coercion or constraint checks** beyond the three column types; a bad `INSERT` is a parse error, not a typed error.
- **`UPDATE`/`DELETE` match on one equality predicate only**; no `AND`/`OR`/ranges, no joins.
- **Heap pages are rewritten in full on every commit and on every vacuum** — fine for the fixtures here, not a real page manager with a free-space map.
- **A crash is simulated by closing the handles**, not by a separate process being killed; the WAL path is exercised on reopen, and the uncommitted tuple only ever lived in memory.
- **`close()` is not crash-safe** in the sense that a real `kill -9` would also drop the OS page cache; fsync is called, so the data on disk is what a replay would read.
- **Not Postgres.** `pg-mvcc` is a Postgres-*flavoured* model (tuple `xmin`/`xmax`, snapshot visibility) with a tiny SQL surface; it is not wire-compatible and does not speak the protocol.

## 🗺️ Roadmap

1. **slice 1 (done):** heap pages + tuple headers, snapshots, first-committer-wins, WAL + replay, `crash()`, SQL subset, 5 tests.
2. **slice 2 (done):** `DELETE` sets `xmax`; `vacuum()` GCs only versions below the oldest live snapshot, idempotent, tombstones survive, net-zero transactions leave no version; 10 tests.
3. **slice 3 (done):** `checkpoint()` flushes heap + meta, records `checkpointLsn`, truncates `wal.log`; restart replays only the suffix; crash mid-sequence matches a clean run; open snapshots keep their versions; 15 tests.
4. **slice 4 (done):** sorted primary-key index with range predicates (`=`, `<`, `<=`, `>`, `>=`, `AND`), snapshot visibility shared with the heap scan, `explain()`; 20 tests.
5. **slice 5 (done):** the index is persisted as a deterministic page image (`index-<table>.pages`, header + sha256 digest + `appliedLsn`), loaded on reopen, rebuilt from the heap on corruption/truncation/staleness; 25 tests.
6. **slice 6 (done):** framed, byte-deterministic WAL records (`lsn`, `len`, CRC32, payload); a torn tail or CRC failure is detected and truncated to the last whole frame; 30 tests.
7. **slice 7 (done):** `CREATE INDEX` on one non-PK column; `explain()` reports `secondary-index` vs `seq`; the index is maintained on commit/vacuum, persisted in the slice-5 page-image shape and rebuilt on mismatch; 35 tests.
8. **slice 8 (done):** incremental index page writes — only data pages whose bytes changed are written, header always; `indexStats().pagesWritten / pagesTotal`; partial images still rebuilt; 40 tests.
9. **slice 9 (done):** heap page CRC32 trailers, `HeapChecksumError` on a flipped byte or truncated page, `open(file, {recover: true})` rebuilds from the WAL; 45 tests.
10. **slice 10 (done):** composite (multi-column) secondary index — `CREATE INDEX ON t (a, b)`, lexicographic key order, full-prefix equality/range and prefix-only lookups, same page-image shape and rebuild path; 50 tests.
11. **slice 11 (done):** `ORDER BY <col> [ASC|DESC]` (NULLs last for ASC, first for DESC, ties on the primary key; full in-memory sort, `explain().order` reports `sort`), `LIMIT`, and GROUP-BY-less `COUNT(*)`/`COUNT(col)`/`SUM`/`MIN`/`MAX` scalars that ignore NULLs; 55 tests.
12. **slice 12 (done):** `GROUP BY` with `COUNT`/`SUM`/`MIN`/`MAX`/`AVG` (AVG always a float, empty set → `null`), `HAVING` on aggregate comparisons, multi-column `ORDER BY` with per-column direction; full in-memory sort, no index-ordered merge; 60 tests.
13. **slice 13 (done):** two-table `INNER JOIN` on one equality, qualified `a.col`/`b.col` output with unambiguous unqualified resolution, `WHERE` on either side, `ORDER BY`/`LIMIT`; nested-loop only; 65 tests.
14. **slice 14 (done):** table aliases (`FROM emp e`, `JOIN dept d`) used in SELECT/WHERE/ORDER BY/ON, `LEFT [OUTER] JOIN` with NULL fill for unmatched left rows, `explain().joinKind`, named rejections for RIGHT/FULL/CROSS, `USING`, self-join, duplicate alias; 73 tests.
15. **slice 15 (done):** `JOIN` with `GROUP BY` (qualified or unambiguous columns, hash map over joined rows), `COUNT`/`SUM`/`MIN`/`MAX`/`AVG` over joined rows, `HAVING` on an aggregate or aggregate alias, LEFT JOIN NULL-fill composing with `COUNT(right.col)` skipping NULLs, `ORDER BY` output names/aliases and `LIMIT`; `explain().group`; 81 tests.
16. **slice 16:** `RIGHT`/`FULL` join; self-join; 3-way join; hash join or index-driven join; `GROUP BY` expressions/ordinals; `HAVING` with `OR`; index-ordered merge / top-N heap; WAL-logged index page writes and partial-page repair.

## 📄 License

MIT © Lebyy
