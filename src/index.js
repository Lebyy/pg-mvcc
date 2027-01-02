// pg-mvcc — a small Postgres-flavoured storage engine in plain Node ESM.
// Slice 1: heap pages, tuple headers (xmin/xmax), snapshots, first-committer-wins
// write conflicts, a write-ahead log, and crash recovery.
//
// On-disk layout (a directory named after the database file):
//   heap.pages  — 4096-byte pages, each a JSON array of tuples
//   wal.log     — one JSON record per line: {lsn, xid, commit, ops}
//   meta.json   — {appliedLsn, nextXid, nextPage}
//
// A tuple is {table, xmin, xmax, values}. A row is visible to a snapshot
// (xid = nextXid at snapshot time) when xmin < xid and (xmax === 0 || xmax >= xid).
// Every write is a new tuple version; nothing is overwritten in place.

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  readSync, writeFileSync, writeSync, ftruncateSync, statSync, truncateSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export const PAGE_SIZE = 4096;
export const INDEX_FORMAT = 'pgmvcc-index-v1';
// Slice 41: the slot-frame page format. A data page is a header line, one
// JSON line per key slot in key order, and a crc footer line, zero padded.
export const SLOT_MAGIC = 'pgmvcc-idx-slot-v1';
const SLOT_BUDGET = Math.floor(PAGE_SIZE * 0.6);
export const WAL_FORMAT = 'pgmvcc-wal-v1';
export const HEAP_TRAILER = 8; // 8 hex chars of CRC32 at the end of every heap page

// Raised when heap.pages fails its per-page CRC32 check. `page` is the
// 0-based page index; `code` is HEAP_CHECKSUM_MISMATCH or HEAP_PAGE_TRUNCATED.
export class HeapChecksumError extends Error {
  constructor(message, { page, code }) {
    super(message);
    this.name = 'HeapChecksumError';
    this.code = code;
    this.page = page;
  }
}

// CRC32 (IEEE) over the UTF-8 payload bytes: catches a torn or corrupted tail.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const TYPES = { INT: 'int', INTEGER: 'int', TEXT: 'text', BOOL: 'bool', BOOLEAN: 'bool' };

function parseLiteral(tok) {
  const s = tok.trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === 'NULL') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  throw new Error(`bad literal: ${s}`);
}

const OPS = { '=': 'eq', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte', '!=': 'ne', '<>': 'ne' };

// Parse a WHERE clause into a conjunction of {col, op, value} predicates.
function parseWhere(str) {
  return str.split(/\s+AND\s+/i).map((part) => {
    const m = /^([\w.]+)\s*(>=|<=|!=|<>|=|>|<)\s*(.+)$/.exec(part.trim());
    if (!m) throw new Error(`unsupported predicate: ${part}`);
    return { col: m[1], op: OPS[m[2]], value: parseLiteral(m[3]) };
  });
}

function compare(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

// Lexicographic comparison of composite keys: element-wise, with a shorter
// prefix ordering before a longer key that starts with it.
function compareKey(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return compare(a, b);
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = compare(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

// Which algorithm each join step uses. Only the first step is a hash join,
// and only when its ON is a single equality: the right side is hashed and
// probed with the left rows. A CROSS first step has no key, and every later
// step stays the nested loop. explain() and the executor both read this, so
// the reported plan cannot drift from the code.
function pkOf(tbl) {
  return tbl.columns.findIndex((c) => c.pk);
}

// True when `tbl` carries exactly one secondary index and it is a single
// column named `colName`. A composite index (a, b) is not probed by the
// slice-31 join: only a single-column index narrows one equality key.
function secondarySingleColumn(tbl, colName) {
  const sec = tbl && tbl.secondary;
  if (!sec || sec.length !== 1) return false;
  const parts = sec[0].split(',');
  return parts.length === 1 && parts[0] === colName;
}

// Which side of a first-step ON equality belongs to the new (right) table,
// and its column name. null when the equality does not connect the new table
// to the left table (or is ambiguous), so the caller falls back to hash.
function addedOnColumn(db, st, j) {
  const leftQual = st.alias || st.table;
  const rightQual = j.alias || j.table;
  const lt = db.tables.get(st.table);
  const rt = db.tables.get(j.table);
  if (!lt || !rt) return null;
  const parts = j.on.map((raw) => {
    const i = raw.indexOf('.');
    return i >= 0 ? { qual: raw.slice(0, i), col: raw.slice(i + 1) } : { qual: null, col: raw };
  });
  const sideOf = (p) => {
    if (p.qual !== null) return p.qual === rightQual ? 'new' : (p.qual === leftQual ? 'old' : null);
    const inL = lt.columns.some((c) => c.name === p.col);
    const inR = rt.columns.some((c) => c.name === p.col);
    if (inR && !inL) return 'new';
    if (inL && !inR) return 'old';
    return null;
  };
  const s0 = sideOf(parts[0]);
  const s1 = sideOf(parts[1]);
  if (s0 === null || s1 === null || s0 === s1) return null;
  return s0 === 'new' ? parts[0].col : parts[1].col;
}

// The column a join step can probe through a single-column secondary index
// on the right side, or null when it must hash or loop instead.
function indexProbeColumn(db, st, j) {
  const col = addedOnColumn(db, st, j);
  if (!col) return null;
  return secondarySingleColumn(db.tables.get(j.table), col) ? col : null;
}

// Slice 32: the same question for a LATER step of a chain. The new side is
// j.alias || j.table; the other side of the ON equality may be any earlier
// table, so a qualified ref must name the new side or an earlier side, and an
// unqualified ref is resolved by which table owns the column (ambiguous when
// both do -> null, fall back to the nested loop). Returns the added column
// name when the new side's column carries a single-column secondary index.
function chainStepAddedColumn(db, st, joins, stepIndex) {
  const j = joins[stepIndex];
  if (!j || !j.on) return null;
  const newQual = j.alias || j.table;
  const rt = db.tables.get(j.table);
  if (!rt) return null;
  const earlierQuals = [st.alias || st.table];
  for (let k = 0; k < stepIndex; k++) earlierQuals.push(joins[k].alias || joins[k].table);
  const earlierTables = [db.tables.get(st.table)];
  for (let k = 0; k < stepIndex; k++) earlierTables.push(db.tables.get(joins[k].table));
  const parts = j.on.map((raw) => {
    const i = raw.indexOf('.');
    return i >= 0 ? { qual: raw.slice(0, i), col: raw.slice(i + 1) } : { qual: null, col: raw };
  });
  const sideOf = (p) => {
    if (p.qual !== null) {
      if (p.qual === newQual) return 'new';
      return earlierQuals.includes(p.qual) ? 'old' : null;
    }
    const inR = rt.columns.some((c) => c.name === p.col);
    const inEarlier = earlierTables.some((t) => t && t.columns.some((c) => c.name === p.col));
    if (inR && !inEarlier) return 'new';
    if (inEarlier && !inR) return 'old';
    return null;
  };
  const s0 = sideOf(parts[0]);
  const s1 = sideOf(parts[1]);
  if (s0 === null || s1 === null || s0 === s1) return null;
  return s0 === 'new' ? parts[0].col : parts[1].col;
}

// The column a step can probe through a single-column secondary index on its
// added (right) side: step 0 via the two-table resolver, later steps via the
// chain resolver. null means the step keeps its prior plan value.
function stepProbeColumn(db, st, joins, stepIndex) {
  const j = joins[stepIndex];
  if (!j || j.kind === 'cross' || !j.on) return null;
  const col = stepIndex === 0
    ? addedOnColumn(db, st, j)
    : chainStepAddedColumn(db, st, joins, stepIndex);
  if (!col) return null;
  const tbl = db.tables.get(j.table);
  return secondarySingleColumn(tbl, col) ? col : null;
}

// Slice 45: the first-step ordering decision for a three-table chain.
// Scope is deliberately narrow: ONLY a three-table chain whose two joins are
// both INNER equalities, and where the middle table is connectable to BOTH
// ends (the second ON names the middle table and the third). Then the chain
// can be walked from either end, and the first table is chosen by a
// row-count estimate (the visible row count of each end table; the smaller
// end starts). Ties and any other shape keep the written order and their
// prior plan value. No general planner, no cost model beyond this estimate.
// The result is a plain object so `explain()` can show the estimate and the
// choice it drove, and so the executor and `joinPlanOf` read the same one.
function joinOrderOf(st, db) {
  const joins = st.joins && st.joins.length ? st.joins : (st.join ? [st.join] : []);
  if (!db || joins.length !== 2) return null;
  const s0 = { qual: st.alias || st.table, table: st.table, alias: st.alias || st.table, kind: null, on: null };
  const s1 = { qual: joins[0].alias || joins[0].table, table: joins[0].table, alias: joins[0].alias || joins[0].table, kind: joins[0].kind, on: joins[0].on };
  const s2 = { qual: joins[1].alias || joins[1].table, table: joins[1].table, alias: joins[1].alias || joins[1].table, kind: joins[1].kind, on: joins[1].on };
  const sides = [s0, s1, s2];
  const inner = (x) => x.kind === 'inner' && Array.isArray(x.on) && x.on.length === 2;
  // which side a raw ref names: qualified -> that side; unqualified -> the
  // one side whose table owns the column (ambiguous or unknown -> null)
  const sideOf = (raw) => {
    const i = raw.indexOf('.');
    if (i >= 0) {
      const q = raw.slice(0, i);
      const c = raw.slice(i + 1);
      const hit = sides.find((x) => x.qual === q);
      if (!hit) return null;
      const tbl = db.tables.get(hit.table);
      return tbl && tbl.columns.some((x) => x.name === c) ? hit : null;
    }
    const hits = sides.filter((x) => {
      const tbl = db.tables.get(x.table);
      return tbl && tbl.columns.some((c) => c.name === raw);
    });
    return hits.length === 1 ? hits[0] : null;
  };
  // Slice 47: estimate from the index count path, not a full heap scan.
  // Slice 48: an equality on one INDEXED column of this side selects a
  // narrower row count than the whole chain — push it into the count so the
  // estimator sees the same WHERE the executor will. A predicate on an
  // unindexed column (or a non-equality) leaves the count at the full
  // chain; never a silent zero. Pushdown is only safe when every join is
  // INNER, the same rule the executor uses, or a NULL-filled outer row
  // would be counted as filtered.
  const pushDown = sides.every((x) => x.kind === null || x.kind === 'inner');
  const count = (x) => {
    const snap = new Snapshot(db, db.nextXid, db.committed);
    try {
      const tbl = db.tables.get(x.table);
      // Slice 48: only an equality on a single indexed column narrows the
      // estimate. A predicate on an unindexed column, or a non-equality,
      // leaves the count at the full chain (never falls to a heap-filtered
      // 0 or a partial count the model has no index path for).
      const pkName = tbl && tbl.columns.find((c) => c.pk)?.name;
      const indexed = (c) => pkName === c || ((tbl.secondary || []).includes(c));
      let mine = [];
      if (pushDown) {
        for (const w of st.where || []) {
          const src = sideOf(w.col);
          if (!src || src !== x) continue;
          const c = w.col.includes('.') ? w.col.slice(w.col.indexOf('.') + 1) : w.col;
          if (w.op !== 'eq' || !indexed(c)) continue;
          mine.push({ col: c, op: w.op, value: w.value });
        }
      }
      const w = mine.length ? mine : null;
      const ic = tbl && indexCountOf({
        projections: [{ kind: 'agg', fn: 'COUNT', col: null }],
        limit: null,
        where: w,
      }, tbl);
      if (ic) return snap._indexCount(x.table, ic.col, w);
      return snap._rows(x.table, w).length;
    } finally {
      snap.close();
    }
  };
  const rows = sides.map((x) => ({ qual: x.qual, rows: count(x) }));
  const written = sides.map((x) => x.qual);
  // the middle table (s1) is connectable to both ends when the second join
  // names the middle and the third table (one column each)
  const m = joins[1].on ? [sideOf(joins[1].on[0]), sideOf(joins[1].on[1])] : [null, null];
  const middleBoth = inner(s1) && inner(s2)
    && ((m[0] === s1 && m[1] === s2) || (m[0] === s2 && m[1] === s1));
  const info = { written, chosen: written.slice(), reordered: false, rows, reason: null };
  if (!inner(s1) || !inner(s2)) {
    info.reason = 'outer-or-cross';
    return info;
  }
  if (!middleBoth) {
    // a star shape (the third table hangs off the first, not the middle):
    // only the written order is connectable
    info.reason = 'one-connectable-order';
    return info;
  }
  // two connectable orders: written [s0,s1,s2] and reversed [s2,s1,s0].
  // Slice 46: price both orders per step instead of comparing only the two
  // end row counts. Step 1 is the hash build+probe over the first two sides
  // (r0 + r1). Step 2 scans the third side once per accumulated row, unless
  // that side's ON column carries a single-column secondary index, in which
  // case the probe reads one row per accumulated row. This is the named
  // cause of the slice-45 `loss2` row: the row-count estimate could not see
  // that the written order was probing an index. No selectivity, no cost for
  // step 1's index path (step 1 is a hash on both orders here).
  const revJoins = [
    { table: s1.table, alias: s1.alias, kind: s1.kind, on: s2.on },
    { table: s0.table, alias: s0.alias, kind: s0.kind, on: s1.on },
  ];
  const revSt = { table: s2.table, alias: s2.alias, join: revJoins[0], joins: revJoins };
  const price = (base, baseJoins, r0, r1, r2) => {
    const step1 = r0 + r1;
    const acc = r0 * r1;
    const probe = stepProbeColumn(db, base, baseJoins, 1);
    return step1 + acc * (probe ? 1 : r2);
  };
  const writtenCost = price(s0, joins, rows[0].rows, rows[1].rows, rows[2].rows);
  const reversedCost = price(s2, revJoins, rows[2].rows, rows[1].rows, rows[0].rows);
  info.cost = { written: writtenCost, reversed: reversedCost };
  if (reversedCost < writtenCost) {
    info.chosen = [s2.qual, s1.qual, s0.qual];
    info.reordered = true;
    info.reason = 'cost-model';
  } else if (reversedCost === writtenCost) {
    info.reason = 'cost-model-tie';
  } else {
    info.reason = 'cost-model-written-cheaper';
  }
  return info;
}

// The chain in the order the executor will actually walk it: the written
// order, or the reversed order when joinOrderOf chose it. Both joinPlanOf
// and _joinedQuery read this, so the reported plan and the execution agree.
function orderedChain(st, db) {
  const joins = st.joins && st.joins.length ? st.joins : (st.join ? [st.join] : []);
  const info = joinOrderOf(st, db);
  if (!info || !info.reordered) return { st, joins, info };
  const j0 = joins[0];
  const j1 = joins[1];
  const revJoins = [
    { table: j0.table, alias: j0.alias, kind: j0.kind, on: j1.on },
    { table: st.table, alias: st.alias, kind: j0.kind, on: j0.on },
  ];
  const revSt = { ...st, table: j1.table, alias: j1.alias, join: revJoins[0], joins: revJoins };
  return { st: revSt, joins: revJoins, info };
}

function joinPlanOf(st, db) {
  const ch = orderedChain(st, db);
  const joins = ch.joins;
  return joins.map((j, i) => {
    if (j.kind === 'cross' || !j.on) return 'nested-loop';
    // slice 31/32: index-driven join when the added (right) side's equality
    // column carries a single-column secondary index — the executor probes
    // that index once per accumulated row instead of scanning the right
    // table. It is a distinct plan value so it is never confused with the
    // hash join or the nested loop. Step 0 is hash when not probed; every
    // later step is nested-loop when not probed.
    if (db && stepProbeColumn(db, ch.st, joins, i)) return 'index-nested-loop';
    return i === 0 ? 'hash' : 'nested-loop';
  });
}

// Bounded top-N: keep only the best `k` rows under `cmp` (negative = a comes
// first), then return them in that order. A binary max-heap of size k holds
// the k best seen so far, so memory is O(k) and the work is O(n log k)
// instead of a full sort of every row. The result is exactly the prefix the
// full sort would produce, ties included, because the comparator is the same
// one the full sort uses and equal rows are interchangeable.
function topN(rows, k, cmp) {
  if (k <= 0) return [];
  // keep each row's input position so equal rows keep the input order, which
  // is exactly what the stable full sort does
  const heap = [];
  const before = (x, y) => {
    const c = cmp(x.row, y.row);
    return c !== 0 ? c : x.i - y.i;
  };
  const up = (i) => {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (before(heap[i], heap[p]) <= 0) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const down = (i) => {
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && before(heap[l], heap[m]) > 0) m = l;
      if (r < heap.length && before(heap[r], heap[m]) > 0) m = r;
      if (m === i) break;
      const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
      i = m;
    }
  };
  for (let i = 0; i < rows.length; i++) {
    const e = { row: rows[i], i };
    if (heap.length < k) {
      heap.push(e);
      up(heap.length - 1);
    } else if (before(e, heap[0]) < 0) {
      heap[0] = e;
      down(0);
    }
  }
  heap.sort(before);
  return heap.map((e) => e.row);
}

// Slice 37: index-only COUNT(*). Shape: a single-table SELECT whose every
// projection is COUNT(*) (no GROUP BY, HAVING, DISTINCT, ORDER BY or LIMIT),
// with either no WHERE or a WHERE whose predicates all sit on ONE indexed
// column — the primary key, or the single-column secondary index. The count
// is then taken from the index version chains (the same snapshot visibility
// and newest-visible-version rule the heap scan applies), so the heap is
// never read. Anything else (COUNT(col), SUM/MIN/MAX/AVG, GROUP BY, an
// unindexed predicate, a join, an expression) keeps its prior plan.
function indexCountOf(st, tbl) {
  if (st.join || st.groupBy || st.distinct || st.having || st.order || st.limit !== null) return null;
  if (!st.projections || !st.projections.length) return null;
  if (!st.projections.every((p) => p.kind === 'agg' && p.fn === 'COUNT' && p.col === null)) return null;
  const pk = tbl.columns.findIndex((c) => c.pk);
  if (pk < 0) return null;
  const pkName = tbl.columns[pk].name;
  const where = st.where && st.where.length ? st.where : null;
  if (!where) return { col: undefined, name: pkName };
  const cols = new Set(where.map((p) => p.col));
  for (const c of cols) {
    if (tbl.columns.findIndex((x) => x.name === c) < 0) throw new Error(`no such column: ${c}`);
  }
  if (cols.size === 1 && cols.has(pkName)) return { col: undefined, name: pkName };
  for (const key of tbl.secondary || []) {
    const names = key.split(',');
    if (![...cols].every((c) => names.includes(c))) continue;
    // the composite key is a prefix lookup, so its LEADING column must carry
    // a real bound (=, <, <=, >, >=) — a predicate on a trailing column
    // alone, or a `!=`-only predicate, leaves `range()` with no bound and
    // would count nothing. Mirror `_plan`'s rule here.
    const lead = where.find((p) => p.col === names[0] && p.op !== 'ne');
    if (!lead) {
      // slice 39: a single-column secondary index can still answer a `!=`
      // count without the heap — the index holds every key, so count every
      // key except the excluded value(s) and re-check each tuple's own
      // values. A COMPOSITE index with only `!=` stays on the heap: its
      // range needs a real bound on the leading column.
      if (names.length === 1) return { col: names[0], name: names[0] };
      continue;
    }
    return { col: names.length === 1 ? names[0] : key, name: names[0] };
  }
  return null;
}

// Does this ORDER BY need the full sort before LIMIT? DISTINCT (plain or ON)
// dedupes the sorted rows, so it can drop rows the prefix would have kept;
// without DISTINCT the LIMIT is a pure prefix and a bounded heap is exact.
function usesTopN(st) {
  return st.order && st.limit !== null && !st.distinct;
}

// A single-column secondary index can supply the ORDER for the one shape
// `ORDER BY <indexed col> [ASC|DESC] [NULLS ...] LIMIT n` with no WHERE, no
// grouping and no DISTINCT: read the keys in order and stop at n. Everything
// else (a predicate, a second sort key, a non-indexed column, a composite
// index, DISTINCT, a join or a grouped query) falls back to the top-N heap
// or the full sort. The index only orders the keys; snapshot visibility and
// "newest visible version" are still decided per tuple.
function indexOrderOf(st, tbl) {
  if (!st.order || st.order.length !== 1 || st.limit === null || st.distinct) return null;
  if (st.where || st.groupBy) return null;
  if (st.projections && st.projections.some((p) => p.kind === 'agg' || p.kind === 'expr')) return null;
  let col = st.order[0].col;
  if (col.includes('.')) {
    const [q, c] = col.split('.');
    if (q !== (st.alias || st.table)) return null;
    col = c;
  }
  if (tbl.columns.findIndex((c) => c.name === col) < 0) return null;
  if (!(tbl.secondary || []).includes(col)) return null;
  return { col, dir: st.order[0].dir, nulls: st.order[0].nulls };
}

// Slice 33: index-ordered merge for a SECOND sort key. Shape:
// `ORDER BY <indexed a> [ASC|DESC], <b> [ASC|DESC] LIMIT n` with no WHERE,
// no GROUP BY, no DISTINCT, no aggregate/expression projection, and a
// single-column secondary index on `a`. The executor reads the index in `a`
// order, streams the rows of each distinct `a` group sorted by `b` (then pk),
// and stops once LIMIT rows are collected — so it never reads the whole key
// list when the first group(s) fill the limit. `b` may be any column (it is
// sorted inside the group in memory). Everything else keeps its prior value:
// a predicate, DESC on the first key, a NULL key in the index, a composite
// index, DISTINCT, grouping, or a non-indexed first key. That is deliberate
// and tested by name; the merge is NOT a predicate merge and NOT a planner.
function indexMergeOf(st, tbl) {
  if (!st.order || st.order.length !== 2 || st.limit === null || st.distinct) return null;
  if (st.groupBy) return null;
  if (st.projections && st.projections.some((p) => p.kind === 'agg' || p.kind === 'expr')) return null;
  const unqual = (ref) => {
    if (!ref.includes('.')) return ref;
    const [q, c] = ref.split('.');
    if (q !== (st.alias || st.table)) return null;
    return c;
  };
  const a = unqual(st.order[0].col);
  const b = unqual(st.order[1].col);
  if (!a || !b) return null;
  if (tbl.columns.findIndex((c) => c.name === a) < 0) return null;
  if (tbl.columns.findIndex((c) => c.name === b) < 0) return null;
  if (a === b) return null;
  // only an ASC first key is merged; a DESC first key keeps the top-N heap
  if (st.order[0].dir === 'DESC') return null;
  // a NULL-bearing first key keeps its slice-30 cursor/top-N behaviour
  if (!(tbl.secondary || []).includes(a)) return null;
  // slice 35: a predicate on the first key narrows the merge to a key range;
  // any predicate on another column is not merged (it needs the heap filter)
  if (st.where) {
    if (st.where.some((p) => p.col !== a)) return null;
  }
  return {
    col: a, dir: st.order[0].dir, nulls: st.order[0].nulls,
    col2: b, dir2: st.order[1].dir, nulls2: st.order[1].nulls,
    where: st.where || null,
  };
}

// Slice 35: the keys the merge may read, in index order, narrowed to the
// predicate range when the first key carries one. The bounds come from the
// same compare-based _bound the slice-28 index range uses; a NULL key is
// never inside a bounded range (it is sorted last and the merge declines a
// NULL-bearing index anyway). The lookahead for the slice-34 group-size
// decision reads the FIRST key of THIS range, not the first key of the index.
function mergeRangeKeys(idx, plan) {
  if (!plan.where) return idx.keys;
  const { low, high } = idx._bound(plan.where, plan.col, null, null);
  const out = [];
  for (const k of idx.keys) {
    if (k === null || k === undefined) continue;
    if (low !== null && compare(k, low) < 0) continue;
    if (high !== null && compare(k, high) > 0) continue;
    out.push(k);
  }
  return out;
}

function mergeFirstGroupExceeds(idx, limit, plan, factor = MERGE_GROUP_FACTOR) {
  const keys = mergeRangeKeys(idx, plan);
  if (!keys.length) return false;
  const first = idx.byKey.get(idx._mapKey(keys[0])) || [];
  return first.length > factor * limit;
}

// Slice 34: the group-size-vs-LIMIT decision. The merge's win is the skipped
// heap scan; its cost is sorting the first group in memory. The top-N heap
// keeps at most LIMIT rows in its heap (it never sorts more than LIMIT at a
// time). So the bound is: if the first group alone holds more than
// MERGE_GROUP_FACTOR * LIMIT rows, the in-memory sort of that group costs
// more than the heap's bounded sort and the merge is declined — the executor
// falls through to the top-N heap, and explain() reports 'top-n' (the same
// value it reported before slice 33, not a new plan). The lookahead reads the
// first key's tuple count straight from the in-memory key map; it does not
// walk the cursor, so it is not counted as a key read.
const MERGE_GROUP_FACTOR = 2;

// The output key that carries a DISTINCT ON column: the projection's output
// name when the column was projected, otherwise the column name itself.
function distinctKeyOf(row, col, st) {
  const p = (st.projections || []).find((x) => x.kind === 'col' && x.name === col);
  return row[p ? p.out : col];
}

// Collapse rows to distinct ones. DISTINCT ON (cols) keeps the first row per
// key in the order the rows are already in (the sorted ORDER BY order);
// plain DISTINCT keeps the first row per distinct projected tuple.
function applyDistinct(rows, st) {
  if (!st.distinct) return rows;
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = st.distinct.on
      ? JSON.stringify(st.distinct.on.map((c) => distinctKeyOf(r, c, st)))
      : JSON.stringify(Object.keys(r).sort().map((k) => r[k]));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

// Sort order for ORDER BY: NULLs sort last for ASC and, because DESC simply
// negates the comparison, first for DESC. An explicit NULLS FIRST/LAST
// overrides that default. Two NULLs are equal.
function compareOrder(a, b) {
  const an = a === null || a === undefined;
  const bn = b === null || b === undefined;
  if (an && bn) return 0;
  if (an) return 1;
  if (bn) return -1;
  return compare(a, b);
}

// Ordering for one ORDER BY item with an optional explicit null placement.
// `nulls` is 'FIRST' | 'LAST' | null; when null the compareOrder default
// applies (NULL last for ASC, first for DESC via negation). An explicit
// placement is applied before the direction is considered, so DESC NULLS LAST
// really does put NULLs last.
function compareItem(a, b, dir, nulls) {
  const an = a === null || a === undefined;
  const bn = b === null || b === undefined;
  if (nulls) {
    if (an && bn) return 0;
    if (an) return nulls === 'FIRST' ? -1 : 1;
    if (bn) return nulls === 'FIRST' ? 1 : -1;
    return compare(a, b) * (dir === 'DESC' ? -1 : 1);
  }
  const c = compareOrder(a, b);
  return c === 0 ? 0 : c * (dir === 'DESC' ? -1 : 1);
}

// Split the tail of a SELECT (after the table name) into WHERE / ORDER BY /
// LIMIT clauses, ignoring keywords inside single-quoted literals.

// Split an ON predicate's text at the next chain step: the first join
// keyword (with its INNER/LEFT/RIGHT/FULL/CROSS kind) or a top-level comma.
// Returns the ON text before it and the rest, or null when there is no step.
function splitChainStep(text) {
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'") { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === ',' && (i === 0 || /\s/.test(text[i - 1]))) return { on: text.slice(0, i).trim(), rest: text.slice(i) };
    if (i === 0 || /\s/.test(text[i - 1])) {
      const m = /^(?:(INNER|LEFT|RIGHT|FULL|CROSS)\s+)?(?:OUTER\s+)?JOIN\b/i.exec(text.slice(i));
      if (m) return { on: text.slice(0, i).trim(), rest: text.slice(i) };
    }
  }
  return null;
}

function splitSelectClauses(rest) {
  const parts = [];
  let kind = 'head';
  let buf = '';
  let i = 0;
  const push = () => { if (kind && buf.trim()) parts.push({ kind, text: buf.trim() }); buf = ''; };
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < rest.length) {
        if (rest[j] === "'" && rest[j + 1] === "'") { j += 2; continue; }
        if (rest[j] === "'") break;
        j++;
      }
      buf += rest.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (kind === 'head' || /\s/.test(rest[i - 1] || ' ')) {
      const tail = rest.slice(i);
      let mm;
      if ((mm = /^WHERE\b/i.exec(tail))) { push(); kind = 'where'; i += mm[0].length; buf = ''; continue; }
      if ((mm = /^GROUP\s+BY\b/i.exec(tail))) { push(); kind = 'group'; i += mm[0].length; buf = ''; continue; }
      if ((mm = /^HAVING\b/i.exec(tail))) { push(); kind = 'having'; i += mm[0].length; buf = ''; continue; }
      if ((mm = /^ORDER\s+BY\b/i.exec(tail))) { push(); kind = 'order'; i += mm[0].length; buf = ''; continue; }
      if ((mm = /^LIMIT\b/i.exec(tail))) { push(); kind = 'limit'; i += mm[0].length; buf = ''; continue; }
    }
    buf += ch;
    i++;
  }
  push();
  return parts;
}

// Split on a separator at the top level only: commas inside function
// parentheses or single-quoted literals do not split.
function splitTopLevel(str, sep) {
  const out = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < str.length) {
        if (str[j] === "'" && str[j + 1] === "'") { j += 2; continue; }
        if (str[j] === "'") break;
        j++;
      }
      buf += str.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === sep && depth === 0) { out.push(buf); buf = ''; continue; }
    buf += ch;
  }
  out.push(buf);
  return out.map((x) => x.trim()).filter(Boolean);
}

