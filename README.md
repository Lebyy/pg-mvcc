<div align="center">

<img src="assets/banner.svg" alt="pg-mvcc: a Postgres-flavoured SQL engine in Node.js with MVCC, a write-ahead log and crash recovery" width="100%" />

### 🐘 A SQL engine whose insides you can actually look at

A small **Postgres-flavoured storage engine** in plain Node.js: heap pages, tuple headers with `xmin`/`xmax`, snapshot isolation, first-committer-wins write conflicts, a **write-ahead log**, and a `crash()` hook that keeps committed rows and drops uncommitted ones. Zero runtime dependencies.

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Runtime dependencies](https://img.shields.io/badge/runtime_dependencies-0-3B82F6?style=for-the-badge)](#-how-it-works)
[![Tests](https://img.shields.io/badge/tests-20_passing-22D3A6?style=for-the-badge)](#-tests)
[![License](https://img.shields.io/badge/license-MIT-22C55E?style=for-the-badge)](LICENSE)
[![Status](https://img.shields.io/badge/status-slice_4-FBBF24?style=for-the-badge)](#-scope-and-limits)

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
| `db.explain(sql)` | `{plan: 'index' | 'seq', column}` — which access path a `SELECT` takes |
| `db.vacuum()` | drop superseded versions no live snapshot can see; returns the count dropped (idempotent) |
| `db.oldestLiveXid()` | the xid below which vacuum never drops |
| `db.checkpoint()` | flush heap + meta, set `checkpointLsn = appliedLsn`, truncate `wal.log` to 0 bytes, fsync; returns the number of WAL records folded in |
| `db.checkpointLsn` | highest LSN whose records are durable in the heap; a restart replays only `lsn > checkpointLsn` |
| `db.crash()` | drop in-memory state, reopen from heap + WAL, return the new handle |
| `db.close()` | fsync and close the file handles |

SQL subset: `CREATE TABLE (INT|TEXT|BOOL, PRIMARY KEY)`, `INSERT ... VALUES`, `UPDATE ... SET ... WHERE col = lit`, `DELETE ... WHERE col = lit`, `SELECT * FROM ... [WHERE col <op> lit [AND ...]]` with `=`, `!=`, `<`, `<=`, `>`, `>=` and `AND` conjunctions, plus `BEGIN`-style transactions via `db.transaction()`. A predicate on the primary key uses the key index; anything else walks the heap.

## 🧠 How it works

<img src="assets/flow.svg" alt="Write path: transaction writes tuple versions, appends a WAL record and fsyncs, then flushes heap pages and metadata; a crash replays only committed WAL records" width="100%" />

- **Tuples, not rows.** Every write appends a tuple `{table, xmin, xmax, values}`. A tuple is visible to a snapshot with `xid` when `xmin` committed and `xmin < xid` and `xmax` is `0`, `>= xid`, or belongs to a transaction not yet committed at snapshot time. The newest visible version of a primary key is the row.
- **Snapshots capture the committed set.** A snapshot copies the set of committed xids at open, so a commit *after* it opens cannot leak into it — that is snapshot isolation, not "read the current list".
- **First-committer-wins.** Each write records the `xmin` of the version it was based on. At commit, if another committed transaction produced a newer version of that key, commit throws `WRITE_CONFLICT`.
- **WAL before heap.** Commit appends one JSON line per transaction (`{lsn, xid, commit, ops}`), fsyncs it, then flushes heap pages and `meta.json`. A crash before the WAL fsync leaves nothing; a crash after leaves the whole transaction.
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

## 🚧 Scope and limits

Honest list for **slice 4** — each of these is a real gap, not a TODO we claim is done:

- **Primary-key index exists (slice 4), with real gaps.** A sorted key map over the primary key (lazily rebuilt when the table version changes) answers `WHERE pk <op> lit [AND ...]` with `=`, `!=`, `<`, `<=`, `>`, `>=`; the index only narrows the keys visited, and each candidate version is still filtered by the same snapshot visibility and newest-visible-version rule as the heap scan, so an old snapshot never sees a dirty or too-new entry and a multi-version key is returned once. `explain()` reports `index` vs `seq`. Still missing: **no secondary indexes** (non-PK `WHERE` is a full heap scan), the index is **in-memory only** (rebuilt from the heap on open, not persisted or WAL-logged), it is a sorted map rather than a B-tree page, and `UPDATE`/`DELETE` still match a single equality predicate.
- **`DELETE` + vacuum exist (slice 2)** — `DELETE` sets `xmax`; `vacuum()` drops superseded versions whose `xmax` is below the oldest live snapshot (0 while a snapshot is open, drops after it closes; idempotent; the newest version / tombstone always survives; a row created and deleted in one transaction leaves no version). Still missing: **no automatic vacuum** (the caller runs it), no free-space map, and `vacuum()` rewrites the whole heap file.
- **WAL checkpoint/truncate exists (slice 3), with real gaps.** `checkpoint()` flushes the heap + meta, records `checkpointLsn = appliedLsn`, truncates `wal.log` to 0 bytes and fsyncs; a restart replays only records with `lsn > checkpointLsn` (none once truncated), so replay is idempotent and yields zero ops on a fully-checkpointed log. Open snapshots are unaffected because the heap keeps every version. Still missing: **the caller must run `checkpoint()`** (no background checkpointer, no WAL size trigger), **no free-space map**, **the heap is rewritten in full** on checkpoint/vacuum, and the log is a single segment — no archives, no replication, no byte-deterministic log format, and still **not wire-compatible** with Postgres.
- **One writer at a time in practice.** Write conflicts are detected at commit, but there is no lock manager, no serializable isolation, and no predicate locking.
- **No type coercion or constraint checks** beyond the three column types; a bad `INSERT` is a parse error, not a typed error.
- **`UPDATE`/`DELETE` match on one equality predicate only**; no `AND`/`OR`/ranges, no joins, no aggregates, no `ORDER BY`.
- **Heap pages are rewritten in full on every commit and on every vacuum** — fine for the fixtures here, not a real page manager with a free-space map.
- **A crash is simulated by closing the handles**, not by a separate process being killed; the WAL path is exercised on reopen, and the uncommitted tuple only ever lived in memory.
- **`close()` is not crash-safe** in the sense that a real `kill -9` would also drop the OS page cache; fsync is called, so the data on disk is what a replay would read.
- **Not Postgres.** `pg-mvcc` is a Postgres-*flavoured* model (tuple `xmin`/`xmax`, snapshot visibility) with a tiny SQL surface; it is not wire-compatible and does not speak the protocol.

## 🗺️ Roadmap

1. **slice 1 (done):** heap pages + tuple headers, snapshots, first-committer-wins, WAL + replay, `crash()`, SQL subset, 5 tests.
2. **slice 2 (done):** `DELETE` sets `xmax`; `vacuum()` GCs only versions below the oldest live snapshot, idempotent, tombstones survive, net-zero transactions leave no version; 10 tests.
3. **slice 3 (done):** `checkpoint()` flushes heap + meta, records `checkpointLsn`, truncates `wal.log`; restart replays only the suffix; crash mid-sequence matches a clean run; open snapshots keep their versions; 15 tests.
4. **slice 4 (done):** sorted primary-key index with range predicates (`=`, `<`, `<=`, `>`, `>=`, `AND`), snapshot visibility shared with the heap scan, `explain()`; 20 tests.
5. **slice 5:** byte-deterministic WAL log; secondary indexes; persisted index pages.

## 📄 License

MIT © Lebyy