const AGG_FNS = ['COUNT', 'SUM', 'MIN', 'MAX', 'AVG'];

// The one expression form in the SQL surface: LOWER(col) / UPPER(col).
const EXPR_RE = /^(LOWER|UPPER)\s*\(\s*([\w.]+)\s*\)$/i;

function exprOf(item) {
  const m = EXPR_RE.exec(item);
  return m ? { fn: m[1].toUpperCase(), col: m[2] } : null;
}

// Evaluate LOWER/UPPER on one value: NULL stays NULL, a non-TEXT value is a
// named error, anything else is the lower/upper-cased string.
function exprValue(fn, v, col) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new Error(`${fn} requires TEXT values: ${col}`);
  return fn === 'LOWER' ? v.toLowerCase() : v.toUpperCase();
}

// Parse one projected item: a bare column (optionally AS alias) or an
// aggregate call (optionally AS alias). The output key is the alias, or the
// column name, or the lower-cased function name.
function parseProjection(item) {
  let m;
  if ((m = /^(?:(\w+)\.)?(\w+)(?:\s+AS\s+(\w+))?$/i.exec(item))) {
    const ref = m[1] ? `${m[1]}.${m[2]}` : m[2];
    return { kind: 'col', name: ref, table: m[1] || null, col: m[2], out: m[3] || ref };
  }
  // LOWER(col) / UPPER(col) as a projected expression; the output key is the
  // alias, or the lower-cased expression text when there is none
  if ((m = /^(LOWER|UPPER)\s*\(\s*([\w.]+)\s*\)(?:\s+AS\s+(\w+))?$/i.exec(item))) {
    const fn = m[1].toUpperCase();
    const col = m[2];
    return { kind: 'expr', fn, col, text: `${fn}(${col})`, out: m[3] || `${fn.toLowerCase()}(${col.toLowerCase()})` };
  }
  if ((m = /^(COUNT|SUM|MIN|MAX|AVG)\s*\(\s*(\*|[\w.]+)\s*\)(?:\s+AS\s+(\w+))?$/i.exec(item))) {
    const fn = m[1].toUpperCase();
    const col = m[2] === '*' ? null : m[2];
    if (col === null && fn !== 'COUNT') throw new Error(`unsupported SQL: ${fn}(*)`);
    // the output key is the alias, else the lower-cased function name (for a
    // qualified column the bare function name is still the default key)
    return { kind: 'agg', fn, col, out: m[3] || fn.toLowerCase() };
  }
  throw new Error(`unsupported SQL: ${item}`);
}

// Resolve every aggregate alias in a HAVING tree against the select list
// (a plain column alias is not an aggregate), then evaluate the tree for one
// group. `agg(fn, col)` returns the aggregate value over the group's rows.
function resolveHaving(node, resolveAlias) {
  if (node.t === 'and' || node.t === 'or') {
    resolveHaving(node.l, resolveAlias);
    resolveHaving(node.r, resolveAlias);
  } else if (node.t === 'not') {
    resolveHaving(node.x, resolveAlias);
  } else if (node.alias) {
    resolveAlias(node);
  }
  return node;
}
function evalHaving(node, agg) {
  if (node.t === 'and') return evalHaving(node.l, agg) && evalHaving(node.r, agg);
  if (node.t === 'or') return evalHaving(node.l, agg) || evalHaving(node.r, agg);
  if (node.t === 'not') return !evalHaving(node.x, agg);
  return matchPredicate(agg(node.fn, node.col), node);
}

// Parse HAVING into a boolean tree: AND binds tighter than OR, parentheses
// override precedence, and NOT negates one predicate or one group. A leaf is
// still one aggregate (or aggregate alias) compared with one literal.
function parseHaving(str) {
  const toks = tokenizeHaving(str);
  let pos = 0;
  const peek = () => toks[pos];
  const take = () => toks[pos++];
  function parseOr() {
    let node = parseAnd();
    while (peek() && peek().t === 'or') { take(); node = { t: 'or', l: node, r: parseAnd() }; }
    return node;
  }
  function parseAnd() {
    let node = parseNot();
    while (peek() && peek().t === 'and') { take(); node = { t: 'and', l: node, r: parseNot() }; }
    return node;
  }
  function parseNot() {
    if (peek() && peek().t === 'not') { take(); return { t: 'not', x: parseNot() }; }
    return parsePrimary();
  }
  function parsePrimary() {
    const t = peek();
    if (!t) throw new Error('HAVING needs an aggregate comparison, or an aggregate alias from the select list');
    if (t.t === '(') {
      take();
      const node = parseOr();
      if (!peek() || peek().t !== ')') throw new Error('HAVING has unbalanced parentheses');
      take();
      return node;
    }
    // a predicate runs until AND, OR or a closing paren
    take();
    if (t.t !== 'pred') throw new Error(`HAVING needs an aggregate comparison, or an aggregate alias from the select list: ${t.text}`);
    return parseHavingPred(t.text);
  }
  const node = parseOr();
  if (pos !== toks.length) {
    if (toks[pos].t === ')') throw new Error('HAVING has unbalanced parentheses');
    throw new Error(`HAVING needs an aggregate comparison, or an aggregate alias from the select list: ${toks[pos].text}`);
  }
  return node;
}

// Split a HAVING expression into tokens: parens, AND, OR, NOT and predicate
// text. Keywords are only recognised outside quotes and at paren depth 0.
function tokenizeHaving(str) {
  const toks = [];
  let buf = '';
  let depth = 0;
  let fnDepth = 0;
  const flush = () => { if (buf.trim()) { toks.push({ t: 'pred', text: buf.trim() }); buf = ''; } };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < str.length) {
        if (str[j] === "'" && str[j + 1] === "'") { j += 2; continue; }
        if (str[j] === "'") break;
        j++;
      }
      buf += str.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === '(') {
      // a function call's paren stays inside the predicate: COUNT(*) / SUM(x)
      if (/\b(COUNT|SUM|MIN|MAX|AVG)\s*$/i.test(buf)) { buf += ch; fnDepth++; continue; }
      flush();
      toks.push({ t: '(' });
      depth++;
      continue;
    }
    if (ch === ')') {
      if (fnDepth > 0) { buf += ch; fnDepth--; continue; }
      if (depth === 0) throw new Error('HAVING has unbalanced parentheses');
      flush();
      toks.push({ t: ')' });
      depth--;
      continue;
    }
    if (fnDepth === 0 && /\s/.test(ch)) {
      const tail = str.slice(i);
      const m = /^\s+(AND|OR|NOT)\b/i.exec(tail);
      if (m) { flush(); toks.push({ t: m[1].toLowerCase() }); i += m[0].length - 1; continue; }
    }
    // a keyword at the start of the expression or right after a group paren
    if (fnDepth === 0 && !buf.trim() && /^(AND|OR|NOT)\b/i.test(str.slice(i))) {
      const m = /^(AND|OR|NOT)\b/i.exec(str.slice(i));
      toks.push({ t: m[1].toLowerCase() });
      i += m[0].length - 1;
      continue;
    }
    buf += ch;
  }
  if (depth !== 0) throw new Error('HAVING has unbalanced parentheses');
  flush();
  return toks;
}

// A group inside HAVING is written with parentheses, so a bare function
// call's parens must not be mistaken for grouping: the tokenizer keeps them
// in the predicate text (COUNT(*) stays one token).

// One HAVING predicate: an aggregate compared with a literal, or an
// aggregate alias from the select list.
function parseHavingPred(part) {
  const out = [];
  {
    const m = /^(COUNT|SUM|MIN|MAX|AVG)\s*\(\s*(\*|[\w.]+)\s*\)\s*(>=|<=|!=|<>|=|>|<)\s*(.+)$/i.exec(part);
    if (m) {
      const fn = m[1].toUpperCase();
      const col = m[2] === '*' ? null : m[2];
      if (col === null && fn !== 'COUNT') throw new Error(`unsupported SQL: ${fn}(*)`);
      return { fn, col, op: OPS[m[3]], value: parseLiteral(m[4]) };
    }
    // `HAVING n > 1` — an aggregate alias from the select list, resolved
    // against the projections in the executor (a plain column alias is not
    // an aggregate, so it is rejected there)
    const am = /^(\w+)\s*(>=|<=|!=|<>|=|>|<)\s*(.+)$/.exec(part);
    if (am) {
      return { alias: am[1], op: OPS[am[2]], value: parseLiteral(am[3]) };
    }
    throw new Error(`HAVING needs an aggregate comparison, or an aggregate alias from the select list: ${part}`);
  }
}

// Split on OR at the top level, ignoring OR inside literals or parentheses.
function splitOrTopLevel(str) {
  return splitOnWordTopLevel(str, 'OR');
}

// Split on a whole keyword at the top level, ignoring literals and parens.
function splitOnWordTopLevel(str, word) {
  const out = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < str.length) {
        if (str[j] === "'" && str[j + 1] === "'") { j += 2; continue; }
        if (str[j] === "'") break;
        j++;
      }
      buf += str.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth === 0 && /\s/.test(str[i - 1] || ' ')) {
      const mm = new RegExp('^' + word + '\\b', 'i').exec(str.slice(i));
      if (mm) { out.push(buf.trim()); buf = ''; i += mm[0].length - 1; continue; }
    }
    buf += ch;
  }
  out.push(buf.trim());
  return out.filter(Boolean);
}

// Split on AND at the top level, ignoring AND inside literals.
function splitAndTopLevel(str) {
  return splitOnWordTopLevel(str, 'AND');
}

function matchPredicate(v, p) {
  // SQL three-valued logic: any comparison with NULL is unknown, so the row
  // does not match (IS NULL / IS NOT NULL are not in the SQL surface yet).
  if (v === null || v === undefined || p.value === null) return false;
  const c = compare(v, p.value);
  switch (p.op) {
    case 'eq': return c === 0;
    case 'ne': return c !== 0;
    case 'gt': return c > 0;
    case 'gte': return c >= 0;
    case 'lt': return c < 0;
    case 'lte': return c <= 0;
    default: return false;
  }
}

function splitStatements(sql) {
  return sql.split(';').map((s) => s.trim()).filter(Boolean);
}

function parseStatement(sql) {
  let m;
  if ((m = /^CREATE\s+TABLE\s+(\w+)\s*\((.*)\)$/i.exec(sql))) {
    const cols = m[2].split(',').map((c) => c.trim()).filter(Boolean).map((c) => {
      const parts = c.split(/\s+/);
      const type = TYPES[parts[1]?.toUpperCase()];
      if (!type) throw new Error(`unsupported column type: ${parts[1]}`);
      return { name: parts[0], type, pk: /PRIMARY\s+KEY/i.test(c) };
    });
    return { kind: 'create', table: m[1], columns: cols };
  }
  if ((m = /^INSERT\s+INTO\s+(\w+)\s+VALUES\s*\((.*)\)$/i.exec(sql))) {
    return { kind: 'insert', table: m[1], values: m[2].split(',').map(parseLiteral) };
  }
  if ((m = /^UPDATE\s+(\w+)\s+SET\s+(.*?)\s+WHERE\s+(\w+)\s*=\s*(.+)$/i.exec(sql))) {
    const sets = m[2].split(',').map((s) => {
      const [col, val] = s.split('=');
      return [col.trim(), parseLiteral(val)];
    });
    return { kind: 'update', table: m[1], sets, where: { col: m[3], op: 'eq', value: parseLiteral(m[4]) } };
  }
  if ((m = /^DELETE\s+FROM\s+(\w+)\s+WHERE\s+(\w+)\s*=\s*(.+)$/i.exec(sql))) {
    return { kind: 'delete', table: m[1], where: { col: m[2], op: 'eq', value: parseLiteral(m[3]) } };
  }
  if ((m = /^CREATE\s+INDEX\s+ON\s+(\w+)\s*\(([^)]+)\)$/i.exec(sql))) {
    const columns = m[2].split(',').map((c) => c.trim()).filter(Boolean);
    if (!columns.length || columns.some((c) => !/^\w+$/.test(c))) throw new Error(`bad index column list: ${m[2]}`);
    return { kind: 'index', table: m[1], columns };
  }
  if ((m = /^SELECT\s+([\s\S]+?)\s+FROM\s+([\s\S]+)$/i.exec(sql))) {
    const proj = m[1].trim();
    const table = m[2].trim();
    // DISTINCT and DISTINCT ON are parsed off the front of the projection;
    // COUNT(DISTINCT ...) is still rejected below
    let distinct = null;
    let projText = proj;
    let dm;
    if ((dm = /^DISTINCT\s+ON\s*\(([^)]*)\)\s*/i.exec(projText))) {
      const cols = splitTopLevel(dm[1], ',').map((x) => x.trim()).filter(Boolean);
      if (!cols.length) throw new Error('DISTINCT ON needs a column');
      distinct = { on: cols };
      projText = projText.slice(dm[0].length);
    } else if (/^DISTINCT\b/i.test(projText)) {
      distinct = { on: null };
      projText = projText.replace(/^DISTINCT\s+/i, '');
    }
    if (/\bOVER\s*\(/i.test(proj)) throw new Error('window functions are not supported');
    if (/COUNT\s*\(\s*DISTINCT\b/i.test(proj)) throw new Error('COUNT(DISTINCT ...) is not supported');
    let rest = '';
    let join = null;
    let chainTail = null;
    // `FROM t [AS] alias` — the alias is the name every qualifier must use.
    // `JOIN` is a reserved word here, so it ends the alias position.
    const fm = /^(\w+)(?:\s+(?:AS\s+)?(\w+))?([\s\S]*)$/i.exec(table);
    if (!fm) throw new Error(`unsupported SQL: ${sql}`);
    const leftTable = fm[1];
    const RESERVED = /^(JOIN|LEFT|INNER|RIGHT|FULL|CROSS|ON|WHERE|GROUP|HAVING|ORDER|LIMIT|USING)$/i;
    // a clause keyword after the table is not an alias: give it back to the tail
    const leftAlias = fm[2] && !RESERVED.test(fm[2]) ? fm[2] : null;
    rest = (fm[2] && RESERVED.test(fm[2]) ? fm[2] + (fm[3] || '') : (fm[3] || '')).trim();
    // a `JOIN` inside the table position (not just after it) is a second join
    if (/\bJOIN\b/i.test(leftTable)) throw new Error('only a three-table JOIN is supported');
    const jm = /^((?:(INNER|LEFT|RIGHT|FULL|CROSS)\s+)?(?:OUTER\s+)?JOIN\b[\s\S]*)$/i.exec(rest);
    if (jm) {
      const after = jm[1];
      const kind = (jm[2] || 'INNER').toUpperCase();
      if (!['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS'].includes(kind)) throw new Error(`only INNER, LEFT, RIGHT or FULL JOIN are supported: ${kind} JOIN`);
      if (kind === 'CROSS') {
        const cm = /^\s*CROSS\s+JOIN\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?([\s\S]*)$/i.exec(after);
        if (!cm) throw new Error(`unsupported SQL: ${sql}`);
        let table2 = cm[1];
        let rightAlias = cm[2] || null;
        let tail = (cm[3] || '').trim();
        if (rightAlias && RESERVED.test(rightAlias)) { tail = `${rightAlias} ${tail}`.trim(); rightAlias = null; }
        // a CROSS JOIN pairs every row with every row; an ON clause would
        // filter that product, so it is rejected by name rather than ignored
        if (/^ON\b/i.test(tail)) throw new Error('CROSS JOIN does not take ON');
        if (/\bUSING\b/i.test(tail)) throw new Error('USING is not supported');
        if (/\bJOIN\b/i.test(tail) || tail.startsWith(',')) { chainTail = tail; tail = ''; }
        if (leftTable === table2) {
          if (!leftAlias || !rightAlias) throw new Error(`self-join needs distinct aliases: ${leftTable}`);
          if (leftAlias === rightAlias) throw new Error(`duplicate table alias: ${leftAlias}`);
        }
        const leftName = leftAlias || leftTable;
        const rightName = rightAlias || table2;
        if (leftName === rightName) throw new Error(`duplicate table alias: ${leftName}`);
        join = { table: table2, alias: rightAlias, kind: 'cross', on: null };
        const jparts = splitSelectClauses(tail);
        const kw = { where: 'WHERE', group: 'GROUP BY', having: 'HAVING', order: 'ORDER BY', limit: 'LIMIT' };
        rest = jparts.filter((c) => c.kind !== 'head').map((c) => `${kw[c.kind] || c.kind} ${c.text}`).join(' ');
        if (tail && !jparts.some((c) => c.kind !== 'head')) throw new Error(`unsupported SQL: ${sql}`);
        if (chainTail) rest = '';
      } else {
      const j2 = /^\s*(?:(?:INNER|LEFT|RIGHT|FULL)\s+)?(?:OUTER\s+)?JOIN\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?\s+ON\s+([\s\S]+)$/i.exec(after);
      if (!j2) {
        if (/\bUSING\b/i.test(after)) throw new Error('USING is not supported');
        throw new Error('JOIN needs ON <left column> = <right column>');
      }
      if (/\bUSING\b/i.test(after) && !/\bON\b/i.test(after)) throw new Error('USING is not supported');
      const table2 = j2[1];
      const rightAlias = j2[2] || null;
      const jparts = splitSelectClauses(j2[3]);
      const kw0 = { where: 'WHERE', group: 'GROUP BY', having: 'HAVING', order: 'ORDER BY', limit: 'LIMIT' };
      let onText = (jparts.find((c) => c.kind === 'head') || {}).text || '';
      const onRest = jparts.filter((c) => c.kind !== 'head').map((c) => `${kw0[c.kind] || c.kind} ${c.text}`).join(' ');
      const step0 = splitChainStep(onText);
      if (step0) { chainTail = (step0.rest + ' ' + onRest).trim(); onText = step0.on; }
      if (/\s+AND\s+/i.test(onText)) throw new Error('only one equality ON predicate is supported: ON <left column> = <right column>');
      const onm = /^([\w.]+)\s*=\s*([\w.]+)$/.exec(onText);
      if (!onm) throw new Error('only equality joins are supported: ON <left column> = <right column>');
      // a self-join is allowed when both sides have a distinct alias; without
      // one the two sides would share a qualifier and no column could be told apart
      if (leftTable === table2) {
        if (!leftAlias || !rightAlias) throw new Error(`self-join needs distinct aliases: ${leftTable}`);
        if (leftAlias === rightAlias) throw new Error(`duplicate table alias: ${leftAlias}`);
      }
      const leftName = leftAlias || leftTable;
      const rightName = rightAlias || table2;
      if (leftName === rightName) throw new Error(`duplicate table alias: ${leftName}`);
      join = { table: table2, alias: rightAlias, kind: kind.toLowerCase(), on: [onm[1], onm[2]] };
      const kwb = { where: 'WHERE', group: 'GROUP BY', having: 'HAVING', order: 'ORDER BY', limit: 'LIMIT' };
      rest = jparts.filter((c) => c.kind !== 'head').map((c) => `${kwb[c.kind] || c.kind} ${c.text}`).join(' ');
      if (chainTail) rest = '';
      }
    } else if (/^\s*,/.test(rest)) {
      // the comma form: `FROM a, b` is a CROSS JOIN with no ON clause
      const cm = /^\s*,\s*(\w+)(?:\s+(?:AS\s+)?(\w+))?([\s\S]*)$/i.exec(rest);
      if (!cm) throw new Error(`unsupported SQL: ${sql}`);
      let table2 = cm[1];
      let rightAlias = cm[2] || null;
      let tail = (cm[3] || '').trim();
      if (rightAlias && RESERVED.test(rightAlias)) { tail = `${rightAlias} ${tail}`.trim(); rightAlias = null; }
      if (/^ON\b/i.test(tail)) throw new Error('CROSS JOIN does not take ON');
      if (/\bUSING\b/i.test(tail)) throw new Error('USING is not supported');
      if (/\bJOIN\b/i.test(tail) || tail.startsWith(',')) { chainTail = tail; tail = ''; }
      if (leftTable === table2) {
        if (!leftAlias || !rightAlias) throw new Error(`self-join needs distinct aliases: ${leftTable}`);
        if (leftAlias === rightAlias) throw new Error(`duplicate table alias: ${leftAlias}`);
      }
      const leftName = leftAlias || leftTable;
      const rightName = rightAlias || table2;
      if (leftName === rightName) throw new Error(`duplicate table alias: ${leftName}`);
      join = { table: table2, alias: rightAlias, kind: 'cross', on: null };
      const jparts = splitSelectClauses(tail);
      const kw = { where: 'WHERE', group: 'GROUP BY', having: 'HAVING', order: 'ORDER BY', limit: 'LIMIT' };
      rest = jparts.filter((c) => c.kind !== 'head').map((c) => `${kw[c.kind] || c.kind} ${c.text}`).join(' ');
      if (tail && !jparts.some((c) => c.kind !== 'head')) throw new Error(`unsupported SQL: ${sql}`);
      if (chainTail) rest = '';
    }
    // A three-table chain: after the first join (a JOIN ... ON ... or a comma
    // form), parse the second join the same way. Left-deep: the first pair is
    // joined, then the third table is joined to that result. The ON of the
    // second join may reference any of the three aliases.
    let join2 = null;
    if (join && chainTail) {
      const firstKind = join.kind === 'cross' ? 'cross' : 'on';
      let step = null;
      if (/^\s*,/.test(chainTail)) {
        const cm = /^\s*,\s*(\w+)(?:\s+(?:AS\s+)?(\w+))?([\s\S]*)$/i.exec(chainTail);
        if (!cm) throw new Error(`unsupported SQL: ${sql}`);
        step = { table: cm[1], alias: cm[2] || null, kind: 'cross', on: null, tail: (cm[3] || '').trim() };
        if (firstKind === 'on') throw new Error('CROSS JOIN and ON JOIN cannot be mixed in a chain');
      } else if (/^\s*CROSS\s+JOIN\b/i.test(chainTail)) {
        const cm = /^\s*CROSS\s+JOIN\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?([\s\S]*)$/i.exec(chainTail);
        if (!cm) throw new Error(`unsupported SQL: ${sql}`);
        step = { table: cm[1], alias: cm[2] || null, kind: 'cross', on: null, tail: (cm[3] || '').trim() };
        if (firstKind === 'on') throw new Error('CROSS JOIN and ON JOIN cannot be mixed in a chain');
      } else {
        const jm2 = /^\s*(?:(INNER|LEFT|RIGHT|FULL)\s+)?(?:OUTER\s+)?JOIN\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?\s+ON\s+([\s\S]+)$/i.exec(chainTail);
        if (!jm2) {
          if (/\bUSING\b/i.test(chainTail)) throw new Error('USING is not supported');
          throw new Error('JOIN needs ON <left column> = <right column>');
        }
        if (firstKind === 'cross') throw new Error('CROSS JOIN and ON JOIN cannot be mixed in a chain');
        const parts2 = splitSelectClauses(jm2[4]);
        let onText2 = (parts2.find((c) => c.kind === 'head') || {}).text || '';
        const kw2 = { where: 'WHERE', group: 'GROUP BY', having: 'HAVING', order: 'ORDER BY', limit: 'LIMIT' };
        let tail2 = parts2.filter((c) => c.kind !== 'head').map((c) => `${kw2[c.kind] || c.kind} ${c.text}`).join(' ');
        const step2 = splitChainStep(onText2);
        if (step2) { tail2 = (step2.rest + ' ' + tail2).trim(); onText2 = step2.on; }
        if (/\s+AND\s+/i.test(onText2)) throw new Error('only one equality ON predicate is supported: ON <left column> = <right column>');
        const onm2 = /^([\w.]+)\s*=\s*([\w.]+)$/.exec(onText2);
        if (!onm2) throw new Error('only equality joins are supported: ON <left column> = <right column>');
        step = { table: jm2[2], alias: jm2[3] || null, kind: (jm2[1] || 'INNER').toLowerCase(), on: [onm2[1], onm2[2]], tail: tail2 };
      }
      if (step.alias && RESERVED.test(step.alias)) { step.tail = `${step.alias} ${step.tail}`.trim(); step.alias = null; }
      if (/^ON\b/i.test(step.tail)) throw new Error('CROSS JOIN does not take ON');
      if (/\bUSING\b/i.test(step.tail)) throw new Error('USING is not supported');
      // a fourth table is the next out-set item
      if (/\bJOIN\b/i.test(step.tail) || /^\s*,/.test(step.tail)) throw new Error('only a three-table JOIN is supported');
      // aliases across the chain must be distinct; a self-join needs two
      // distinct aliases so its two sides can be told apart
      const names = [leftAlias || leftTable, join.alias || join.table, step.alias || step.table];
      for (let i = 0; i < 2; i++) {
        for (let k = i + 1; k < 3; k++) {
          if (names[i] === names[k]) throw new Error(`duplicate table alias: ${names[i]}`);
        }
      }
      if (step.table === leftTable && !(leftAlias && step.alias)) throw new Error(`self-join needs distinct aliases: ${leftTable}`);
      if (step.table === join.table && !(join.alias && step.alias)) throw new Error(`self-join needs distinct aliases: ${join.table}`);
      join2 = { table: step.table, alias: step.alias, kind: step.kind, on: step.on };
      const kw3 = { where: 'WHERE', group: 'GROUP BY', having: 'HAVING', order: 'ORDER BY', limit: 'LIMIT' };
      rest = splitSelectClauses(step.tail).filter((c) => c.kind !== 'head').map((c) => `${kw3[c.kind] || c.kind} ${c.text}`).join(' ');
    }
    const clauses = splitSelectClauses(rest);
    let projections = null; // null means SELECT *
    if (projText !== '*') {
      projections = splitTopLevel(projText, ',').map(parseProjection);
      if (!projections.length) throw new Error(`unsupported SQL: ${sql}`);
    }
    const st = { kind: 'select', table: leftTable, alias: leftAlias, join, joins: join ? (join2 ? [join, join2] : [join]) : [], where: null, groupBy: null, having: null, order: null, limit: null, projections, distinct };
    for (const c of clauses) {
      if (c.kind === 'where') {
        if (!c.text) throw new Error(`unsupported SQL: ${sql}`);
        st.where = parseWhere(c.text);
      } else if (c.kind === 'group') {
        st.groupBy = splitTopLevel(c.text, ',').map((x) => {
          // an ordinal names a projected column or expression (never an aggregate)
          if (/^\d+$/.test(x)) {
            const n = Number(x);
            const p = projections && n >= 1 ? projections[n - 1] : null;
            if (!p || p.kind === 'agg') throw new Error(`GROUP BY ordinal must name a projected column or expression: ${x}`);
            return p.kind === 'expr' ? p.text : p.name;
          }
          const e = exprOf(x);
          if (e) return `${e.fn}(${e.col})`;
          if (!/^[\w.]+$/.test(x)) throw new Error(`GROUP BY expression is not supported: ${x}`);
          return x;
        });
        if (!st.groupBy.length) throw new Error('GROUP BY needs a column');
      } else if (c.kind === 'having') {
        st.having = parseHaving(c.text);
      } else if (c.kind === 'order') {
        st.order = splitTopLevel(c.text, ',').map((item) => {
          if (/^\d+$/.test(item)) throw new Error(`ORDER BY ordinal is not supported: ${item}`);
          // NULLS FIRST/LAST is parsed per item; an unknown NULLS direction
          // is still rejected by name
          if (/\bNULLS\b/i.test(item) && !/\bNULLS\s+(FIRST|LAST)\b/i.test(item)) {
            throw new Error(`ORDER BY NULLS FIRST/LAST is not supported: ${item}`);
          }
          const om = /^([\w.]+)(?:\s+(ASC|DESC))?(?:\s+NULLS\s+(FIRST|LAST))?$/i.exec(item);
          if (!om) throw new Error(`unsupported ORDER BY: ${item}`);
          return { col: om[1], dir: (om[2] || 'ASC').toUpperCase(), nulls: om[3] ? om[3].toUpperCase() : null };
        });
      } else if (c.kind === 'limit') {
        if (!/^\d+$/.test(c.text)) throw new Error(`bad LIMIT: ${c.text}`);
        st.limit = Number(c.text);
      }
    }
    const grouped = st.groupBy || (projections && projections.some((p) => p.kind === 'agg'));
    if (st.having && !grouped) throw new Error('HAVING needs GROUP BY or an aggregate');
    // DISTINCT ON keeps the first row per key in ORDER BY order, so the key
    // must be the leading sort columns and an ORDER BY must exist
    if (st.distinct && st.distinct.on) {
      if (!st.order) throw new Error('DISTINCT ON needs ORDER BY');
      for (let i = 0; i < st.distinct.on.length; i++) {
        if (!st.order[i] || st.order[i].col !== st.distinct.on[i]) {
          throw new Error(`DISTINCT ON columns must be the leading ORDER BY columns: ${st.distinct.on[i]}`);
        }
      }
    }
    return st;
  }
  throw new Error(`unsupported SQL: ${sql}`);
}

// A sorted key map over the primary key. The index only narrows the keys a
// scan must visit; snapshot visibility and "newest visible version" are still
// decided per version by the caller, so an index scan can never return a
// dirty, too-new, or superseded row. Rebuilt lazily when the table changes.
class KeyIndex {
  constructor(tbl, keyCol) {
    this.tbl = tbl;
    // a single column is kept as a scalar key (slice 4-9 image shape); two
    // or more columns use an array key compared element-wise.
    this.keyCols = Array.isArray(keyCol) ? keyCol : [keyCol];
    this.keyCol = this.keyCols[0];
    this.composite = this.keyCols.length > 1;
    this.pk = tbl.columns.findIndex((c) => c.pk);
    this.version = -1;
    this.keys = [];
    this.hasNull = false; // any NULL key? the streaming cursor's O(1) guard
    this.nullCount = 0; // how many keys are NULL: the cursor starts at that end
    this.nullIndex = -1; // position of the NULL key in the sorted keys, -1 if none
    this.keyReads = 0; // index key entries touched, for the slice-29 key-read bench
    this.byKey = new Map(); // Map key: scalar for a single column, JSON for composite
  }

  _mapKey(k) { return this.composite ? JSON.stringify(k) : k; }

  _sync() {
    if (this.version === this.tbl.version) return;
    this.byKey = new Map();
    this.keys = [];
    this.hasNull = false;
    this.nullCount = 0;
    for (const t of this.tbl.tuples) {
      if (t.table !== this.tbl.name) continue;
      const k = this.composite ? this.keyCols.map((c) => t.values[c]) : t.values[this.keyCol];
      const mk = this._mapKey(k);
      if (!this.byKey.has(mk)) {
        this.byKey.set(mk, []); this.keys.push(k);
        if (k === null || k === undefined) { this.hasNull = true; this.nullCount++; }
      }
      this.byKey.get(mk).push(t);
    }
    this.keys.sort(compareKey);
    this.nullIndex = this.keys.indexOf(null);
    this.version = this.tbl.version;
  }

  _bound(where, pkName, low, high) {
    // compare-based so a TEXT key bounds correctly too (Math.max on strings
    // yields NaN); null means unbounded on that side.
    const up = (cur, v) => (cur === null || compare(v, cur) > 0 ? v : cur);
    const down = (cur, v) => (cur === null || compare(v, cur) < 0 ? v : cur);
    for (const p of where) {
      if (p.col !== pkName) continue;
      if (p.op === 'eq') { low = up(low, p.value); high = down(high, p.value); }
      else if (p.op === 'gt' || p.op === 'gte') low = up(low, p.value);
      else if (p.op === 'lt' || p.op === 'lte') high = down(high, p.value);
    }
    return { low, high };
  }

  // Entries for the on-disk page image: sorted by key, version chains as
  // plain {xmin, xmax, values} records (no object identity on disk).
  entries() {
    this._sync();
    return this.keys.map((k) => ({
      key: k,
      versions: this.byKey.get(this._mapKey(k)).map((t) => ({ xmin: t.xmin, xmax: t.xmax, values: t.values })),
    }));
  }

  // Install entries read from the index page image (no heap scan). The
  // entries are copies: visibility only reads xmin/xmax/values.
  load(entries) {
    this.byKey = new Map();
    this.keys = [];
    this.hasNull = false;
    this.nullCount = 0;
    for (const e of entries) {
      // Slice 44: a key whose version chain is too large for one page is
      // written as consecutive parts (part/of). Parts arrive in page order,
      // so appending keeps the chain in its original order.
      const mk = this._mapKey(e.key);
      let tuples = this.byKey.get(mk);
      if (!tuples) {
        tuples = [];
        this.byKey.set(mk, tuples);
        this.keys.push(e.key);
        if (e.key === null || e.key === undefined) { this.hasNull = true; this.nullCount++; }
      }
      for (const v of e.versions) tuples.push({ table: this.tbl.name, xmin: v.xmin, xmax: v.xmax, values: v.values });
    }
    this.keys.sort(compareKey);
    this.nullIndex = this.keys.indexOf(null);
    this.version = this.tbl.version;
  }

  // Keys inside the predicate bounds, with their version chains. For a
  // composite key the predicates must constrain the leading column(s): a
  // full prefix (equality on every column, or equality on the leading ones
  // plus a range on the next) bounds the key range; a trailing column alone
  // does not. Values are compared lexicographically in column order.
  range(where) {
    this._sync();
    if (!this.composite) {
      const keyName = this.tbl.columns[this.keyCol].name;
      const { low, high } = this._bound(where, keyName, null, null);
      const out = [];
      for (const k of this.keys) {
        if (low !== null && compare(k, low) < 0) continue;
        if (high !== null && compare(k, high) > 0) continue;
        out.push({ key: k, tuples: this.byKey.get(k) });
      }
      return out;
    }
    const names = this.keyCols.map((c) => this.tbl.columns[c].name);
    const eq = new Array(names.length).fill(null);
    let rangeAt = -1;
    let low = null;
    let high = null;
    for (let i = 0; i < names.length; i++) {
      const preds = where.filter((p) => p.col === names[i]);
      if (!preds.length) break;
      const eqPreds = preds.filter((p) => p.op === 'eq');
      if (eqPreds.length) {
        const v = eqPreds[0].value;
        if (preds.some((p) => p.op === 'eq' && compare(p.value, v) !== 0)) return []; // contradictory
        eq[i] = v;
        continue;
      }
      const b = this._bound(preds, names[i], null, null);
      if (b.low === null && b.high === null) break; // only != predicates
      rangeAt = i;
      low = b.low;
      high = b.high;
      break;
    }
    if (eq[0] === null && rangeAt !== 0) return []; // no bound on the leading column
    const out = [];
    for (const k of this.keys) {
      let ok = true;
      for (let i = 0; i < eq.length; i++) {
        if (eq[i] !== null && compare(k[i], eq[i]) !== 0) { ok = false; break; }
      }
      if (!ok) continue;
      if (rangeAt >= 0) {
        if (low !== null && compare(k[rangeAt], low) < 0) continue;
        if (high !== null && compare(k[rangeAt], high) > 0) continue;
      }
      out.push({ key: k, tuples: this.byKey.get(this._mapKey(k)) });
    }
    return out;
  }
}

class Snapshot {
  constructor(db, xid, committed) {
    this.db = db;
    this.xid = xid;
    // capture the committed set at snapshot time: a later commit must not be
    // visible through this snapshot even though the tuple list is shared
    this.committed = committed ? new Set(committed) : new Set(db.committed);
    this._closed = false;
    this.db.liveSnapshots.add(this);
  }
  // Plan for a SELECT: an index scan when a predicate on the primary key can
  // bound the range, otherwise a heap scan. The index never decides
  // visibility — it only narrows which keys to look at.
  _plan(table, where) {
    const tbl = this.db.tables.get(table);
    if (!tbl) throw new Error(`no such table: ${table}`);
    const pk = tbl.columns.findIndex((c) => c.pk);
    if (pk >= 0 && where) {
      const pkName = tbl.columns[pk].name;
      for (const p of where) {
        if (p.col === pkName) return { plan: 'index', column: pkName, pk };
      }
    }
    // one secondary index at most: a bounded predicate on its column
    // narrows the scan to that key range instead of walking the heap.
    if (where) {
      for (const cols of tbl.secondary || []) {
        const names = cols.split(',');
        const first = names[0];
        // the leading column must be bounded (=, <, <=, >, >=), not just !=
        const lead = where.find((p) => p.col === first && p.op !== 'ne');
        if (!lead) {
          // slice 42: a single-column secondary index still serves a `!=`-only
          // projection — the index holds every key, so the scan walks all of
          // them (every page, no seek) and re-checks the predicate per tuple.
          // Every predicate must be on that indexed column; a predicate on
          // another column has no index to read. A composite index needs a
          // real bound on the leading column, so `!=`-only there stays on
          // the heap.
          if (names.length === 1 && where.every((p) => p.col === first)) {
            return { plan: 'secondary-index', column: first, key: cols, pk, neScan: true };
          }
          continue;
        }
        // every leading column before the first non-equality predicate must
        // be an equality predicate (a full prefix lookup)
        let ok = true;
        for (let i = 1; i < names.length; i++) {
          const p = where.find((x) => x.col === names[i] && x.op !== 'ne');
          if (!p) break;
          if (p.op !== 'eq') break;
          const prevEq = where.find((x) => x.col === names[i - 1] && x.op === 'eq');
          if (!prevEq) { ok = false; break; }
        }
        if (!ok) continue;
        return { plan: 'secondary-index', column: first, key: cols, pk };
      }
    }
    return { plan: 'seq', column: where ? where[0].col : null, pk };
  }

  // Visible current row for one key, using only that key's versions.
  _visibleVersion(tuples, pk, t) {
    for (const u of tuples) {
      if (u !== t && this._visible(u) && u.xmin > t.xmin) return null;
    }
    return t;
  }

  // visible versions of every row in a table, newest version per primary key
  _rows(table, where) {
    const tbl = this.db.tables.get(table);
    if (!tbl) throw new Error(`no such table: ${table}`);
    const pk = tbl.columns.findIndex((c) => c.pk);
    if (where) {
      for (const p of where) {
        if (tbl.columns.findIndex((c) => c.name === p.col) < 0) throw new Error(`no such column: ${p.col}`);
      }
    }
    const out = [];
    const plan = this._plan(table, where);
    const matches = (t) => !where || where.every((p) => {
      const idx = tbl.columns.findIndex((c) => c.name === p.col);
      return matchPredicate(t.values[idx], p);
    });
    if (plan.plan === 'index') {
      // sorted key map: only keys inside the predicate's bounds are visited
      for (const { tuples } of this.db._index(table).range(where)) {
        for (const t of tuples) {
          if (!this._visible(t)) continue;
          if (!matches(t)) continue;
          if (pk >= 0 && !this._visibleVersion(tuples, pk, t)) continue;
          out.push(t);
        }
      }
      return out;
    }
    if (plan.plan === 'secondary-index') {
      // the secondary index narrows the keys; visibility and "newest visible
      // version per primary key" are still decided per tuple, exactly as the
      // heap scan does, so a superseded or in-flight version cannot surface.
      // slice 40: the newest-version check reads the primary-key index chain
      // (one map lookup) instead of walking the heap tuple list, so a
      // projection that only needs indexed columns never fetches a heap row.
      const primary = pk >= 0 ? this.db._index(table) : null;
      if (primary) primary._sync();
      // slice 42: a `!=`-only scan has no bound, so it reads every page of
      // the image; the walk is counted in `pagesVisited` (header directory
      // page + each data page) instead of claiming a seek.
      if (plan.neScan) this.db._walkIndexPages(table, plan.column);
      for (const { tuples } of this.db._index(table, plan.column).range(where)) {
        for (const t of tuples) {
          if (!this._visible(t)) continue;
          if (!matches(t)) continue;
          if (primary) {
            const chain = primary.byKey.get(primary._mapKey(t.values[pk])) || [];
            if (!this._visibleVersion(chain, pk, t)) continue;
          } else if (pk >= 0) {
            this.db.heapRowsFetched++;
            if (tbl.tuples.some((u) => u !== t && u.table === table
              && u.values[pk] === t.values[pk] && this._visible(u) && u.xmin > t.xmin)) continue;
          }
          out.push(t);
        }
      }
      return out;
    }
    for (const t of tbl.tuples) {
      if (t.table !== table) continue;
      this.db.heapRowsScanned++;
      this.db.heapRowsFetched++;
      if (!this._visible(t)) continue;
      if (!matches(t)) continue;
      if (pk >= 0) {
        // only the newest visible version of a key is the current row
        const newer = tbl.tuples.some((u) => u !== t && u.table === table && u.values[pk] === t.values[pk]
          && this._visible(u) && u.xmin > t.xmin);
        if (newer) continue;
      }
      out.push(t);
    }
    return out;
  }
  // Slice 37: count visible rows from the index only. Walks the key chains
  // inside the predicate range (or every key when there is no WHERE) and
  // applies the same visibility + newest-visible-version rules as `_rows`;
  // the heap tuple list is never touched and `heapRowsScanned` does not move.
  // One key read is counted per key entered, like the ordered cursor.
  _indexCount(table, col, where) {
    const tbl = this.db.tables.get(table);
    const pk = tbl.columns.findIndex((c) => c.pk);
    const idx = this.db._index(table, col);
    idx._sync();
    // a `!=`-only predicate has no range bound, so walk every key and let
    // the per-tuple predicate re-check below exclude the value(s).
    const onlyNe = where && where.every((p) => p.op === 'ne');
    const range = where && !onlyNe
      ? idx.range(where)
      : idx.keys.map((k) => ({ key: k, tuples: idx.byKey.get(idx._mapKey(k)) }));
    // the key range is only a bound; the predicates are re-checked on the
    // tuple's own values exactly as `_rows` does (a `>` bound is inclusive
    // in `_bound`, and a range on the leading key can leave a predicate on
    // another indexed column unsatisfied).
    const matches = (t) => !where || where.every((p) => {
      const ci = tbl.columns.findIndex((c) => c.name === p.col);
      return matchPredicate(t.values[ci], p);
    });
    // A secondary-index key chain holds one entry per row that ever had that
    // key, so "newest visible version" cannot be decided inside the chain: a
    // row whose key changed leaves its old version here and its new one in
    // another chain. The primary-key index chain (also in memory, one map
    // lookup per tuple) holds every version of the row, so the same rule the
    // heap scan applies is answered from the index without reading the heap.
    const primary = col === undefined ? null : this.db._index(table);
    if (primary) primary._sync();
    let count = 0;
    for (const { tuples } of range) {
      idx.keyReads++;
      for (const t of tuples) {
        if (!this._visible(t)) continue;
        if (!matches(t)) continue;
        if (pk >= 0) {
          if (primary) {
            const chain = primary.byKey.get(primary._mapKey(t.values[pk])) || [];
            if (!this._visibleVersion(chain, pk, t)) continue;
          } else if (!this._visibleVersion(tuples, pk, t)) continue;
        }
        count++;
      }
    }
    return count;
  }

  _visible(t) {
    // a tuple is visible only when its creating transaction is COMMITTED and
    // its xmin precedes this snapshot; an in-flight insert (xmin >= xid) is not
    return this.committed.has(t.xmin) && t.xmin < this.xid
      && (t.xmax === 0 || t.xmax >= this.xid || !this.committed.has(t.xmax));
  }
  // Rows in the order the secondary index supplies: non-NULL keys in index
  // order (reversed for DESC), NULLs placed per the explicit NULLS clause or
  // the default (last for ASC, first for DESC), ties broken on the primary
  // key ascending — the same order compareItem + the sort's tie-break give.
  // Stops as soon as `limit` rows are collected.
  // The streaming cursor: index `limit` keys only, in ASC key order or the
  // reverse cursor for DESC, and stop as soon as `limit` rows are collected.
  // Only when the index carries NO NULL key: then the NULL placement can
  // never matter (no key to place), and the stop is exact for both
  // directions — no NULL placement to solve, the first `limit` keys are the
  // answer. Any NULL key falls back to the slice-28 whole-key-list walk.
  _indexOrderedRowsStream(table, col, dir, limit, nulls) {
    const tbl = this.db.tables.get(table);
    const pk = tbl.columns.findIndex((c) => c.pk);
    const idx = this.db._index(table, col);
    idx._sync();
    const asc = dir !== 'DESC';
    // NULL placement (slice 30): the sorted map puts the NULL key first
    // (compare(null, x) < 0), and compareItem's rule is NULLs last for ASC,
    // first for DESC unless the clause says otherwise. So the cursor is:
    //   NULLs first  → NULL key(s) first, then the non-NULL keys in dir
    //   NULLs last   → the non-NULL keys in dir, then NULL key(s)
    // It never walks past the key that fills the limit.
    const nullsFirst = nulls ? nulls === 'FIRST' : !asc;
    const n = idx.keys.length;
    const m = n - idx.nullCount; // non-NULL keys: positions 0..m-1, NULL key(s) after
    const out = [];
    for (let i = 0; i < n && out.length < limit; i++) {
      idx.keyReads++;
      // the sorted map puts NULL key(s) after the non-NULL keys (compare
      // stringifies null to 'null'), so the non-NULL run is [0, m) and the
      // NULL key sits at m..n-1. NULLs first starts at the NULL run; NULLs
      // last walks the non-NULL run in the sort direction, then NULL.
      let pos;
      if (nullsFirst) {
        pos = i < idx.nullCount ? m + i : (asc ? i - idx.nullCount : m - 1 - (i - idx.nullCount));
      } else {
        pos = i < m ? (asc ? i : m - 1 - i) : m + (i - m);
      }
      const k = idx.keys[pos];
      const tuples = idx.byKey.get(idx._mapKey(k)) || [];
      const visible = [];
      for (const t of tuples) {
        if (!this._visible(t)) continue;
        if (pk >= 0 && tbl.tuples.some((u) => u !== t && u.table === table
          && u.values[pk] === t.values[pk] && this._visible(u) && u.xmin > t.xmin)) continue;
        visible.push(t);
      }
      visible.sort((a, b) => (pk >= 0 ? compare(a.values[pk], b.values[pk]) : 0));
      for (const t of visible) {
        if (out.length >= limit) break;
        out.push(t);
      }
    }
    return out;
  }

  // Slice 33: read the index in the first key's order, stream each distinct
  // first-key group's rows sorted by the second key (ties on the primary
  // key ascending — the same order compareItem + the sort tie-break give),
  // and stop as soon as `limit` rows are collected. One index key is read
  // per group entered, not the whole key list. Snapshot visibility and the
  // newest-visible-version rule are decided per tuple, exactly as `_rows`.
  _indexOrderedMerge(table, plan, limit) {
    const tbl = this.db.tables.get(table);
    const pk = tbl.columns.findIndex((c) => c.pk);
    const idx = this.db._index(table, plan.col);
    idx._sync();
    // a NULL-bearing first key is not merged (indexMergeOf only passes the
    // no-NULL case, and the NULL key sorts after the non-NULL run anyway)
    if (idx.hasNull) return null;
    const ci2 = tbl.columns.findIndex((c) => c.name === plan.col2);
    const cmp2 = (x, y) => {
      const c = compareItem(x.values[ci2], y.values[ci2], plan.dir2, plan.nulls2);
      if (c !== 0) return c;
      return pk >= 0 ? compare(x.values[pk], y.values[pk]) : 0;
    };
    const out = [];
    const keys = mergeRangeKeys(idx, plan);
    for (let i = 0; i < keys.length && out.length < limit; i++) {
      idx.keyReads++;
      const k = keys[i];
      const tuples = idx.byKey.get(idx._mapKey(k)) || [];
      const visible = [];
      for (const t of tuples) {
        if (!this._visible(t)) continue;
        if (pk >= 0 && tbl.tuples.some((u) => u !== t && u.table === table
          && u.values[pk] === t.values[pk] && this._visible(u) && u.xmin > t.xmin)) continue;
        visible.push(t);
      }
      visible.sort(cmp2);
      for (const t of visible) {
        if (out.length >= limit) break;
        out.push(t);
      }
    }
    return out;
  }

  _indexOrderedRows(table, col, dir, nulls, limit) {
    const tbl = this.db.tables.get(table);
    const pk = tbl.columns.findIndex((c) => c.pk);
    const idx = this.db._index(table, col);
    idx._sync();
    // no NULL key in the index: the streaming cursor stops at `limit` in
    // both directions. The guard is O(1) (KeyIndex.hasNull) — the keys
    // array is never scanned to check it.
    // slice 30: the cursor handles a NULL key too — it starts at the NULL
    // end when the clause wants NULLs first and at the non-NULL end when it
    // wants them last, so it still stops at `limit`. The slice-28 whole-key
    // walk remains for the one case the cursor cannot start from: a NULL key
    // that is not the sorted map's last key (nullIndex is not n - nullCount).
    // Both guards are O(1).
    if (!idx.hasNull || idx.nullIndex === idx.keys.length - idx.nullCount) {
      return this._indexOrderedRowsStream(table, col, dir, limit, nulls);
    }
    // the moment a NULL placement could be needed, walk the whole key list
    // (slice 28): NULLs are placed per the clause or the ASC/DESC default
    const nonNull = idx.keys.filter((k) => k !== null && k !== undefined);
    idx.keyReads += idx.keys.length; // the whole key list is walked
    const hasNull = nonNull.length !== idx.keys.length;
    const asc = dir !== 'DESC';
    const nullsFirst = nulls ? nulls === 'FIRST' : !asc;
    const parts = [];
    if (hasNull && nullsFirst) parts.push(null);
    const keys = asc ? nonNull : nonNull.slice().reverse();
    for (const k of keys) parts.push(k);
    if (hasNull && !nullsFirst) parts.push(null);
    const out = [];
    for (const k of parts) {
      if (out.length >= limit) break;
      const tuples = idx.byKey.get(idx._mapKey(k)) || [];
      const visible = [];
      for (const t of tuples) {
        if (!this._visible(t)) continue;
        if (pk >= 0 && tbl.tuples.some((u) => u !== t && u.table === table
          && u.values[pk] === t.values[pk] && this._visible(u) && u.xmin > t.xmin)) continue;
        visible.push(t);
      }
      visible.sort((a, b) => (pk >= 0 ? compare(a.values[pk], b.values[pk]) : 0));
      for (const t of visible) {
        if (out.length >= limit) break;
        out.push(t);
      }
    }
    return out;
  }

  query(sql) {
    const st = parseStatement(sql);
    if (st.kind !== 'select') throw new Error('snapshot.query takes SELECT');
    const tbl = this.db.tables.get(st.table);
    if (st.join) return this._joinedQuery(tbl, st);
    // a qualified name in a single-table query is allowed when it names that table
    const qualName = st.alias || st.table;
    const unqual = (ref) => {
      if (!ref.includes('.')) return ref;
      const [q, c] = ref.split('.');
      if (q !== qualName) throw new Error(`unknown table qualifier: ${q}`);
      return c;
    };
    if (st.projections) {
      for (const p of st.projections) {
        if (p.kind === 'col') p.name = unqual(p.name);
        else if (p.kind === 'expr') { p.col = unqual(p.col); p.text = `${p.fn}(${p.col})`; }
      }
    }
    if (st.where) for (const w of st.where) w.col = unqual(w.col);
    if (st.groupBy) st.groupBy = st.groupBy.map((g) => {
      const e = exprOf(g);
      if (e) return `${e.fn}(${unqual(e.col)})`;
      return unqual(g);
    });
    // an ordered secondary index can supply both the rows and their order
    // for the one shape it covers, so the heap read is skipped entirely
    const idxOrder = indexOrderOf(st, tbl);
    let idxMerge = idxOrder ? null : indexMergeOf(st, tbl);
    if (idxMerge) {
      // a NULL-bearing first key keeps its prior path (top-N heap / cursor)
      const midx = this.db._index(st.table, idxMerge.col);
      midx._sync();
      if (midx.hasNull) idxMerge = null;
      // slice 34: decline the merge when the first group alone is larger
      // than the bound relative to LIMIT (it would sort that whole group)
      else if (mergeFirstGroupExceeds(midx, st.limit, idxMerge)) idxMerge = null;
    }
    // slice 37: an index-only COUNT(*) never reads the heap at all
    const idxCount = indexCountOf(st, tbl);
    if (idxCount) {
      const c = this._indexCount(st.table, idxCount.col, st.where && st.where.length ? st.where : null);
      const row = {};
      for (const p of st.projections) row[p.out] = c;
      return [row];
    }
    const rows = (idxOrder || idxMerge) ? null : this._rows(st.table, st.where);
    const grouped = st.groupBy || (st.projections && st.projections.some((p) => p.kind === 'agg' || p.kind === 'expr'));
    if (grouped) return this._groupedQuery(tbl, rows, st);
    // plain SELECT: sort every surviving row, then limit — unless a LIMIT
    // bounds an ORDER BY with no DISTINCT, in which case a top-N heap keeps
    // only the best `limit` rows and the full sort is skipped. The index (if
    // any) only narrowed which rows were read; ordering is still in memory.
    let out = rows;
    if (idxOrder) {
      // the ordered index read replaces both the heap read and the sort
      out = this._indexOrderedRows(st.table, idxOrder.col, idxOrder.dir, idxOrder.nulls, st.limit);
    } else if (idxMerge) {
      // slice 33: the merge reads the first key's index and streams each
      // group by the second key; it stops at the LIMIT
      out = this._indexOrderedMerge(st.table, idxMerge, st.limit);
    } else if (st.order) {
      for (const o of st.order) {
        o.col = unqual(o.col);
        if (tbl.columns.findIndex((c) => c.name === o.col) < 0) throw new Error(`no such column: ${o.col}`);
      }
      const pk = tbl.columns.findIndex((c) => c.pk);
      // resolve each ORDER BY column once, not on every comparison: the
      // comparator runs O(n log k) times with a heap and O(n log n) with the
      // full sort, and a findIndex per item per comparison dominated both
      const ords = st.order.map((o) => ({
        ci: tbl.columns.findIndex((c) => c.name === o.col),
        dir: o.dir,
        nulls: o.nulls,
      }));
      const cmp = (a, b) => {
        for (const o of ords) {
          const c = compareItem(a.values[o.ci], b.values[o.ci], o.dir, o.nulls);
          if (c !== 0) return c;
        }
        // ties break on the primary key ascending
        return pk >= 0 ? compare(a.values[pk], b.values[pk]) : 0;
      };
      out = usesTopN(st) ? topN(rows, st.limit, cmp) : [...rows].sort(cmp);
    }
    // DISTINCT projects the selected columns (so the distinct tuple is the
    // selected tuple); a plain SELECT keeps its all-columns row shape.
    let rowsOut = out.map((t) => {
      const row = {};
      if (st.distinct && st.projections) {
        for (const p of st.projections) {
          const ci = tbl.columns.findIndex((c) => c.name === p.name);
          row[p.out] = ci >= 0 ? t.values[ci] : null;
        }
      } else {
        tbl.columns.forEach((c, i) => { row[c.name] = t.values[i]; });
      }
      return row;
    });
    if (st.distinct) rowsOut = applyDistinct(rowsOut, st);
    if (st.limit !== null) rowsOut = rowsOut.slice(0, st.limit);
    return rowsOut;
  }

  // INNER JOIN of two tables on one equality. Each side is read with its own
  // snapshot-visible rows (the left with its WHERE predicates, the right with
  // its own), then nested loops over the left rows compare the join keys.
  // There is no hash join, no join ordering and no index-driven join: the
  // only index use is the ordinary access path for each side's own WHERE.
  _joinedQuery(tbl, st) {
    // slice 45: the first-step ordering decision. For a three-table INNER
    // chain whose middle table connects both ends, the chain is walked from
    // the end with the smaller row estimate (ties and other shapes keep the
    // written order). The executor and explain()/joinPlanOf both read the
    // same orderedChain(), so the reported plan is the executed plan.
    st = orderedChain(st, this.db).st;
    // A chain is one to three tables. The first pair is joined, then each
    // later table is joined to that accumulated result: left-deep, fully
    // materialised, no index-driven join, no reordering. A step whose ON is
    // a single equality builds a hash table on the right side and probes it
    // with the accumulated rows; a CROSS step has no key and stays the
    // nested loop. The hash table is entirely in memory (no spill, no bound).
    const joins = st.joins && st.joins.length ? st.joins : (st.join ? [st.join] : []);
    const sides = [{ qual: st.alias || st.table, tbl, alias: st.alias || st.table, table: st.table, kind: null, on: null }];
    for (const j of joins) {
      const t = this.db.tables.get(j.table);
      if (!t) throw new Error(`no such table: ${j.table}`);
      sides.push({ qual: j.alias || j.table, tbl: t, alias: j.alias || j.table, table: j.table, kind: j.kind, on: j.on });
    }
    // ref() resolves a qualified or unqualified column across every side:
    // one match wins, more than one is `ambiguous column`, none is
    // `no such column`, and an unknown qualifier stays named
    const ref = (raw) => {
      if (raw.includes('.')) {
        const i = raw.indexOf('.');
        const q = raw.slice(0, i);
        const c = raw.slice(i + 1);
        const side = sides.find((x) => x.qual === q);
        if (!side) throw new Error(`unknown table qualifier: ${q}`);
        const idx = side.tbl.columns.findIndex((x) => x.name === c);
        if (idx < 0) throw new Error(`no such column: ${raw}`);
        return { side, idx };
      }
      const hits = sides.filter((x) => x.tbl.columns.some((c) => c.name === raw));
      if (!hits.length) throw new Error(`no such column: ${raw}`);
      if (hits.length > 1) throw new Error(`ambiguous column: ${raw}`);
      return { side: hits[0], idx: hits[0].tbl.columns.findIndex((c) => c.name === raw) };
    };
    // WHERE: when every join is INNER a predicate may filter its own side's
    // scan (same result, fewer rows). With any outer join or CROSS the
    // predicate must run after the whole chain, or a NULL-filled row would
    // survive a predicate its missing side never met.
    const pushDown = sides.every((x) => x.kind === null || x.kind === 'inner');
    const whereBySide = sides.map(() => []);
    const allWheres = [];
    for (const w of st.where || []) {
      const r = ref(w.col);
      const e = { qual: r.side.qual, idx: r.idx, col: r.side.tbl.columns[r.idx].name, op: w.op, value: w.value };
      whereBySide[sides.indexOf(r.side)].push(e);
      allWheres.push(e);
    }
    // the ON equality of each join must connect the new table to an earlier
    // side (one column from each); a CROSS join has no key at all
    const keys = sides.map((side) => {
      if (!side.on) return null;
      const a = ref(side.on[0]);
      const b = ref(side.on[1]);
      const i = sides.indexOf(side);
      if (a.side.qual === b.side.qual) {
        if (i === 1) throw new Error(`join must connect ${sides[0].qual} and ${sides[1].qual}`);
        throw new Error(`join must connect ${side.qual} and an earlier table`);
      }
      const aIsNew = a.side === side;
      const bIsNew = b.side === side;
      // exactly one column must belong to the table being joined; two
      // earlier columns (or two columns of the new table) do not connect it
      if (aIsNew === bIsNew) {
        if (i === 1) throw new Error(`join must connect ${sides[0].qual} and ${sides[1].qual}`);
        throw new Error(`join must connect ${side.qual} and an earlier table`);
      }
      const earlier = aIsNew ? b : a;
      const added = aIsNew ? a : b;
      // slice 31/32: a step whose added column carries a single-column
      // secondary index probes that index per accumulated row. Step 0 and
      // step 1 (the second join) both do; a composite index is not probed.
      const indexCol = secondarySingleColumn(side.tbl, side.tbl.columns[added.idx].name)
        ? side.tbl.columns[added.idx].name : null;
      return { earlier, added, indexCol };
    });
    // each join step's index probe flag lives on the side object so the
    // executor and joinPlanOf agree on when it applies (same predicate)
    for (let i = 1; i < sides.length; i++) {
      sides[i].onIndex = keys[i] !== null && keys[i].indexCol !== null;
      sides[i].indexCol = sides[i].onIndex ? keys[i].indexCol : null;
    }
    // slice 43: is the probe side's projection covered by its single-column
    // index? Only then does the probe read the index instead of the heap: the
    // ON column is the index column (it is probed) and every projected
    // column of that side must be that same column. SELECT * (no projection
    // list) is never covered, and an aggregate/expression projection goes
    // through the grouped path. The BUILD side is untouched by this — a
    // covering probe says nothing about the other side's heap rows.
    const covering = sides.map((side) => {
      if (!side.onIndex || !st.projections || !st.projections.length) return false;
      if (st.projections.some((p) => p.kind !== 'col')) return false;
      const idxCol = side.tbl.columns.findIndex((c) => c.name === side.indexCol);
      const own = st.projections.map((p) => ref(p.name)).filter((r) => r.side === side);
      if (!own.length) return false;
      return own.every((r) => r.idx === idxCol);
    });
    // nested loop, left-deep: accumulate the joined rows stage by stage
    let joined = null;
    for (let i = 0; i < sides.length; i++) {
      const side = sides[i];
      const scanWhere = pushDown && whereBySide[i].length ? whereBySide[i] : null;
      // the index probe reads the right side's tuples straight from the
      // index, so it does not need the full scan for an INNER/LEFT first
      // step; RIGHT/FULL still need the unmatched rows from the scan.
      const probeOnly = i >= 1 && side.onIndex && (side.kind === 'inner' || side.kind === 'left');
      const rows = probeOnly ? null : this._rows(side.table, scanWhere);
      if (i === 0) {
        joined = rows.map((t) => ({ [side.qual]: t }));
        continue;
      }
      const next = [];
      if (side.kind === 'cross') {
        // cartesian product: the accumulated rows are the outer loop and the
        // new table is the inner loop. A NULL key is an ordinary value.
        for (const row of joined) for (const rt of rows) next.push({ ...row, [side.qual]: rt });
        joined = next;
        continue;
      }
      const { earlier, added } = keys[i];
      const keyVal = (row) => (row[earlier.side.qual] ? row[earlier.side.qual].values[earlier.idx] : null);
      if (i >= 1 && side.onIndex) {
        // index-driven join (slice 31/32): probe the right side's single-column
        // secondary index once per accumulated row, instead of scanning the
        // whole right table. The index only narrows which tuples to look at;
        // visibility and the newest-visible-version rule are still checked
        // per tuple, exactly like _rows. LEFT/RIGHT/FULL keep their NULL-fill
        // and the matched set makes the unmatched-right pass linear. A NULL
        // key is skipped on both sides (NULL = anything is unknown).
        const idx = this.db._index(side.table, side.indexCol);
        idx._sync();
        const pk = pkOf(side.tbl);
        // the newest-visible-version rule, precomputed once for the right
        // table (same rule as _rows, same O(M) scan, not O(M) per probe)
        const superseded = new Set();
        if (pk >= 0) {
          const newest = new Map();
          for (const u of side.tbl.tuples) {
            if (u.table !== side.table || !this._visible(u)) continue;
            const pkv = u.values[pk];
            const prev = newest.get(pkv);
            if (!prev) newest.set(pkv, u);
            else if (u.xmin > prev.xmin) { superseded.add(prev); newest.set(pkv, u); }
            else superseded.add(u);
          }
        }
        const matchedRight = new Set();
        const cover = covering[i];
        const walked = new Set(); // distinct probe keys already read from the image
        for (const row of joined) {
          const lv = keyVal(row);
          if (lv === null || lv === undefined) {
            if (side.kind === 'left' || side.kind === 'full') next.push({ ...row, [side.qual]: null });
            continue;
          }
          idx.keyReads++;
          // slice 43: a covering probe reads the key's slot from the on-disk
          // index image (the directory page + the page it points at are
          // counted in pagesVisited), so the read is a real page walk and not
          // a claimed seek. Once per distinct key; the tuple chain itself is
          // the same in-memory chain the slice-31/32 path used.
          if (cover) {
            const mk = idx._mapKey(lv);
            if (!walked.has(mk)) {
              walked.add(mk);
              this.db.indexLookup(side.table, side.indexCol, lv);
            }
          }
          const tuples = idx.byKey.get(idx._mapKey(lv)) || [];
          let matched = false;
          for (const t of tuples) {
            if (!this._visible(t)) continue;
            if (superseded.has(t)) continue;
            // a WHERE pushed into the right side's scan still filters the
            // probed tuples: same predicate, same result as the full scan
            if (scanWhere && !scanWhere.every((p) => matchPredicate(t.values[p.idx], p))) continue;
            // slice 43: a non-covering probe still resolves the row from the
            // heap (its projection needs a column the index does not carry),
            // so count it. The covering probe reads the index and counts 0.
            if (!cover) this.db.heapRowsFetched++;
            matched = true;
            matchedRight.add(t);
            next.push({ ...row, [side.qual]: t });
          }
          if (!matched && (side.kind === 'left' || side.kind === 'full')) {
            next.push({ ...row, [side.qual]: null });
          }
        }
        if (side.kind === 'right' || side.kind === 'full') {
          for (const rt of rows) {
            if (matchedRight.has(rt)) continue;
            const m = {};
            for (const s2 of sides) m[s2.qual] = null;
            m[side.qual] = rt;
            next.push(m);
          }
        }
      } else if (i === 1) {
        // hash join on the first step only, built on the RIGHT side. Slice 25
        // built on the smaller side instead; measured, that lost at N=200/
        // 1000/2000 because re-emitting left-major order costs more than the
        // smaller table saves, so the default is the slice 24 plan again and
        // the heuristic survives as `explain().buildSide` only. The key is
        // normalised with String() to match compare()'s cross-type equality;
        // NULL keys are skipped on both sides because NULL = anything is
        // unknown. Buckets keep the right side's scan order, so output order
        // is left-major with no re-emit pass. The table is fully materialised
        // in memory — no spill, no memory bound.
        const matchedRight = new Set();
        const table = new Map();
        for (let r = 0; r < rows.length; r++) {
          const rv = rows[r].values[added.idx];
          if (rv === null || rv === undefined) continue;
          const k = String(rv);
          const bucket = table.get(k);
          if (bucket) bucket.push(r); else table.set(k, [r]);
        }
        for (const row of joined) {
          const lv = keyVal(row);
          // an equality with NULL is unknown, so a NULL key never matches
          const bucket = lv === null || lv === undefined ? null : table.get(String(lv));
          if (bucket) {
            for (const r of bucket) {
              matchedRight.add(r);
              next.push({ ...row, [side.qual]: rows[r] });
            }
          } else if (side.kind === 'left' || side.kind === 'full') {
            // LEFT / FULL: an unmatched accumulated row is kept once, with
            // every new column NULL — the NULL-fill covers the new side only
            next.push({ ...row, [side.qual]: null });
          }
        }
        // RIGHT / FULL: a new-side row that matched no accumulated row is
        // kept once, with every earlier column NULL — the exact mirror of
        // the LEFT fill, and the matched set keeps this pass linear too
        if (side.kind === 'right' || side.kind === 'full') {
          for (let r = 0; r < rows.length; r++) {
            if (matchedRight.has(r)) continue;
            const m = {};
            for (const s2 of sides) m[s2.qual] = null;
            m[side.qual] = rows[r];
            next.push(m);
          }
        }
      } else {
        // later steps stay the nested loop: the accumulated rows are the
        // outer loop and the new table is the inner loop
        for (const row of joined) {
          const lv = keyVal(row);
          let matched = false;
          for (const rt of rows) {
            const rv = rt.values[added.idx];
            // an equality with NULL is unknown, so a NULL key never matches
            if (lv === null || rv === null || lv === undefined || rv === undefined) continue;
            if (compare(lv, rv) !== 0) continue;
            matched = true;
            next.push({ ...row, [side.qual]: rt });
          }
          // LEFT / FULL: an unmatched accumulated row is kept once, with every
          // new column NULL — the NULL-fill covers the new side only
          if (!matched && (side.kind === 'left' || side.kind === 'full')) next.push({ ...row, [side.qual]: null });
        }
        // RIGHT / FULL: a new-side row that matched no accumulated row is kept
        // once, with every earlier column NULL — the exact mirror of the LEFT fill
        if (side.kind === 'right' || side.kind === 'full') {
          for (const rt of rows) {
            const rv = rt.values[added.idx];
            const matched = joined.some((row) => {
              const lv = keyVal(row);
              return !(lv === null || rv === null || lv === undefined || rv === undefined) && compare(lv, rv) === 0;
            });
            if (!matched) {
              const m = {};
              for (const s2 of sides) m[s2.qual] = null;
              m[side.qual] = rt;
              next.push(m);
            }
          }
        }
      }
      joined = next;
    }
    // WHERE after the chain (outer joins / CROSS): a predicate over the final
    // row, so a NULL-filled column fails it unless it matches
    if (!pushDown && allWheres.length) {
      for (let i = joined.length - 1; i >= 0; i--) {
        const j = joined[i];
        let keep = true;
        for (const w of allWheres) {
          const t = j[w.qual];
          if (!matchPredicate(t ? t.values[w.idx] : null, w)) { keep = false; break; }
        }
        if (!keep) joined.splice(i, 1);
      }
    }
    // GROUP BY / aggregates over the joined rows: same rules as the
    // single-table grouped path, with names resolved through the chain's ref()
    if (st.groupBy || (st.projections && st.projections.some((p) => p.kind === 'agg'))) {
      return this._groupedJoinQuery(sides, joined, st, ref);
    }
    // SELECT * lists each side's columns in chain order, all qualified
    let projections = st.projections;
    if (!projections) {
      projections = [];
      for (const side of sides) {
        for (const c of side.tbl.columns) {
          projections.push({ kind: 'col', name: `${side.qual}.${c.name}`, out: `${side.qual}.${c.name}` });
        }
      }
    }
    const resolved = projections.map((p) => {
      const r = ref(p.name);
      return { out: p.out, side: r.side, idx: r.idx };
    });
    // ORDER BY sorts the joined rows themselves, so an ordering column need
    // not be projected; a NULL-filled side sorts as NULL.
    let sorted = joined;
    if (st.order) {
      const orders = st.order.map((o) => {
        const p = projections.find((x) => x.out === o.col);
        if (p) {
          const r = ref(p.name);
          return { side: r.side, idx: r.idx, dir: o.dir, nulls: o.nulls };
        }
        const r = ref(o.col);
        return { side: r.side, idx: r.idx, dir: o.dir, nulls: o.nulls };
      });
      const val = (j, o) => {
        const t = j[o.side.qual];
        return t ? t.values[o.idx] : null;
      };
      const cmp = (x, y) => {
        for (const o of orders) {
          const c = compareItem(val(x, o), val(y, o), o.dir, o.nulls);
          if (c !== 0) return c;
        }
        return 0;
      };
      sorted = usesTopN(st) ? topN(joined, st.limit, cmp) : [...joined].sort(cmp);
    }
    // project last: a NULL-filled side contributes NULL for every column
    let out = sorted.map((j) => {
      const row = {};
      for (const p of resolved) {
        const t = j[p.side.qual];
        row[p.out] = t ? t.values[p.idx] : null;
      }
      return row;
    });
    if (st.distinct) out = applyDistinct(out, st);
    if (st.limit !== null) out = out.slice(0, st.limit);
    return out;
  }

  // GROUP BY (or an aggregate without GROUP BY) over the joined rows. The
  // grouping is a hash map keyed by the group columns; the rows are the
  // fully materialised joined rows (no streaming, no spill). A NULL-filled
  // right side is simply a NULL value for that column, so COUNT(right.col)
  // skips it while COUNT(*) counts the row. Aggregates ignore NULLs and an
  // empty set gives COUNT 0 and NULL for the rest, exactly as in the
  // single-table grouped path.
  _groupedJoinQuery(sides, joined, st, ref) {
    const gcols = st.groupBy || [];
    if (!st.projections && gcols.length) throw new Error('SELECT * with GROUP BY is not supported');
    if (!gcols.length && st.projections && st.projections.some((p) => p.kind === 'col' || p.kind === 'expr')) {
      throw new Error('a column must appear in GROUP BY or be inside an aggregate');
    }
    // a group item is a plain column or a LOWER/UPPER expression over one;
    // expressions are evaluated per joined row and matched by their text
    const gres = gcols.map((g) => {
      const e = exprOf(g);
      if (e) {
        const r = ref(e.col);
        return { text: g, side: r.side, idx: r.idx, fn: e.fn, col: e.col };
      }
      const r = ref(g);
      return { text: g, side: r.side, idx: r.idx, fn: null };
    });
    const same = (a, b) => a.side.qual === b.side.qual && a.idx === b.idx;
    const inGroup = (r, text) => gres.some((g) => same(g, r) && (text === undefined || g.text === text));
    // validate projections
    for (const p of st.projections || []) {
      if (p.kind === 'col') {
        const r = ref(p.name);
        if (!inGroup(r, p.name)) throw new Error(`column ${p.name} must appear in GROUP BY or be inside an aggregate`);
      } else if (p.kind === 'expr') {
        const r = ref(p.col);
        if (!inGroup(r, p.text)) throw new Error(`column ${p.text} must appear in GROUP BY or be inside an aggregate`);
      } else if (p.col !== null) {
        ref(p.col);
      }
    }
    // hash the groups
    const val = (j, side, idx) => {
      const t = j[side.qual];
      return t ? t.values[idx] : null;
    };
    const gval = (j, g) => {
      const v = val(j, g.side, g.idx);
      return g.fn ? exprValue(g.fn, v, g.col) : v;
    };
    const groups = new Map();
    for (const j of joined) {
      const key = gres.map((g) => gval(j, g));
      const mk = JSON.stringify(key);
      if (!groups.has(mk)) groups.set(mk, { key, rows: [] });
      groups.get(mk).rows.push(j);
    }
    if (!gres.length && !groups.size) groups.set('[]', { key: [], rows: [] });
    let list = [...groups.values()].sort((a, b) => {
      for (let i = 0; i < gres.length; i++) {
        const c = compareOrder(a.key[i], b.key[i]);
        if (c !== 0) return c;
      }
      return 0;
    });
    // HAVING: an aggregate over the group, or an aggregate alias from the
    // select list; a plain column alias is not an aggregate
    if (st.having) {
      resolveHaving(st.having, (h) => {
        const p = (st.projections || []).find((x) => x.out === h.alias);
        if (!p || p.kind !== 'agg') {
          throw new Error(`HAVING needs an aggregate comparison, or an aggregate alias from the select list: ${h.alias}`);
        }
        h.fn = p.fn;
        h.col = p.col;
      });
      // an aggregate column must exist on the table
      const check = (n) => {
        if (n.t === 'and' || n.t === 'or') { check(n.l); check(n.r); }
        else if (n.t === 'not') check(n.x);
        else if (n.col !== null) ref(n.col);
      };
      check(st.having);
      list = list.filter((grp) => evalHaving(st.having, (fn, col) => this._aggJoined(grp.rows, fn, col, ref)));
    }
    const projected = list.map((grp) => {
      const row = {};
      for (const p of st.projections) {
        if (p.kind === 'col') {
          const r = ref(p.name);
          const gi = gres.findIndex((g) => same(g, r) && g.text === p.name);
          row[p.out] = grp.key[gi];
        } else if (p.kind === 'expr') {
          const r = ref(p.col);
          const gi = gres.findIndex((g) => same(g, r) && g.text === p.text);
          row[p.out] = grp.key[gi];
        } else {
          row[p.out] = this._aggJoined(grp.rows, p.fn, p.col, ref);
        }
      }
      return row;
    });
    let out = projected;
    if (st.order) {
      const keys = st.order.map((o) => {
        // an output name or alias is the row key; otherwise a qualified
        // group column is accepted and mapped to the projection it produced
        if (projected.length ? o.col in projected[0] : (st.projections || []).some((p) => p.out === o.col)) {
          return { key: o.col, dir: o.dir, nulls: o.nulls };
        }
        const p = (st.projections || []).find((x) => (x.kind === 'col' && x.name === o.col) || (x.kind === 'expr' && x.text === o.col));
        if (p) return { key: p.out, dir: o.dir, nulls: o.nulls };
        if (projected.length) throw new Error(`no such column: ${o.col}`);
        return { key: o.col, dir: o.dir, nulls: o.nulls };
      });
      const cmp = (a, b) => {
        for (const k of keys) {
          const c = compareItem(a[k.key], b[k.key], k.dir, k.nulls);
          if (c !== 0) return c;
        }
        return 0;
      };
      out = usesTopN(st) ? topN(projected, st.limit, cmp) : [...projected].sort(cmp);
    }
    if (st.distinct) out = applyDistinct(out, st);
    if (st.limit !== null) out = out.slice(0, st.limit);
    return out;
  }

  // One aggregate over joined rows: COUNT(*) counts the joined rows,
  // COUNT(col) / SUM / MIN / MAX / AVG ignore NULLs (including a NULL-filled
  // right side of a LEFT JOIN); SUM and AVG require numbers; AVG is a float.
  _aggJoined(rows, fn, col, ref) {
    if (col === null) return rows.length;
    const r = ref(col);
    const vals = rows
      .map((j) => (j[r.side.qual] ? j[r.side.qual].values[r.idx] : null))
      .filter((v) => v !== null && v !== undefined);
    if (fn === 'COUNT') return vals.length;
    if (fn === 'SUM' || fn === 'AVG') {
      for (const v of vals) {
        if (typeof v !== 'number') throw new Error(`${fn} requires numeric values: ${col}`);
      }
      if (!vals.length) return null;
      const sum = vals.reduce((a, b) => a + b, 0);
      return fn === 'SUM' ? sum : sum / vals.length;
    }
    if (!vals.length) return null;
    let best = vals[0];
    for (const v of vals) {
      const c = compare(v, best);
      if (fn === 'MIN' ? c < 0 : c > 0) best = v;
    }
    return best;
  }

  // GROUP BY (or an aggregate without GROUP BY) over the visible rows.
  // Groups are ordered by their key ascending with NULLs last, then HAVING
  // filters, then the projected rows are sorted and limited. A group key is
  // compared with the same comparator as ORDER BY.
  _groupedQuery(tbl, rows, st) {
    if (!st.groupBy && st.projections && st.projections.some((p) => p.kind === 'col' || p.kind === 'expr')) {
      throw new Error('a column must appear in GROUP BY or be inside an aggregate');
    }
    const gcols = st.groupBy || [];
    // a group item is either a plain column or a LOWER/UPPER expression; the
    // expression is evaluated per row, never stored, and matched by its text
    const gitems = gcols.map((g) => {
      const e = exprOf(g);
      if (e) {
        if (tbl.columns.findIndex((c) => c.name === e.col) < 0) throw new Error(`no such column: ${e.col}`);
        return { text: g, expr: e };
      }
      if (tbl.columns.findIndex((c) => c.name === g) < 0) throw new Error(`no such column: ${g}`);
      return { text: g, expr: null };
    });
    const gval = (t, it) => {
      if (!it.expr) return t.values[tbl.columns.findIndex((c) => c.name === it.text)];
      return exprValue(it.expr.fn, t.values[tbl.columns.findIndex((c) => c.name === it.expr.col)], it.expr.col);
    };
    const inGroup = (text) => gitems.some((it) => it.text === text);
    if (st.projections) {
      for (const p of st.projections) {
        if (p.kind === 'agg') {
          if (p.col !== null && tbl.columns.findIndex((c) => c.name === p.col) < 0) throw new Error(`no such column: ${p.col}`);
        } else if (p.kind === 'expr') {
          if (tbl.columns.findIndex((c) => c.name === p.col) < 0) throw new Error(`no such column: ${p.col}`);
          if (!inGroup(p.text)) throw new Error(`column ${p.text} must appear in GROUP BY or be inside an aggregate`);
        } else if (!inGroup(p.name)) {
          throw new Error(`column ${p.name} must appear in GROUP BY or be inside an aggregate`);
        }
      }
    } else if (gcols.length) {
      throw new Error('SELECT * with GROUP BY is not supported');
    }
    const groups = new Map();
    for (const t of rows) {
      const key = gitems.map((it) => gval(t, it));
      const mk = JSON.stringify(key);
      if (!groups.has(mk)) groups.set(mk, { key, rows: [] });
      groups.get(mk).rows.push(t);
    }
    // no GROUP BY means exactly one group, even when zero rows matched, so
    // COUNT(*) is 0 and the other aggregates are NULL
    if (!gcols.length && !groups.size) groups.set('[]', { key: [], rows: [] });
    let list = [...groups.values()].sort((a, b) => {
      for (let i = 0; i < gitems.length; i++) {
        const c = compareOrder(a.key[i], b.key[i]);
        if (c !== 0) return c;
      }
      return 0;
    });
    if (st.having) {
      // resolve every aggregate alias once, then evaluate the boolean tree
      // for each group: AND/OR/NOT with parentheses already parsed
      resolveHaving(st.having, (h) => {
        const p = (st.projections || []).find((x) => x.out === h.alias);
        if (!p || p.kind !== 'agg') throw new Error(`HAVING needs an aggregate comparison: ${h.alias}`);
        h.fn = p.fn;
        h.col = p.col;
      });
      const check = (n) => {
        if (n.t === 'and' || n.t === 'or') { check(n.l); check(n.r); }
        else if (n.t === 'not') check(n.x);
        else if (n.col !== null && tbl.columns.findIndex((c) => c.name === n.col) < 0) throw new Error(`no such column: ${n.col}`);
      };
      check(st.having);
      list = list.filter((grp) => evalHaving(st.having, (fn, col) => this._aggValue(tbl, grp.rows, fn, col)));
    }
    const projected = list.map((grp) => {
      const row = {};
      for (const p of st.projections) {
        if (p.kind === 'col') row[p.out] = grp.key[gitems.findIndex((it) => it.text === p.name)];
        else if (p.kind === 'expr') row[p.out] = grp.key[gitems.findIndex((it) => it.text === p.text)];
        else row[p.out] = this._aggValue(tbl, grp.rows, p.fn, p.col);
      }
      return row;
    });
    let out = projected;
    if (st.order) {
      for (const o of st.order) {
        if (!(o.col in (projected[0] || {})) && st.projections.every((p) => p.out !== o.col)) {
          throw new Error(`no such column: ${o.col}`);
        }
      }
      const cmp = (a, b) => {
        for (const o of st.order) {
          const c = compareItem(a[o.col], b[o.col], o.dir, o.nulls);
          if (c !== 0) return c;
        }
        return 0;
      };
      out = usesTopN(st) ? topN(projected, st.limit, cmp) : [...projected].sort(cmp);
    }
    if (st.distinct) out = applyDistinct(out, st);
    if (st.limit !== null) out = out.slice(0, st.limit);
    return out;
  }

  // One aggregate over a set of rows: COUNT(*) counts rows, COUNT(col) /
  // SUM / MIN / MAX / AVG ignore NULLs; SUM and AVG require numbers; AVG is
  // always a float; an empty set gives COUNT 0 and NULL for the others.
  _aggValue(tbl, rows, fn, col) {
    if (col === null) return rows.length;
    const ci = tbl.columns.findIndex((c) => c.name === col);
    if (ci < 0) throw new Error(`no such column: ${col}`);
    const vals = rows.map((t) => t.values[ci]).filter((v) => v !== null && v !== undefined);
    if (fn === 'COUNT') return vals.length;
    if (fn === 'SUM' || fn === 'AVG') {
      for (const v of vals) {
        if (typeof v !== 'number') throw new Error(`${fn} requires numeric values: ${col}`);
      }
      if (!vals.length) return null;
      const sum = vals.reduce((a, b) => a + b, 0);
      return fn === 'SUM' ? sum : sum / vals.length;
    }
    if (!vals.length) return null;
    let best = vals[0];
    for (const v of vals) {
      const c = compare(v, best);
      if (fn === 'MIN' ? c < 0 : c > 0) best = v;
    }
    return best;
  }
  close() {
    this._closed = true;
    this.db.liveSnapshots.delete(this);
  }
}

class Transaction {
  constructor(db) {
    this.db = db;
    this.xid = db._allocXid();
    this.ops = []; // {kind, table, values, pk}
    this.done = false;
    this.writes = new Map(); // `${table}\u0000${pk}` -> xmin of version this tx saw/created
  }
  exec(sql) {
    if (this.done) throw new Error('transaction already finished');
    const st = parseStatement(sql);
    const tbl = this.db.tables.get(st.table);
    if (st.kind === 'create') {
      this.db._createTable(st.table, st.columns);
      this.ops.push({ kind: 'create', table: st.table, columns: st.columns });
      return;
    }
    if (!tbl) throw new Error(`no such table: ${st.table}`);
    if (st.kind === 'index') {
      for (const col of st.columns) {
        const c = tbl.columns.find((x) => x.name === col);
        if (!c) throw new Error(`no such column: ${col}`);
        if (c.pk) throw new Error(`column ${col} is already the primary key index`);
      }
      if (new Set(st.columns).size !== st.columns.length) throw new Error('duplicate column in index');
      tbl.secondary = tbl.secondary || [];
      const key = st.columns.join(',');
      if (tbl.secondary.length && !tbl.secondary.includes(key)) {
        throw new Error('only one secondary index is supported');
      }
      if (!tbl.secondary.includes(key)) tbl.secondary.push(key);
      tbl.version += 1;
      this.ops.push({ kind: 'index', table: st.table, columns: st.columns });
      return;
    }
    const pk = tbl.columns.findIndex((c) => c.pk);
    const findVisible = (where) => {
      const preds = Array.isArray(where) ? where : [where];
      for (const p of preds) {
        if (tbl.columns.findIndex((c) => c.name === p.col) < 0) throw new Error(`no such column: ${p.col}`);
      }
      return tbl.tuples.filter((t) => t.table === st.table && this._visibleIn(t)
        && preds.every((p) => matchPredicate(t.values[tbl.columns.findIndex((c) => c.name === p.col)], p))
        && !tbl.tuples.some((u) => u !== t && u.table === st.table && u.values[pk] === t.values[pk]
          && this._visibleIn(u) && u.xmin > t.xmin));
    };
    if (st.kind === 'insert') {
      const t = { table: st.table, xmin: this.xid, xmax: 0, values: st.values.slice() };
      tbl.tuples.push(t);
      tbl.version += 1;
      this.ops.push({ kind: 'insert', table: st.table, values: st.values.slice() });
      if (pk >= 0) this.writes.set(`${st.table}\u0000${st.values[pk]}`, { base: 0 });
      return;
    }
    if (st.kind === 'update') {
      for (const t of findVisible([st.where])) {
        t.xmax = this.xid;
        const values = t.values.slice();
        for (const [col, val] of st.sets) {
          const ci = tbl.columns.findIndex((c) => c.name === col);
          if (ci < 0) throw new Error(`no such column: ${col}`);
          values[ci] = val;
        }
        const nt = { table: st.table, xmin: this.xid, xmax: 0, values };
        tbl.tuples.push(nt);
        tbl.version += 1;
        this.ops.push({ kind: 'update', table: st.table, where: st.where, values, oldXmin: t.xmin });
        if (pk >= 0) this.writes.set(`${st.table}\u0000${t.values[pk]}`, { base: t.xmin });
      }
      return;
    }
    if (st.kind === 'delete') {
      for (const t of findVisible([st.where])) {
        if (t.xmin === this.xid) {
          // created and deleted in this same transaction: no version at all,
          // and the insert op must not be replayed
          tbl.tuples = tbl.tuples.filter((u) => u !== t);
          tbl.version += 1;
          this.ops = this.ops.filter((op) => !(op.kind === 'insert' && op.table === st.table
            && JSON.stringify(op.values) === JSON.stringify(t.values)));
          if (pk >= 0) this.writes.delete(`${st.table}\u0000${t.values[pk]}`);
          continue;
        }
        t.xmax = this.xid;
        this.ops.push({ kind: 'delete', table: st.table, where: st.where, oldXmin: t.xmin });
        if (pk >= 0) this.writes.set(`${st.table}\u0000${t.values[pk]}`, { base: t.xmin });
      }
      return;
    }
    throw new Error(`unsupported in transaction: ${sql}`);
  }
  _visibleIn(t) {
    // read-your-own-writes, plus versions committed before us; an xmax set by
    // a still-uncommitted transaction does not hide the row from us (that is
    // the concurrent-update case first-committer-wins resolves at commit)
    return (t.xmin === this.xid || this.db.committed.has(t.xmin))
      && (t.xmin === this.xid || t.xmin < this.xid)
      && (t.xmax === 0 || t.xmax >= this.xid || t.xmax === this.xid
        || !this.db.committed.has(t.xmax));
  }
  commit() {
    if (this.done) throw new Error('transaction already finished');
    // First-committer-wins: for every row this tx wrote, the newest committed
    // version must still be the one this transaction saw (or wrote itself).
    for (const [key, w] of this.writes) {
      const [table, pkVal] = key.split('\u0000');
      const tbl = this.db.tables.get(table);
      const pk = tbl.columns.findIndex((c) => c.pk);
      // first-committer-wins: if another committed transaction produced a
      // version of this key newer than the one we based our write on, we lost
      const newer = tbl.tuples.some((t) => t.table === table && t.values[pk] === parseLiteral(pkVal)
        && this.db.committed.has(t.xmin) && t.xmin > w.base && t.xmin !== this.xid);
      if (newer) throw new Error(`WRITE_CONFLICT on ${table} ${pkVal}`);
    }
    this.db._commit(this);
    this.done = true;
  }
  rollback() {
    if (this.done) throw new Error('transaction already finished');
    this.db._rollback(this);
    this.done = true;
  }
}

export class Database {
  static open(file, opts = {}) {
    const db = new Database(file);
    try {
      db._load(opts);
    } catch (err) {
      if (opts.recover && err instanceof HeapChecksumError) return Database._recover(file, opts);
      throw err;
    }
    return db;
  }

  // Rebuild heap.pages from the WAL after a checksum failure: start from an
  // empty heap, replay every record from LSN 0 (ignoring checkpointLsn, since
  // the heap is the thing being rebuilt), then flush a clean image.
  static _recover(file, opts) {
    const db = new Database(file);
    db.recovering = true;
    db._load(opts);
    db.recovering = false;
    db._flushHeap();
    db._writeMeta();
    return db;
  }

  constructor(file) {
    this.file = file;
    this.dir = file.replace(/\.db$/, '') + '.pgmvcc';
    this.tables = new Map(); // name -> {columns, tuples}
    this.nextXid = 1;
    this.nextLsn = 1;
    this.nextPage = 0;
    this.appliedLsn = 0;
    this.checkpointLsn = 0; // everything up to this lsn is durable in the heap
    this.committed = new Set(); // xids of committed transactions
    this.liveSnapshots = new Set(); // snapshots that pin a read xid for vacuum()
    this.indexes = new Map(); // table -> KeyIndex (lazy, versioned)
    this.indexSources = new Map(); // table -> 'disk' | 'rebuilt' | 'memory'
    this.indexWrites = new Map(); // slot -> {pagesWritten, pagesTotal} for the last flush
    // slice 36: where an index image came from, counted distinctly. A replay
    // from the WAL is not a rebuild from the heap, and a per-page repair is
    // not a whole-image rebuild.
    this.indexReplayed = new Map(); // slot -> 1 when the image was restored from the WAL
    this.indexRepaired = new Map(); // slot -> {pagesRepaired, pagesTotal} for the last load
    this.indexRebuilt = new Map(); // slot -> 1 when the image was rebuilt from the heap
    this.walIndexPending = new Map(); // slot -> true once the latest index image is in the WAL
    this.walIndex = new Map(); // slot -> {appliedLsn, pages} latest index image seen in the WAL
    this.walReplayed = 0; // heap records replayed from the WAL on this open
    this.heapRowsScanned = 0; // slice 34: rows visited by a full heap scan (the top-N fallback)
    this.heapRowsFetched = 0; // slice 40: heap tuples read to resolve newest-visible-version
    this.pagesVisited = 0; // slice 41: index pages read by indexLookup
    this.walFd = null;
    this.heapFd = null;
    this._open = false;
  }

  // ---- lifecycle -------------------------------------------------------

  _load(opts = {}) {
    mkdirSync(this.dir, { recursive: true });
    const metaPath = join(this.dir, 'meta.json');
    const heapPath = join(this.dir, 'heap.pages');
    const walPath = join(this.dir, 'wal.log');
    this.metaPath = metaPath;
    this.heapPath = heapPath;
    this.walPath = walPath;
    this.dirPath = this.dir;
    if (existsSync(metaPath)) {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      this.appliedLsn = meta.appliedLsn;
      this.nextXid = meta.nextXid;
      this.nextPage = meta.nextPage;
      this.committed = new Set(meta.committed || []);
      this.savedSecondary = meta.secondary || {};
      this.checkpointLsn = meta.checkpointLsn !== undefined ? meta.checkpointLsn : meta.appliedLsn;
      this.nextLsn = meta.appliedLsn + 1;
    }
    if (this.recovering) {
      // drop the corrupt heap, then replay the whole WAL from lsn 0
      this.tables = new Map();
      this.committed = new Set();
      this.appliedLsn = 0;
      this.nextLsn = 1;
      this.checkpointLsn = 0;
      writeFileSync(heapPath, '');
    } else if (existsSync(heapPath)) this._readHeap();
    for (const [name, cols] of Object.entries(this.savedSecondary || {})) {
      const t = this.tables.get(name);
      if (t) t.secondary = cols.slice();
    }
    if (existsSync(walPath)) this._replayWal();
    this.heapFd = openSync(heapPath, 'a+');
    this.walFd = openSync(walPath, 'a+');
    this._open = true;
  }

  _readHeap() {
    const buf = readFileSync(this.heapPath);
    if (buf.length % PAGE_SIZE !== 0) {
      throw new HeapChecksumError(`heap.pages is not a whole number of pages (${buf.length} bytes)`,
        { page: Math.floor(buf.length / PAGE_SIZE), code: 'HEAP_PAGE_TRUNCATED' });
    }
    const pages = buf.length / PAGE_SIZE;
    for (let p = 0; p < pages; p++) {
      const page = buf.subarray(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
      const body = page.subarray(0, PAGE_SIZE - HEAP_TRAILER);
      const trailer = page.subarray(PAGE_SIZE - HEAP_TRAILER).toString('utf8');
      // A zero trailer means a page written before slice 9: accept it, the
      // page is rewritten with a checksum on the next flush. Any other
      // value must equal the CRC32 of the page body.
      if (trailer !== '\u0000'.repeat(HEAP_TRAILER) && trailer !== crc32(body).toString(16).padStart(8, '0')) {
        throw new HeapChecksumError(`heap.pages page ${p} failed its CRC32 check (stored ${trailer}, computed ${crc32(body).toString(16).padStart(8, '0')})`,
          { page: p, code: 'HEAP_CHECKSUM_MISMATCH' });
      }
      const chunk = body.toString('utf8').replace(/\u0000+$/, '').trim();
      if (!chunk) continue;
      const rec = JSON.parse(chunk);
      for (const t of rec.tuples) {
        if (!this.tables.has(rec.table)) this.tables.set(rec.table, { name: rec.table, columns: rec.columns, tuples: [], version: 0 });
        this.tables.get(rec.table).tuples.push(t);
        this.tables.get(rec.table).version += 1;
      }
    }
  }

  // A WAL line is a framed record: {"lsn":N,"len":bytes,"crc":"hex","payload":{xid,commit,ops}}.
  // Replay stops at the first frame that is incomplete, fails to parse, has the
  // wrong payload length, or fails its CRC32 — a crash mid-append leaves
  // exactly such a tail — and the segment is truncated back to the last whole
  // frame so the next append starts on a boundary. Legacy unframed lines
  // (plain {lsn, xid, commit, ops}) are still accepted.
  _replayWal() {
    const buf = readFileSync(this.walPath);
    let offset = 0;
    let valid = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl < 0) break; // partial last line
      const lineBuf = buf.subarray(offset, nl);
      const line = lineBuf.toString('utf8');
      let rec;
      try { rec = JSON.parse(line); } catch { break; }
      let payload = rec;
      if (rec.payload !== undefined) {
        const text = JSON.stringify(rec.payload);
        if (rec.len !== Buffer.byteLength(text, 'utf8')) break;
        if (crc32(Buffer.from(text, 'utf8')).toString(16).padStart(8, '0') !== rec.crc) break;
        payload = rec.payload;
      }
      if (payload.lsn === undefined) payload = { ...payload, lsn: rec.lsn };
      // slice 36: an index-page frame is not a transaction. It carries the
      // page image for a slot at a given appliedLsn and is collected for
      // _loadIndex; it must not move appliedLsn or the committed set. It is
      // read before the lsn skip because it carries the applied lsn itself.
      const idxOps = (payload.ops || []).filter((op) => op.kind === 'index-page');
      if (idxOps.length) {
        for (const op of idxOps) {
          const slot = `${op.table}\u0000${op.column || ''}`;
          const cur = this.walIndex.get(slot);
          if (!cur || op.appliedLsn >= cur.appliedLsn) {
            this.walIndex.set(slot, { appliedLsn: op.appliedLsn, pages: op.pages });
          }
        }
        offset = nl + 1;
        valid = offset;
        continue;
      }
      if (rec.lsn <= this.appliedLsn) { offset = nl + 1; valid = offset; continue; }
      if (!payload.commit) { offset = nl + 1; valid = offset; continue; }
      for (const op of payload.ops) this._applyOp(op);
      this.walReplayed += 1;
      this.committed.add(payload.xid);
      this.appliedLsn = rec.lsn;
      this.nextLsn = Math.max(this.nextLsn, rec.lsn + 1);
      this.nextXid = Math.max(this.nextXid, payload.xid + 1);
      offset = nl + 1;
      valid = offset;
    }
    if (valid < buf.length) truncateSync(this.walPath, valid);
    if (!this.recovering) this._writeMeta();
  }

  _applyOp(op) {
    if (op.kind === 'index-page') return;
    if (op.kind === 'create') {
      if (!this.tables.has(op.table)) this.tables.set(op.table, { name: op.table, columns: op.columns, tuples: [], version: 0, secondary: [] });
      return;
    }
    if (op.kind === 'index') {
      const t = this.tables.get(op.table);
      if (t) {
        t.secondary = t.secondary || [];
        const key = (op.columns || [op.column]).join(',');
        if (!t.secondary.includes(key)) t.secondary.push(key);
      }
      return;
    }
    const tbl = this.tables.get(op.table);
    if (!tbl) throw new Error(`WAL references unknown table: ${op.table}`);
    const pk = tbl.columns.findIndex((c) => c.pk);
    if (op.kind === 'insert') {
      // idempotent replay: a crash between the heap flush and the meta write
      // must not insert the same record twice
      const dup = tbl.tuples.some((t) => t.table === op.table && t.xmin === op.xid
        && JSON.stringify(t.values) === JSON.stringify(op.values));
      if (!dup) { tbl.tuples.push({ table: op.table, xmin: op.xid, xmax: 0, values: op.values }); tbl.version += 1; }
    } else if (op.kind === 'update') {
      const old = tbl.tuples.find((t) => t.table === op.table && t.xmin === op.oldXmin && t.xmax === op.xid);
      if (old) old.xmax = op.xid;
      const dup = tbl.tuples.some((t) => t.table === op.table && t.xmin === op.xid
        && JSON.stringify(t.values) === JSON.stringify(op.values));
      if (!dup) { tbl.tuples.push({ table: op.table, xmin: op.xid, xmax: 0, values: op.values }); tbl.version += 1; }
    } else if (op.kind === 'delete') {
      const old = tbl.tuples.find((t) => t.table === op.table && t.xmin === op.oldXmin && t.xmax === op.xid);
      if (old) old.xmax = op.xid;
    }
    void pk;
  }

  _writeMeta() {
    writeFileSync(this.metaPath, JSON.stringify({
      appliedLsn: this.appliedLsn, checkpointLsn: this.checkpointLsn,
      nextXid: this.nextXid, nextPage: this.nextPage,
      committed: [...this.committed],
      secondary: Object.fromEntries([...this.tables].filter(([, t]) => (t.secondary || []).length)
        .map(([n, t]) => [n, t.secondary])),
    }));
  }

  _flushHeap() {
    // rewrite the page file from the current tuple set, then fsync
    const pages = [];
    for (const [table, tbl] of this.tables) {
      let tuples = [];
      let size = 0;
      for (const t of tbl.tuples) {
        const rec = { table, columns: tbl.columns, tuples: [t] };
        const s = JSON.stringify(rec).length + 1;
        if (size + s > PAGE_SIZE - 8 - HEAP_TRAILER && tuples.length > 0) {
          pages.push(JSON.stringify({ table, columns: tbl.columns, tuples }));
          tuples = [];
          size = 0;
        }
        tuples.push(t);
        size += s;
      }
      if (tuples.length > 0) pages.push(JSON.stringify({ table, columns: tbl.columns, tuples }));
    }
    ftruncateSync(this.heapFd, 0);
    let offset = 0;
    for (const p of pages) {
      const b = Buffer.alloc(PAGE_SIZE, 0);
      Buffer.from(p, 'utf8').copy(b, 0, 0, PAGE_SIZE - HEAP_TRAILER);
      Buffer.from(crc32(b.subarray(0, PAGE_SIZE - HEAP_TRAILER)).toString(16).padStart(HEAP_TRAILER, '0'), 'utf8')
        .copy(b, PAGE_SIZE - HEAP_TRAILER);
      writeSync(this.heapFd, b, 0, PAGE_SIZE, offset);
      offset += PAGE_SIZE;
    }
    fsyncSync(this.heapFd);
    this.nextPage = pages.length;
    for (const [table, tbl] of this.tables) {
      if (!tbl.columns.some((c) => c.pk)) continue;
      this._writeIndex(table);
      for (const col of tbl.secondary || []) this._writeIndex(table, col);
    }
  }

  _appendWal(rec) {
    const payload = { xid: rec.xid, commit: rec.commit, ops: rec.ops };
    const text = JSON.stringify(payload);
    const frame = {
      lsn: rec.lsn, len: Buffer.byteLength(text, 'utf8'),
      crc: crc32(Buffer.from(text, 'utf8')).toString(16).padStart(8, '0'),
      payload,
    };
    writeSync(this.walFd, JSON.stringify(frame) + '\n', null, 'utf8');
    fsyncSync(this.walFd);
  }

  // ---- public API ------------------------------------------------------

  exec(sql) {
    const tx = new Transaction(this);
    for (const st of splitStatements(sql)) tx.exec(st);
    tx.commit();
  }

  transaction() {
    return new Transaction(this);
  }

  snapshot() {
    return new Snapshot(this, this.nextXid, this.committed);
  }

  // Autocommit read: a one-shot snapshot at the current xid.
  query(sql) {
    return new Snapshot(this, this.nextXid, this.committed).query(sql);
  }

  // The version chain for one primary-key row, oldest first.
  versions(table, id) {
    const tbl = this.tables.get(table);
    if (!tbl) throw new Error(`no such table: ${table}`);
    const pk = tbl.columns.findIndex((c) => c.pk);
    if (pk < 0) throw new Error(`table ${table} has no primary key`);
    return tbl.tuples
      .filter((t) => t.table === table && t.values[pk] === id)
      .sort((a, b) => a.xmin - b.xmin || a.xmax - b.xmax)
      .map((t) => ({
        xmin: t.xmin, xmax: t.xmax,
        values: Object.fromEntries(tbl.columns.map((c, i) => [c.name, t.values[i]])),
      }));
  }

  // The primary-key index for a table (created lazily; rebuilt when the table
  // changes). The index never holds visibility state: entries are version
  // chains and the scan filters them with the same snapshot rules as the heap.
  _index(table, col) {
    const tbl = this.tables.get(table);
    if (!tbl) throw new Error(`no such table: ${table}`);
    const pk = tbl.columns.findIndex((c) => c.pk);
    if (pk < 0) throw new Error(`no primary key on ${table}`);
    const names = col ? String(col).split(',').map((c) => c.trim()) : null;
    const keyCols = names ? names.map((n) => {
      const i = tbl.columns.findIndex((c) => c.name === n);
      if (i < 0) throw new Error(`no such column: ${n}`);
      return i;
    }) : [pk];
    const keyCol = keyCols[0];
    const slot = `${table}\u0000${col || ''}`;
    let idx = this.indexes.get(slot);
    if (!idx || idx.keyCols.join(',') !== keyCols.join(',')) {
      idx = new KeyIndex(tbl, keyCols.length > 1 ? keyCols : keyCol);
      const loaded = this._loadIndex(table, idx, names ? names : tbl.columns[keyCol].name);
      this.indexSources.set(slot, loaded ? 'disk' : 'rebuilt');
      if (!loaded) this.indexRebuilt.set(slot, 1);
      this.indexes.set(slot, idx);
    }
    return idx;
  }

  // Path of the index page image for a table (primary key index, or the
  // secondary index on `col`).
  indexPath(table, col) {
    return join(this.dir, col ? `index-${table}-${col}.pages` : `index-${table}.pages`);
  }

  // Slice 42: walk every page of a single-column index image and count each
  // page read in `pagesVisited`. This is the honest cost of a `!=` scan:
  // the predicate excludes one key and the rest of the key space has to be
  // read, so there is no directory seek to claim. Returns the page count.
  _walkIndexPages(table, col) {
    const path = this.indexPath(table, col);
    let buf;
    try { buf = readFileSync(path); } catch { return 0; }
    if (buf.length < PAGE_SIZE) return 0;
    this.pagesVisited += 1; // page 0: header + directory
    let header;
    try {
      header = JSON.parse(buf.subarray(0, PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim());
    } catch { return 0; }
    const pages = header.pages || 0;
    for (let p = 0; p < pages; p++) {
      const off = (p + 1) * PAGE_SIZE;
      if (off + PAGE_SIZE > buf.length) break;
      this.pagesVisited += 1;
    }
    return pages;
  }

  // Slice 41: read one key from the on-disk slot-frame image by binary
  // searching the header page directory and reading only the data page(s) it
  // points at (one page unless the directory is thinned by `stride`). Every
  // page read is counted in `pagesVisited`, so a lookup's cost is observable.
  // Returns the {key, versions} slot, or null when the key is not there.
  indexLookup(table, col, key) {
    const path = this.indexPath(table, col);
    let buf;
    try { buf = readFileSync(path); } catch { return null; }
    if (buf.length < PAGE_SIZE) return null;
    this.pagesVisited += 1; // page 0: the header + directory
    let header;
    try {
      header = JSON.parse(buf.subarray(0, PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim());
    } catch { return null; }
    const dir = Array.isArray(header.dir) ? header.dir : [];
    const stride = header.stride || 1;
    const pages = header.pages || 0;
    if (!pages || !dir.length) return null;
    let lo = 0, hi = dir.length - 1, at = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (compareKey(dir[mid], key) <= 0) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    const from = at * stride;
    const to = Math.min(from + stride, pages);
    for (let p = from; p < to; p++) {
      const off = (p + 1) * PAGE_SIZE;
      if (off + PAGE_SIZE > buf.length) break;
      this.pagesVisited += 1;
      const text = buf.subarray(off, off + PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '');
      let entries;
      try { entries = this._slotEntries(text); } catch { continue; }
      for (const e of entries) {
        const c = compareKey(e.key, key);
        if (c === 0) {
          // Slice 44: a key split across pages is stored as parts; the page
          // the directory pointed at holds only one of them, so gather the
          // rest (counted in pagesVisited) and return the whole slot.
          if (e.part && e.of > 1) return this._gatherParts(buf, header, key, e.of);
          return e;
        }
        if (c > 0) break;
      }
    }
    return null;
  }

  // Slice 44: read every part of a split key in page order and merge the
  // chains back into one slot. Every page read is counted in pagesVisited.
  _gatherParts(buf, header, key, of) {
    const pages = header.pages || 0;
    let out = null;
    for (let p = 0; p < pages; p++) {
      const off = (p + 1) * PAGE_SIZE;
      if (off + PAGE_SIZE > buf.length) break;
      this.pagesVisited += 1;
      const text = buf.subarray(off, off + PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '');
      let entries;
      try { entries = this._slotEntries(text); } catch { continue; }
      for (const e of entries) {
        if (compareKey(e.key, key) !== 0) continue;
        if (!out) out = { key: e.key, part: 1, of, versions: [] };
        for (const v of e.versions) out.versions.push(v);
      }
    }
    return out;
  }

  // Index facts for tests and diagnostics: where the entries came from, how
  // many keys, how many versions.
  indexStats(table, col) {
    const idx = this._index(table, col);
    idx._sync();
    let versions = 0;
    for (const k of idx.keys) versions += idx.byKey.get(idx._mapKey(k)).length;
    const slot = `${table}\u0000${col || ''}`;
    const w = this.indexWrites.get(slot) || {};
    const rp = this.indexRepaired.get(slot) || {};
    return {
      source: this.indexSources.get(slot), keys: idx.keys.length, versions,
      pagesWritten: w.pagesWritten === undefined ? 0 : w.pagesWritten,
      pagesTotal: w.pagesTotal === undefined ? (rp.pagesTotal === undefined ? 0 : rp.pagesTotal) : w.pagesTotal,
      keyReads: idx.keyReads,
      // slice 36: distinct counters — a WAL replay is never reported as a
      // heap rebuild, and a repaired page is never reported as a rebuild.
      replayedFromWal: this.indexReplayed.get(slot) ? 1 : 0,
      rebuiltFromHeap: this.indexRebuilt.get(slot) ? 1 : 0,
      pagesRepaired: rp.pagesRepaired === undefined ? 0 : rp.pagesRepaired,
    };
  }

  // Write the sorted key map as a page image: page 0 is a JSON header
  // (format, table, pk, appliedLsn, counts, sha256 of the data pages), then
  // one JSON chunk per page. Same table + same ops => same bytes.
  _writeIndex(table, col) {
    const tbl = this.tables.get(table);
    if (!tbl) return;
    const pk = tbl.columns.findIndex((c) => c.pk);
    if (pk < 0) return;
    const idx = this._index(table, col);
    const chunks = this._indexChunks(idx);
    // one zero-padded page per chunk
    const data = Buffer.alloc(chunks.length * PAGE_SIZE, 0);
    chunks.forEach((c, i) => Buffer.from(c, 'utf8').copy(data, i * PAGE_SIZE));
    const digest = createHash('sha256').update(data).digest('hex');
    const versions = idx.keys.reduce((n, k) => n + idx.byKey.get(idx._mapKey(k)).length, 0);
    const { dir, stride } = this._indexDir(chunks);
    const header = JSON.stringify({
      format: INDEX_FORMAT, pageFormat: SLOT_MAGIC, table, pk, ...(col ? { key: idx.composite ? idx.keyCols.map((c) => tbl.columns[c].name) : col } : {}), appliedLsn: this.appliedLsn,
      keys: idx.keys.length, versions, pages: chunks.length, digest, dir, stride,
    });
    const hb = Buffer.alloc(PAGE_SIZE, 0);
    Buffer.from(header, 'utf8').copy(hb);
    const path = this.indexPath(table, col);
    // slice 36: the WAL frame comes FIRST, so a crash between the WAL append
    // and the page write leaves a stale image that replay restores.
    this._walIndexImage(table, col, chunks, this.appliedLsn);
    // Incremental flush: compare each new data page with what is already on
    // disk and write only the pages whose bytes changed. The header (digest +
    // appliedLsn) is always rewritten; if the file is missing, short, or has
    // extra pages, every page counts as dirty.
    let old = null;
    try { old = readFileSync(path); } catch { /* first write */ }
    const sameShape = old && old.length === (chunks.length + 1) * PAGE_SIZE;
    const fd = old ? openSync(path, 'r+') : openSync(path, 'w');
    let pagesWritten = 0;
    for (let i = 0; i < chunks.length; i++) {
      const from = (i + 1) * PAGE_SIZE;
      const page = data.subarray(i * PAGE_SIZE, (i + 1) * PAGE_SIZE);
      if (sameShape && Buffer.compare(old.subarray(from, from + PAGE_SIZE), page) === 0) continue;
      writeSync(fd, page, 0, PAGE_SIZE, from);
      pagesWritten += 1;
    }
    writeSync(fd, hb, 0, PAGE_SIZE, 0);
    ftruncateSync(fd, (chunks.length + 1) * PAGE_SIZE);
    fsyncSync(fd);
    closeSync(fd);
    const slot = `${table}\u0000${col || ''}`;
    this.indexSources.set(slot, 'disk');
    this.indexWrites.set(slot, { pagesWritten, pagesTotal: chunks.length });
  }

  // Slice 41: one slot frame per data page, replacing the single JSON blob.
  // Each page is
  //   {"magic":"pgmvcc-idx-slot-v1","page":N,"slots":K,"first":key,"last":key}
  //   {"key":...,"versions":[...]}          (one line per key, in key order)
  //   {"footer":"crc32","crc":"xxxxxxxx"}
  // Pages are packed to ~80% of a page so one version growth lands in the
  // page's own slack instead of pushing a slot into the next page.
  _indexChunks(idx) {
    const chunks = [];
    let slots = [];
    let size = 0;
    let page = 1;
    const flush = () => {
      if (!slots.length) return;
      const head = JSON.stringify({
        magic: SLOT_MAGIC, page, slots: slots.length,
        first: slots[0].key, last: slots[slots.length - 1].key,
      });
      const body = head + '\n' + slots.map((s) => JSON.stringify(s)).join('\n');
      const footer = JSON.stringify({ footer: 'crc32', crc: crc32(Buffer.from(body, 'utf8')).toString(16).padStart(8, '0') });
      chunks.push(body + '\n' + footer);
      page += 1;
      slots = [];
      size = 0;
    };
    for (const e of idx.entries()) {
      for (const part of this._splitSlot(e)) {
        const sz = JSON.stringify(part).length + 1;
        if (size + sz > SLOT_BUDGET - 200 && slots.length > 0) flush();
        slots.push(part);
        size += sz;
      }
    }
    flush();
    return chunks;
  }

  // Slice 44: consecutive split parts of one key become one entry again.
  // Parts are written in page order and carry part/of, so merging them
  // restores the original key set and the original version-chain order.
  _mergeSlots(entries) {
    const out = [];
    for (const e of entries) {
      if (e && e.part && e.of && e.of > 1) {
        const last = out[out.length - 1];
        if (last && last._parts && last.key === e.key && last._parts === e.of) {
          for (const v of e.versions) last.versions.push(v);
        } else {
          out.push({ key: e.key, versions: e.versions.slice(), _parts: e.of, _got: 1 });
        }
      } else {
        out.push({ key: e.key, versions: e.versions });
      }
    }
    for (const e of out) delete e._parts;
    return out;
  }

  // Slice 44: one key's slot frame may be larger than a page when its version
  // chain is long (a hot key). Split the chain into consecutive parts that
  // each fit the page budget, tagged `part`/`of`; a single part is emitted
  // exactly as before, so the bytes of an unsplit entry are unchanged.
  _splitSlot(e) {
    const limit = SLOT_BUDGET - 200;
    const base = JSON.stringify({ key: e.key, versions: [] }).length;
    if (base + e.versions.reduce((n, v) => n + JSON.stringify(v).length + 1, 0) <= limit) return [e];
    const parts = [];
    let cur = [];
    let size = base;
    for (const v of e.versions) {
      const vs = JSON.stringify(v).length + 1;
      if (cur.length && size + vs > limit) {
        parts.push(cur);
        cur = [];
        size = base;
      }
      cur.push(v);
      size += vs;
    }
    if (cur.length) parts.push(cur);
    if (parts.length <= 1) return [e];
    return parts.map((versions, i) => ({ key: e.key, part: i + 1, of: parts.length, versions }));
  }

  // Slice 41: the page directory — the first key of every data page, in key
  // order, thinned to at most 300 entries when the index is large.
  _indexDir(chunks) {
    const firsts = [];
    for (const c of chunks) {
      const lines = c.split('\n');
      if (lines.length < 2) continue;
      try { firsts.push(JSON.parse(lines[1]).key); } catch { firsts.push(null); }
    }
    const stride = Math.max(1, Math.ceil(firsts.length / 300));
    return { dir: firsts.filter((_, i) => i % stride === 0), stride };
  }

  // Slice 41: the entries of one page — slot frame lines, or the legacy
  // single-JSON-blob shape for an image written before this slice.
  _slotEntries(text) {
    const lines = text.replace(/\u0000+$/, '').trim().split('\n').filter((l) => l.length);
    if (!lines.length) return [];
    let head;
    try { head = JSON.parse(lines[0]); } catch { head = null; }
    if (head && head.magic === SLOT_MAGIC) {
      const out = [];
      for (const l of lines.slice(1, -1)) out.push(JSON.parse(l));
      return out;
    }
    try { return JSON.parse(lines.join('\n')).entries || []; } catch { return []; }
  }

  // Slice 36: write an index image file from chunks (incremental, header
  // always rewritten). Returns the number of data pages written.
  _writeIndexFile(table, col, chunks, lsn = this.appliedLsn, idxArg = null) {
    const data = Buffer.alloc(chunks.length * PAGE_SIZE, 0);
    chunks.forEach((c, i) => Buffer.from(c, 'utf8').copy(data, i * PAGE_SIZE));
    const digest = createHash('sha256').update(data).digest('hex');
    const idx = idxArg || this._index(table, col);
    const tbl = this.tables.get(table);
    // Slice 36: count from the chunks, not the in-memory index. On the replay
    // path the chunks ARE the truth and the index has not been loaded yet, so
    // counting from `idx` would write a header with keys: 0.
    let keys = 0;
    let versions = 0;
    const allEntries = [];
    for (const c of chunks) {
      if (!c) continue;
      for (const e of this._slotEntries(c)) allEntries.push(e);
    }
    keys = this._mergeSlots(allEntries).length;
    for (const e of allEntries) versions += (e.versions ? e.versions.length : 1);
    const { dir, stride } = this._indexDir(chunks);
    const header = JSON.stringify({
      format: INDEX_FORMAT, pageFormat: SLOT_MAGIC, table, pk: idx.pk, ...(col ? { key: idx.composite ? idx.keyCols.map((c) => tbl.columns[c].name) : col } : {}), appliedLsn: lsn,
      keys, versions, pages: chunks.length, digest, dir, stride,
    });
    const hb = Buffer.alloc(PAGE_SIZE, 0);
    Buffer.from(header, 'utf8').copy(hb);
    const path = this.indexPath(table, col);
    let old = null;
    try { old = readFileSync(path); } catch { /* first write */ }
    const sameShape = old && old.length === (chunks.length + 1) * PAGE_SIZE;
    const fd = old ? openSync(path, 'r+') : openSync(path, 'w');
    let pagesWritten = 0;
    for (let i = 0; i < chunks.length; i++) {
      const from = (i + 1) * PAGE_SIZE;
      const page = data.subarray(i * PAGE_SIZE, (i + 1) * PAGE_SIZE);
      if (sameShape && Buffer.compare(old.subarray(from, from + PAGE_SIZE), page) === 0) continue;
      writeSync(fd, page, 0, PAGE_SIZE, from);
      pagesWritten += 1;
    }
    writeSync(fd, hb, 0, PAGE_SIZE, 0);
    ftruncateSync(fd, (chunks.length + 1) * PAGE_SIZE);
    fsyncSync(fd);
    closeSync(fd);
    return pagesWritten;
  }

  // Slice 36: one WAL frame carrying every index data page (the JSON chunk
  // text, not the zero padding) plus the applied lsn and digest. Written by
  // _writeIndex, so the WAL always holds the latest image for each index.
  _walIndexImage(table, col, chunks, lsn) {
    if (!this.walFd) return;
    const op = {
      kind: 'index-page', table, column: col || null, appliedLsn: lsn,
      pages: chunks.map((c) => c),
    };
    // The frame carries the applied lsn of the image it holds, not a new
    // transaction lsn: index frames do not consume LSNs, so `appliedLsn`
    // still equals the number of transaction records (slice 3's invariant).
    const frame = {
      lsn: lsn,
      len: Buffer.byteLength(JSON.stringify({ xid: this.nextXid, commit: true, ops: [op] }), 'utf8'),
      crc: crc32(Buffer.from(JSON.stringify({ xid: this.nextXid, commit: true, ops: [op] }), 'utf8')).toString(16).padStart(8, '0'),
      payload: { xid: this.nextXid, commit: true, ops: [op] },
    };
    writeSync(this.walFd, JSON.stringify(frame) + '\n', null, 'utf8');
    fsyncSync(this.walFd);
    this.walIndexPending.set(`${table}\u0000${col || ''}`, true);
  }

  // Slice 36: load the index page image. Three distinct outcomes, counted
  // separately in indexStats():
  //   - clean: the image is whole and matches appliedLsn (nothing counted);
  //   - repaired: the image header is current but some data pages differ from
  //     the WAL copy, so only those pages are rewritten (pagesRepaired);
  //   - replayed: the image is stale or missing pages, so the whole image is
  //     rewritten from the WAL without a heap scan (replayedFromWal);
  //   - rebuilt: no usable WAL copy, so the index is rebuilt from the heap
  //     (rebuiltFromHeap, done by the caller).
  _loadIndex(table, idx, keyName) {
    const pkName = this.tables.get(table).columns[idx.pk].name;
    const col = keyName === pkName ? undefined : keyName;
    const slot = `${table}\u0000${col || ''}`;
    const path = this.indexPath(table, col);
    const norm = (k) => (Array.isArray(k) ? k.join(',') : k);
    const wal = this.walIndex.get(slot) || null;
    const walOk = wal && wal.appliedLsn === this.appliedLsn && Array.isArray(wal.pages);
    let buf = null;
    try { buf = readFileSync(path); } catch { buf = null; }
    let header = null;
    if (buf && buf.length >= PAGE_SIZE && buf.length % PAGE_SIZE === 0) {
      try { header = JSON.parse(buf.subarray(0, PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim()); } catch { header = null; }
    }
    const headerKey = header ? (header.key !== undefined ? header.key
      : this.tables.get(table).columns[header.pk]?.name) : null;
    const metaOk = header && header.format === INDEX_FORMAT && header.table === table
      && header.pk === idx.pk && norm(headerKey) === norm(keyName);
    const headerCurrent = metaOk && header.appliedLsn === this.appliedLsn;

    // Expected data pages, from the WAL when it holds the current image.
    let chunks = null;
    if (walOk) chunks = wal.pages;

    if (headerCurrent && chunks && header.pages === chunks.length
      && buf.length === (chunks.length + 1) * PAGE_SIZE) {
      // The image claims to be current. A matching digest means every data
      // page is intact: load from disk with no WAL work at all. Only a
      // mismatch goes to the per-page repair path below.
      const data = buf.subarray(PAGE_SIZE);
      const digestOk = createHash('sha256').update(data).digest('hex') === header.digest;
      if (digestOk) {
        const entries = [];
        for (let p = 0; p < chunks.length; p++) {
          const chunk = chunks[p];
          if (!chunk) continue;
          try { entries.push(...this._slotEntries(chunk)); } catch { return false; }
        }
        const merged = this._mergeSlots(entries);
        if (merged.length !== header.keys) return false;
        idx.load(merged);
        this.indexRepaired.set(slot, { pagesRepaired: 0, pagesTotal: chunks.length });
        this.indexWrites.set(slot, { pagesWritten: 0, pagesTotal: chunks.length });
        return true;
      }
      // Repair only the data pages that differ; the header is already current.
      const want = Buffer.alloc(chunks.length * PAGE_SIZE, 0);
      chunks.forEach((c, i) => Buffer.from(c, 'utf8').copy(want, i * PAGE_SIZE));
      let pagesRepaired = 0;
      const fd = openSync(path, 'r+');
      for (let p = 0; p < chunks.length; p++) {
        const from = (p + 1) * PAGE_SIZE;
        const page = want.subarray(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
        if (Buffer.compare(buf.subarray(from, from + PAGE_SIZE), page) === 0) continue;
        writeSync(fd, page, 0, PAGE_SIZE, from);
        pagesRepaired += 1;
      }
      fsyncSync(fd);
      closeSync(fd);
      const entries = [];
      for (let p = 0; p < chunks.length; p++) {
        if (!chunks[p]) continue;
        entries.push(...this._slotEntries(chunks[p]));
      }
      const merged = this._mergeSlots(entries);
      if (merged.length !== header.keys) return false;
      idx.load(merged);
      this.indexRepaired.set(slot, { pagesRepaired, pagesTotal: chunks.length });
      this.indexWrites.set(slot, { pagesWritten: pagesRepaired, pagesTotal: chunks.length });
      return true;
    }

    if (chunks) {
      // Stale or truncated image: restore the whole image from the WAL. No
      // heap scan, and no heap rebuild.
      const pages = this._writeIndexFile(table, col, chunks, this.appliedLsn, idx);
      const entries = [];
      for (let p = 0; p < chunks.length; p++) {
        if (!chunks[p]) continue;
        entries.push(...this._slotEntries(chunks[p]));
      }
      idx.load(this._mergeSlots(entries));
      this.indexReplayed.set(slot, 1);
      this.indexRepaired.set(slot, { pagesRepaired: 0, pagesTotal: chunks.length });
      this.indexWrites.set(slot, { pagesWritten: pages, pagesTotal: chunks.length });
      return true;
    }

    // No WAL copy: the pre-slice-36 path — load a valid current image, else
    // let the caller rebuild from the heap.
    if (!existsSync(path)) return false;
    if (!buf || !metaOk) return false;
    if (header.appliedLsn !== this.appliedLsn) return false;
    const data = buf.subarray(PAGE_SIZE);
    if (header.pages * PAGE_SIZE !== data.length) return false;
    const digest = createHash('sha256').update(data).digest('hex');
    if (digest !== header.digest) return false;
    const entries = [];
    for (let p = 0; p < header.pages; p++) {
      const chunk = data.subarray(p * PAGE_SIZE, (p + 1) * PAGE_SIZE).toString('utf8').replace(/\u0000+$/, '').trim();
      if (!chunk) continue;
      entries.push(...this._slotEntries(chunk));
    }
    const merged = this._mergeSlots(entries);
    if (merged.length !== header.keys) return false;
    idx.load(merged);
    this.indexRepaired.set(slot, { pagesRepaired: 0, pagesTotal: header.pages });
    this.indexWrites.set(slot, { pagesWritten: 0, pagesTotal: header.pages });
    return true;
  }

  // Which plan a SELECT would use. `index` means a primary-key predicate can
  // bound the scan; `seq` means the whole heap is walked.
  explain(sql) {
    const st = parseStatement(sql);
    if (st.kind !== 'select') throw new Error('explain takes SELECT');
    let where = st.where;
    if (st.join) {
      // the access path reported is the left table's, with its own predicates
      const lt = this.tables.get(st.table);
      const lq = st.alias || st.table;
      where = (st.where || []).filter((w) => !w.col.includes('.') || w.col.split('.')[0] === lq)
        .map((w) => (w.col.includes('.') ? { ...w, col: w.col.split('.')[1] } : w));
      if (lt) for (const w of where) if (!lt.columns.some((c) => c.name === w.col)) throw new Error(`no such column: ${w.col}`);
    }
    const plan = new Snapshot(this, this.nextXid, this.committed)._plan(st.table, where && where.length ? where : null);
    // slice 37: an index-only COUNT(*) reports its own plan value; no other
    // aggregate shape changes value.
    const idxCount = st.join ? null : indexCountOf(st, this.tables.get(st.table));
    const idxOrder = st.join ? null : indexOrderOf(st, this.tables.get(st.table));
    // slice 33: the two-key merge — its own distinct value, never a rename
    // of index-limit-stream. Only when the merge actually runs (no join, no
    // NULL key on the first key, ASC first key, single-column index).
    const idxMerge = (!st.join && !idxOrder) ? indexMergeOf(st, this.tables.get(st.table)) : null;
    let mergePath = null;
    if (idxMerge) {
      const midx = this._index(st.table, idxMerge.col);
      midx._sync();
      mergePath = (midx.hasNull || mergeFirstGroupExceeds(midx, st.limit, idxMerge))
        ? null : 'index-limit-merge';
    }
    // the streaming cursor runs when the index carries no NULL key; any
    // NULL key (or a NULL placement the clause could need) keeps the
    // whole-key-list walk. The guard is the same O(1) hasNull the executor uses.
    let orderPath = null;
    if (idxOrder) {
      const idx = this._index(st.table, idxOrder.col);
      idx._sync();
      // slice 30: a NULL-bearing index streams too — the cursor starts at
      // the NULL end (or the non-NULL end) per the NULLS clause, so the
      // NULL ordering genuinely differs and gets its own explain value
      orderPath = idx.hasNull ? 'index-limit-stream-null' : 'index-limit-stream';
    }
    const grouped = st.groupBy || (st.projections && st.projections.some((p) => p.kind === 'agg' || p.kind === 'expr'));
    const joinSteps = st.join ? joinPlanOf(st, this) : null;
    const joinOrder = st.join ? joinOrderOf(st, this) : null;
    const build = st.join ? this._joinBuildInfo(st) : { buildSide: null, joinRows: null };
    // the heuristic's pick vs what the executor actually builds: slice 25
    // built on the smaller side, slice 26 hashes the right side again
    const builtSide = build.buildSide === null ? null : 'right';
    return {
      plan: idxCount ? 'index-only' : (idxOrder ? 'secondary-index'
        : (joinOrder && joinOrder.reordered ? 'cost-ordered' : plan.plan)),
      column: idxCount ? idxCount.name : (idxOrder ? idxOrder.col : plan.column),
      order: orderPath || mergePath || (usesTopN(st) ? 'top-n' : (st.order ? 'sort' : null)),
      join: joinSteps ? joinSteps[0] : null,
      joinKind: st.join ? st.join.kind : null,
      joinSteps,
      buildSide: build.buildSide,
      builtSide,
      joinRows: build.joinRows,
      ...(joinOrder ? { joinOrder } : {}),
      group: grouped ? 'hash' : null,
    };
  }

  // The row counts the first join step would see (after any WHERE pushed
  // into a side's scan, which only happens when every join is INNER) and
  // which side builds the hash table: the smaller one, right on a tie.
  // `joinRows` is [left, right] and null unless the first step is a hash.
  _joinBuildInfo(st) {
    const joins = st.joins && st.joins.length ? st.joins : (st.join ? [st.join] : []);
    const steps = joinPlanOf(st, this);
    if (!steps.length || steps[0] !== 'hash') return { buildSide: null, joinRows: null };
    const sides = [
      { qual: st.alias || st.table, table: st.table, kind: null },
      ...joins.map((j) => ({ qual: j.alias || j.table, table: j.table, kind: j.kind })),
    ];
    const pushDown = sides.every((x) => x.kind === null || x.kind === 'inner');
    const snap = new Snapshot(this, this.nextXid, this.committed);
    const count = (i) => {
      const s = sides[i];
      const tbl = this.tables.get(s.table);
      let mine = [];
      if (pushDown) {
        mine = (st.where || []).filter((w) => {
          if (w.col.includes('.')) return w.col.split('.')[0] === s.qual;
          const hits = sides.filter((x) => {
            const t2 = this.tables.get(x.table);
            return t2 && t2.columns.some((c) => c.name === w.col);
          });
          return hits.length === 1 && hits[0] === s;
        }).map((w) => (w.col.includes('.') ? { ...w, col: w.col.split('.')[1] } : w));
      }
      if (!tbl) throw new Error(`no such table: ${s.table}`);
      // Slice 47: the same index count path as `joinOrderOf`'s estimator, so
      // explain() stops materialising both sides of the first step. The
      // predicate list goes into `where` so `indexCountOf` can still pick a
      // key range; a table with no working index path falls back to the heap.
      const ic = indexCountOf({
        projections: [{ kind: 'agg', fn: 'COUNT', col: null }],
        limit: null,
        where: mine.length ? mine : null,
      }, tbl);
      if (ic) return snap._indexCount(s.table, ic.col, mine.length ? mine : null);
      return snap._rows(s.table, mine.length ? mine : null).length;
    };
    const left = count(0);
    const right = count(1);
    return { buildSide: left < right ? 'left' : 'right', joinRows: [left, right] };
  }

  // The xid below which no live snapshot can see: the smallest open snapshot
  // xid, or nextXid when nothing is open. Vacuum never drops a version whose
  // xmax is at or above this boundary.
  oldestLiveXid() {
    let oldest = this.nextXid;
    for (const snap of this.liveSnapshots) if (snap.xid < oldest) oldest = snap.xid;
    return oldest;
  }

  // Drop superseded versions no live snapshot can see. For each primary key
  // the newest version (the current row, or its tombstone) always survives;
  // older versions go once their xmax is below the oldest live xid. Returns
  // the number of versions dropped. Idempotent: a second call drops 0.
  vacuum() {
    const boundary = this.oldestLiveXid();
    let dropped = 0;
    for (const [table, tbl] of this.tables) {
      const pk = tbl.columns.findIndex((c) => c.pk);
      if (pk < 0) continue;
      const newest = new Map(); // key -> newest version
      for (const t of tbl.tuples) {
        if (t.table !== table) continue;
        const key = String(t.values[pk]);
        const cur = newest.get(key);
        if (!cur || t.xmin > cur.xmin) newest.set(key, t);
      }
      const keep = new Set();
      for (const t of tbl.tuples) {
        if (t.table !== table) { keep.add(t); continue; }
        const isNewest = newest.get(String(t.values[pk])) === t;
        const superseded = t.xmax !== 0 && t.xmax < boundary;
        if (isNewest || !superseded) keep.add(t);
        else dropped += 1;
      }
      tbl.tuples = tbl.tuples.filter((t) => keep.has(t));
      tbl.version += 1;
    }
    if (dropped > 0) {
      this._flushHeap();
      this._writeMeta();
    }
    return dropped;
  }

  // Checkpoint: flush the heap + meta so every applied record is durable, then
  // truncate the WAL segment. `checkpointLsn` records the boundary, so a
  // restart replays only records after it (and finds none once truncated).
  // Returns the number of WAL records folded into the heap. Open snapshots are
  // unaffected: the heap keeps every version, only the log is shortened.
  checkpoint() {
    // slice 36: count transaction records only; an index-page frame is a
    // page image, not a heap op folded into the checkpoint.
    const lines = existsSync(this.walPath)
      ? readFileSync(this.walPath, 'utf8').split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((r) => r && (r.payload ? (r.payload.ops || []) : (r.ops || []))
          .some((op) => op.kind !== 'index-page'))
      : [];
    this._flushHeap();
    this.checkpointLsn = this.appliedLsn;
    this._writeMeta();
    ftruncateSync(this.walFd, 0);
    fsyncSync(this.walFd);
    return lines.length;
  }

  // Kill the process without a clean shutdown: in-memory state is gone and
  // only what was fsynced to the heap and WAL is left. Returns a new handle.
  crash() {
    this.close();
    return Database.open(this.file);
  }

  close() {
    if (!this._open) return;
    try { fsyncSync(this.heapFd); } catch { /* already gone */ }
    closeSync(this.heapFd);
    closeSync(this.walFd);
    this._open = false;
  }

  // ---- internals -------------------------------------------------------

  _allocXid() {
    return this.nextXid++;
  }

  _createTable(name, columns) {
    if (this.tables.has(name)) throw new Error(`table exists: ${name}`);
    this.tables.set(name, { name, columns, tuples: [], version: 0 });
  }

  _commit(tx) {
    // the transaction's ops were already applied to in-memory tuples at exec
    // time (read-your-own-writes); commit writes the WAL record, fsyncs, then
    // the heap + meta. A crash before the WAL fsync leaves nothing visible.
    const lsn = this.nextLsn++;
    this._appendWal({ lsn, xid: tx.xid, commit: true, ops: tx.ops.map((op) => ({ ...op, xid: tx.xid })) });
    this.committed.add(tx.xid);
    this.appliedLsn = lsn;
    this._flushHeap();
    this._writeMeta();
  }

  _rollback(tx) {
    // remove every version this transaction created and restore the xmax it set
    for (const tbl of this.tables.values()) {
      tbl.tuples = tbl.tuples.filter((t) => t.xmin !== tx.xid);
      for (const t of tbl.tuples) if (t.xmax === tx.xid) t.xmax = 0;
      tbl.version += 1;
    }
  }
}

export default Database;
