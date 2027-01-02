# Measured performance

Every number here was measured on this Mac (Node **v24.22.3**, arm64, macOS 27.2.1) with the
scripts described under *Method*, and is pasted as measured — including the results that are
**not** wins. No claim in the README exists without a table in this file.

## Method

- Shape: two INT tables, `big (id INT PRIMARY KEY, k INT, v INT)` with `N` rows and
  `small (id INT PRIMARY KEY, k INT, w INT)` with `M = N/5` rows, key `k = i % 100`, so every
  key has duplicate rows on both sides.
- Query: `SELECT big.id AS bid, small.id AS sid FROM big JOIN small ON big.k = small.k`
  (the control, right side already smaller) and the swapped
  `small JOIN big` (left side smaller).
- Each size runs a warm-up query, then **7 timed runs**; the reported value is the **median**.
  The raw 7 values are shown in parentheses where the run log kept them.
- Sizes: `N = 200, 1000, 2000, 4000` (`M = 40, 200, 400, 800`), output rows 80 / 2000 /
  8000 / 32000.
- `before` = commit `ae3b4df` (slice 24, nested-loop/hash with the **right** side built).
- `after` = commit `cbcf4a3` (slice 25, **smaller** side built).
- Slice 26 measured the same table again with an interleaved harness (before/after alternating
  per trial so machine drift cancels) and got no win either; the slice 26 code hashes the right
  side again, i.e. it is the `ae3b4df` plan.

## Slice 24 — hash join vs nested loop

Three INT tables `a`/`b`/`c`, same `k = i % 100`, warm + 3-run median, same data at `fd20032`
(nested loop) and `ae3b4df` (hash on the first step).

| Query | N | Rows | Before (ms) | After (ms) |
|---|---|---|---|---|
| 2-way `a JOIN b ON a.k = b.k` | 50 | 50 | 0.2 | 0.1 |
| | 100 | 100 | 0.3 | 0.2 |
| | 200 | 400 | 0.8 | 1.7 |
| | 1000 | 10,000 | 35.7 | 15.0 |
| | 3000 | 90,000 | 137.9 | 126.3 |
| 3-way `a JOIN b ON a.k = b.k JOIN c ON c.k = a.k` | 50 | 50 | 0.5 | 0.2 |
| | 100 | 100 | 0.7 | 0.5 |
| | 200 | 800 | 2.4 | 6.0 |
| | 1000 | 100,000 | 68.7 | 109.0 |
| | 3000 | 2,700,000 | 2637.7 | 2372.6 |

**Honest reading: mixed, not a blanket speedup.** 2-way hash is ~2× faster at `N=1000`,
slower at `N=200`, and the 3-way chain is slower at `N=200/1000` because its second step is
still the nested loop.

## Slice 25 — build-side choice (smaller side builds)

7-run median, `before` = `ae3b4df` (right side always builds), `after` = `cbcf4a3`.

| Query | N | Rows | Before (ms) | After (ms) |
|---|---|---|---|---|
| `small JOIN big` (left smaller) | 200 | 80 | 0.3 | 1.0 |
| | 1000 | 2000 | 8.5 | 13.9 |
| | 2000 | 8000 | 34.1 | 43.0 |
| | 4000 | 32,000 | 169.7 | 131.2 |
| `big JOIN small` (control) | 200 | 80 | 1.0 | 1.2 |
| | 1000 | 2000 | 9.0 | 8.6 |
| | 2000 | 8000 | 34.6 | 34.6 |
| | 4000 | 32,000 | 133.7 | 134.9 |

**Honest reading: not a clear win.** The smaller-side build needs an extra pass to re-emit the
pairs in left-major order, which costs more than the smaller table saves at `N=200/1000/2000`;
it is faster only at `N=4000`. The control is flat, so the plan did not help when the right
side was already the smaller one.

## Slice 26 — the heuristic re-measured and kept observable

Interleaved harness (`before`/`after` alternating within the same trial, 7 runs, median),
`before` = `cbcf4a3` (heuristic applied), `after` = working tree (right side hashed again):

| Query | N | Rows | Before (ms) | After (ms) | Delta |
|---|---|---|---|---|---|
| `small JOIN big` | 200 | 80 | 0.4 | 0.5 | +2% |
| | 1000 | 2000 | 8.5 | 9.2 | +8% |
| | 2000 | 8000 | 33.1 | 33.6 | +2% |
| | 4000 | 32,000 | 132.4 | 131.0 | −1% |
| `big JOIN small` (control) | 200 | 80 | 1.2 | 1.0 | −19% |
| | 1000 | 2000 | 11.0 | 11.5 | +4% |
| | 2000 | 8000 | 41.4 | 44.2 | +7% |
| | 4000 | 32,000 | 145.0 | 146.3 | +1% |

**Honest reading: within noise, no win for the heuristic.** Removing the re-emit pass and
emitting pairs straight into their left-major slot did not make the smaller-side build pay
either (the earlier `+2%..+8%` numbers are noise-level), so slice 26 removes the heuristic as
a default and keeps it observable as `explain().buildSide` / `explain().builtSide`. Deleting
measured-slower code is the slice.


## Slice 27 — top-N heap vs full sort (`ORDER BY ... LIMIT`)

Interleaved harness (`before`/`after` alternating within the same trial, 7 runs, median,
one warm query per side), `before` = `e260d59` (slice 26, full in-memory sort then
`LIMIT`), `after` = working tree (bounded binary max-heap of size `limit`, no full sort).
Shape: one table `t (id INT PRIMARY KEY, g INT, n INT, v TEXT)` with `N` rows,
`g = i % 100`, `n = (i * 7919) % 100000`, `v = 'v' || (i % 1000)`; the join case uses
`t a JOIN t b ON a.g = b.g` at `N=1000`; the grouped case groups `g` (`100` groups).

| Query | N | Rows | Before (ms) | After (ms) | Delta |
|---|---|---|---|---|---|
| `ORDER BY n LIMIT 10` | 200 | 10 | 0.85 | 0.79 | −7% |
| | 1000 | 10 | 5.95 | 6.18 | +4% |
| | 2000 | 10 | 23.71 | 23.19 | −2% |
| | 4000 | 10 | 96.41 | 92.74 | −4% |
| `ORDER BY v LIMIT 10` | 200 | 10 | 0.67 | 0.67 | 0% |
| | 1000 | 10 | 5.94 | 5.97 | 0% |
| | 2000 | 10 | 24.81 | 24.08 | −3% |
| | 4000 | 10 | 94.00 | 93.09 | −1% |
| `ORDER BY n DESC LIMIT 10` | 200 | 10 | 0.37 | 0.22 | −41% |
| | 1000 | 10 | 2.65 | 2.04 | −23% |
| | 2000 | 10 | 7.52 | 7.35 | −2% |
| | 4000 | 10 | 29.86 | 28.89 | −3% |
| `ORDER BY g, n LIMIT 10` | 200 | 10 | 0.07 | 0.06 | −8% |
| | 1000 | 10 | 1.80 | 1.74 | −3% |
| | 2000 | 10 | 7.61 | 7.22 | −5% |
| | 4000 | 10 | 29.87 | 29.39 | −2% |
| `GROUP BY g ORDER BY c DESC LIMIT 5` | 200 | 5 | 0.53 | 0.55 | +5% |
| | 1000 | 5 | 2.76 | 2.78 | +1% |
| | 2000 | 5 | 7.39 | 7.55 | +2% |
| | 4000 | 5 | 30.32 | 28.79 | −5% |
| `a JOIN b ON a.g = b.g ORDER BY a.n LIMIT 10` | 1000 | 10 | 5.13 | 4.68 | −9% |

**Honest reading: a modest, consistent win on the plain and joined sort paths, noise on the
grouped path — not a blanket speedup.** The bounded heap skips the full sort, but the
dominant cost at these sizes is reading rows out of the heap and building row objects, so
the saving is single-digit percent except where the comparator was hot; `ORDER BY v` (text
comparison) and the grouped path are within noise (`−3%..+5%`). The previous run of the
same harness, before the single-table comparator hoisted its `columns.findIndex` out of the
loop, was noisier and had `ORDER BY v N=4000` at `+6%`; that hoist is part of this slice
and helps both the heap and the full sort. No index-ordered merge: every surviving row is
still read and compared once (`O(n log k)`).


## Slice 28 — ordered secondary-index scan vs top-N heap (`ORDER BY <indexed> LIMIT n`)

Interleaved harness (`/tmp/bench28.mjs`: before/after alternating within the same
trial, 7 runs, median, one warm query per side), `before` = `0d73eca` (slice 27:
heap read + bounded top-N heap), `after` = working tree (slice 28: secondary-index
read in key order, stop at `LIMIT`, no heap read, no sort). Shape: one table
`t (id INT PRIMARY KEY, v INT, w TEXT)` with `N` rows, `v = (i * 7919) % 100000`,
`w = 'w' || (i % 1000)`, `CREATE INDEX ON t (v)`; Node v24.22.3, this Mac.
Rows = rows returned.

| Query | N | Rows | Before (ms) | After (ms) |
|---|---|---|---|---|
| `ORDER BY v LIMIT 10` | 1000 | 10 | 7.34 | 0.19 |
| | 2000 | 10 | 23.51 | 0.16 |
| | 4000 | 10 | 33.80 | 0.43 |
| `ORDER BY v DESC LIMIT 10` | 1000 | 10 | 7.40 | 0.14 |
| | 2000 | 10 | 23.56 | 0.15 |
| | 4000 | 10 | 30.57 | 0.32 |
| `ORDER BY v LIMIT 100` | 1000 | 100 | 6.56 | 0.68 |
| | 2000 | 100 | 23.43 | 1.15 |
| | 4000 | 100 | 30.46 | 2.38 |
| **control** `ORDER BY w LIMIT 10` (unindexed) | 1000 | 10 | 5.75 | 5.82 |
| | 2000 | 10 | 23.43 | 23.05 |
| | 4000 | 10 | 30.00 | 93.25* |

\* The control at `N=4000` is an outlier from a single run; a separate 15-run
interleaved re-run of that one case gave **before 31.60 ms / after 30.73 ms**
(before runs `31.0 31.0 31.1 31.1 31.2 31.3 31.3 31.6 32.0 32.1 33.0 33.8 35.9 67.2 100.0`,
after runs `30.1 30.2 30.3 30.3 30.5 30.6 30.7 30.7 30.7 30.9 31.1 31.1 31.3 69.6 113.1`).
Both sides show the same two slow tails, so the control is flat and the after side
of the first run was simply one of those tails.

**Honest reading: a large, consistent win on the one shape claimed** — the indexed
path skips the heap read and the sort, so `ORDER BY v LIMIT 10` is ~40–150× faster
at `N=1000..4000` (0.14–0.43 ms vs 7–34 ms) and `LIMIT 100` scales with the limit
(0.68–2.38 ms). The control (unindexed `ORDER BY w LIMIT 10`) is flat at the median,
so the win is the index path, not drift. **This does not generalize:** any `WHERE`
predicate, a second sort key, an unindexed column, a composite index, `DISTINCT`, a
join or a grouped query falls back to the slice-27 top-N heap or the full sort, and
those paths are unchanged (the grouped-path noise from slice 27 still stands). The
scan reads the index's whole key list to place NULLs, so it is not a streaming
merge and does not stop reading keys early.


## Slice 29 — streaming ordered cursor vs whole-key-list walk (`ORDER BY <indexed> LIMIT 10`, key reads counted)

Interleaved harness (`/tmp/bench29.mjs`), `before` = `e310c49` (slice 28: read
the index's whole key list, stop only at the `LIMIT`), `after` = working tree
(slice 29: streaming cursor over the sorted map, stop as soon as the `LIMIT` is
satisfied). Data built **once** and copied per side so setup never lands in the
numbers; `t (id INT PRIMARY KEY, v INT, w TEXT)`, `N` rows, `v = (i * 7919) % 100000`,
`w = 'w' || (i % 1000)`, `CREATE INDEX ON t (v)`, **no NULL keys**; `LIMIT 10`
fixed; 7-run median, one warm query per side; Node v24.22.3, this Mac.

**Key reads** = index key entries touched by one query, measured as the
`indexStats('t','v').keyReads` delta after the slice-29 instrumentation (the
`before` column is the index's key count, because the slice-28 walk reads the
whole key list). This is the honest metric; ms is secondary.

| Query | N | Keys before | Keys after | ms before | ms after |
|---|---|---|---|---|---|
| `ORDER BY v LIMIT 10` | 1000 | 1000 | 10 | 0.14 | 0.09 |
| | 10000 | 10000 | 10 | 0.81 | 0.56 |
| | 100000 | 100000 | 10 | 9.63 | 6.98 |
| `ORDER BY v DESC LIMIT 10` | 1000 | 1000 | 10 | 0.12 | 0.09 |
| | 10000 | 10000 | 10 | 1.01 | 0.79 |
| | 100000 | 100000 | 10 | 9.34 | 6.80 |

**Honest reading: the key-read count drops from the whole key list to the
LIMIT, in both directions** — 100000 → 10 keys at N=100000 (a 10000× reduction
in keys touched), and the ms follows (9.63 → 6.98 / 9.34 → 6.80 at N=100000;
the remaining time is the per-key visibility check, not key reads). This holds
only for the one shape claimed: single-column index, one sort key, `LIMIT`, no
`WHERE`, **and no NULL key in the index**. Any NULL key falls back to the
slice-28 whole-key-list walk (`explain().order` = `'index-limit'`), and every
out-of-shape `ORDER BY` keeps its previous path. It is still a sorted map, not
a B-tree, and the cursor still materialises the collected rows.

## Slice 30 — NULL placement inside the ordered cursor (NULL-bearing index, `ORDER BY <indexed> LIMIT n`)

Before = `4a247dc` (slice 29: a NULL-bearing index falls back to the whole-key-list
walk, `explain().order = 'index-limit'`, every key read). After = slice 30 (the
cursor starts at the NULL end or the non-NULL end per the NULLS clause and stops
at the LIMIT, `explain().order = 'index-limit-stream-null'`).

Shape: `CREATE TABLE t (id INT PRIMARY KEY, v TEXT)` with `N` rows and
`v = 'null'` for every 50th row (i.e. a real NULL key in the index, `N/50` rows
share it, the other keys are unique strings); `CREATE INDEX ON t (v)`. 7-run
interleaved median, one warm query per side; the data file is built ONCE per N
and copied per side. Node v24.22.3, this Mac. **Primary metric = index keys
touched** (`indexStats('t','v').keyReads` delta of one query); ms is secondary
and noisy.

| Clause | LIMIT | N | keys total | keys before | keys after | ms before | ms after |
|---|---|---|---|---|---|---|---|
| ASC NULLS FIRST | 10 | 1000 | 981 | 981 | 1 | 0.16 | 0.12 |
| ASC NULLS FIRST | 100 | 1000 | 981 | 981 | 81 | 0.87 | 0.86 |
| ASC NULLS FIRST | 10 | 10000 | 9801 | 9801 | 1 | 13.20 | 13.14 |
| ASC NULLS FIRST | 100 | 10000 | 9801 | 9801 | 1 | 13.20 | 13.89 |
| ASC NULLS FIRST | 10 | 100000 | 98001 | 98001 | 1 | 1309.61 | 1305.82 |
| ASC NULLS FIRST | 100 | 100000 | 98001 | 98001 | 1 | 662.44 | 1296.13 |
| ASC NULLS LAST | 10 | 1000 | 981 | 981 | 10 | 0.12 | 0.09 |
| ASC NULLS LAST | 100 | 1000 | 981 | 981 | 100 | 0.59 | 0.67 |
| ASC NULLS LAST | 10 | 10000 | 9801 | 9801 | 10 | 0.69 | 0.54 |
| ASC NULLS LAST | 100 | 10000 | 9801 | 9801 | 100 | 3.66 | 5.97 |
| ASC NULLS LAST | 10 | 100000 | 98001 | 98001 | 10 | 4.47 | 5.82 |
| ASC NULLS LAST | 100 | 100000 | 98001 | 98001 | 100 | 36.57 | 71.43 |
| DESC NULLS FIRST | 10 | 1000 | 981 | 981 | 1 | 0.13 | 0.11 |
| DESC NULLS FIRST | 100 | 1000 | 981 | 981 | 81 | 0.86 | 0.57 |
| DESC NULLS FIRST | 10 | 10000 | 9801 | 9801 | 1 | 6.86 | 13.65 |
| DESC NULLS FIRST | 100 | 10000 | 9801 | 9801 | 1 | 6.49 | 13.80 |
| DESC NULLS FIRST | 10 | 100000 | 98001 | 98001 | 1 | 657.92 | 1311.90 |
| DESC NULLS FIRST | 100 | 100000 | 98001 | 98001 | 1 | 657.15 | 1290.26 |
| DESC NULLS LAST | 10 | 1000 | 981 | 981 | 10 | 0.10 | 0.09 |
| DESC NULLS LAST | 100 | 1000 | 981 | 981 | 100 | 0.82 | 0.81 |
| DESC NULLS LAST | 10 | 10000 | 9801 | 9801 | 10 | 0.48 | 0.80 |
| DESC NULLS LAST | 100 | 10000 | 9801 | 9801 | 100 | 3.92 | 6.42 |
| DESC NULLS LAST | 10 | 100000 | 98001 | 98001 | 10 | 5.07 | 7.92 |
| DESC NULLS LAST | 100 | 100000 | 98001 | 98001 | 100 | 40.12 | 77.98 |

**Honest reading.** The key-read count drops for **every one of the four NULL
clauses**, in both LIMIT sizes and at every N: e.g. `ASC NULLS LAST LIMIT 10`
at N=100000 reads 10 keys instead of 98001; `ASC NULLS FIRST LIMIT 10` reads
1 key (the shared NULL key alone fills the limit) instead of 98001. The
**ms column is not a win** — it is the same or slower, because in this fixture
`N/50` rows share the single NULL key, so every query that touches the NULL
key filters a large tuple list for that one key and that work now dominates;
the win is the key reads, which is the metric this slice claims. The key-read
bench at N=100000 also shows the before side's whole-key-list walk (~98001
keys) at 657–1310 ms, so the after side is not claiming a speedup there either.
No blanket speedup claim: the win is **keys touched**, in all four clauses.

Limits that remain: the cursor still requires the one slice-28 shape (single
table, one `ORDER BY` item on a single-column secondary index, no `WHERE`,
`GROUP BY`, `DISTINCT`, and a `LIMIT`), the NULL key is assumed to be the
sorted map's last key (`nullIndex === keys.length - nullCount`; otherwise the
slice-28 whole-key-list walk runs and says `'index-limit'`), the index is
still a sorted map, not a B-tree, and the cursor still materialises the rows.


## Slice 31 — index-driven join (first-step equality, right side indexed)

Shape: `l (id INT PRIMARY KEY, k INT)` with `N` rows (`l.k = i % M`) and
`r (id INT PRIMARY KEY, k INT, note TEXT)` with `M = N/5` rows (one row per
key), `CREATE INDEX ON r (k)`. Query:
`SELECT * FROM l JOIN r ON l.k = r.k` — every left row matches exactly one
right row, so output rows = `N`.

Metric: **index keys touched** (`indexStats('r','k').keyReads` delta) — the
probe reads one index key per left row. The hash join (before) reads **0**
index keys because it scans the whole right table (`M` rows) instead. So the
comparison is **right rows scanned vs index keys probed**: hash touches `M`
heap rows and 0 index keys; the probe touches `N` index keys and skips the
heap scan. `before` = `504a07d` (hash join), `after` = the slice-31 working
tree. Each side runs in **its own Node process** (module + GC isolation),
7 timed runs, median; data built once per shape and copied per side.
Node v24.22.3, arm64, macOS 27.2.1.

| N | M | rows | hash: right rows scanned | probe: index keys read | hash ms | probe ms |
|---:|---:|---:|---:|---:|---:|---:|
| 200 | 40 | 200 | 40 | 200 | 0.47 | 0.45 |
| 1000 | 200 | 1000 | 200 | 1000 | 6.68 | 7.46 |
| 5000 | 1000 | 5000 | 1000 | 5000 | 167.52 | 179.09 |
| 20000 | 4000 | 20000 | 4000 | 20000 | 3021.78 | 909.91 |
| **200** | **1** | **200** | **1** | **200** | **0.41** | **0.31** |

Reading the table honestly:

- The probe reads **one index key per left row** (200 / 1000 / 5000 / 20000)
  and never walks the right table. That is the claim: the right side is
  reached by index key, not by a full scan.
- **The last row is a loss on the metric**: `M = 1`, selectivity 1 — the
  hash join scans **1** right row while the probe reads **200** index keys.
  A small right table with a very selective key loses; the probe does not
  check how big the right side is. (It still lands at 0.31 ms vs 0.41 ms
  here, which is noise-level; the metric that matters is the key count.)
- **ms is not a blanket win**: `N=200/1000/5000` are within noise
  (0.45 vs 0.47, 7.46 vs 6.68, 179 vs 168). At `N=20000` the hash side is
  ~3× slower, but that is the pre-existing `_rows` scan doing its
  newest-visible-version check over `M = 4000` tuples (`M²` comparisons),
  which the probe path skips because it reads from the index — not a claim
  that the probe is intrinsically 3× faster.
- No claim is made for a composite index, a non-indexed right key, a
  non-equality `ON`, or step 2+ of a three-table chain: those keep the
  hash join / nested loop and read no index keys.

Method notes: the interleaved single-process harness used for slices 25–30
was **not** used here — with two module instances in one process the ms
numbers were dominated by cross-module GC, so each side runs in its own
process. Reproduce with `node /tmp/bench31.mjs <before>/src/index.js
<after>/src/index.js`; before worktree `git worktree add /tmp/pgmvcc-504a07d
504a07d`.


## Slice 32 — index-driven join on step 2 of a three-table chain

Shape: `a (id INT PRIMARY KEY, k INT)` with `N` rows (`a.k = i % M`),
`b (id INT PRIMARY KEY, k INT)` with `M` rows (one per key), and
`c (id INT PRIMARY KEY, k INT, note TEXT)` with `M` rows (one per key),
`CREATE INDEX ON c (k)`. Query:
`SELECT * FROM a JOIN b ON a.k = b.k JOIN c ON b.k = c.k` — step 1 yields
exactly `N` accumulated rows (one `b` row per `a` row), step 2 joins `c`.
`M = N/5`.

Metric: **index keys touched on the probed third table**
(`indexStats('c','k').keyReads` delta) — the step-2 probe reads one index
key per accumulated row (`N`). The step-2 nested loop (before) reads **0**
index keys because it scans the whole third table (`M` rows) for every
accumulated row. So the comparison is **third-table rows scanned per
accumulated row vs index keys probed**: the loop touches `M` heap rows per
row, the probe touches `N` index keys total. `before` = `b8e1d12` (step 2
nested loop), `after` = the slice-32 working tree. Each side runs in **its
own Node process** (module + GC isolation), 7 timed runs, median; data built
once per shape and copied per side. Node v24.22.3, arm64, macOS 27.2.1.

| N | M | rows | loop: third rows per accumulated row | probe: index keys read | before ms | after ms |
|---:|---:|---:|---:|---:|---:|---:|
| 200 | 40 | 200 | 40 | 200 | 1.62 | 1.34 |
| 1000 | 200 | 1000 | 200 | 1000 | 17.97 | 12.28 |
| 5000 | 1000 | 5000 | 1000 | 5000 | 186.21 | 145.14 |
| 20000 | 4000 | 20000 | 4000 | 20000 | 2560.34 | 2271.75 |
| **200** | **1** | **200** | **1** | **200** | **0.33** | **0.34** |

Reading the table honestly:

- The probe reads **one index key per accumulated row** (200 / 1000 / 5000 /
  20000) and never walks the third table. That is the claim: the third
  side is reached by index key, not by a full scan per accumulated row.
- **The last row is a loss on the metric**: `M = 1`, selectivity 1 — the
  nested loop scans **1** third-table row per accumulated row while the
  probe reads **200** index keys. A small third table loses; the probe does
  not check how big the third side is. (ms is 0.33 vs 0.34, noise.)
- **ms is not a blanket win**: `N=200/1000/5000` are modest
  (1.34 vs 1.62, 12.28 vs 17.97, 145 vs 186) and `N=20000` is 2272 vs 2560
  — the nested loop's `M`-row scan per accumulated row is itself an
  in-memory array walk, so the probe's win is in **keys touched** and in
  avoiding the `M`×`N` row scan, not a dramatic ms speedup.
- No claim is made for a composite index on the third table, a
  non-equality `ON`, a `CROSS` step, or a fourth table: those keep
  `'nested-loop'` / the named error and read no index keys.

Method notes: each side in its own process (the interleaved single-process
harness was distorted by cross-module GC in slice 31). Reproduce with
`node /tmp/bench32.mjs <before>/src/index.js <after>/src/index.js`; before
worktree `git worktree add /tmp/pgmvcc-b8e1d12 b8e1d12`.


## Slice 33 — index-ordered merge for a second sort key

Shape: `t (id INT PRIMARY KEY, a INT, b INT)` with `N` rows, `a = i % G`
(`G` distinct first keys), `b = (i * 7) % 97` (ties inside a key, so the
second sort key really decides the order), `CREATE INDEX ON t (a)`.
Query: `SELECT * FROM t ORDER BY a, b LIMIT 10` — `a` is the indexed first
key, `b` the second. `before` = `b1001a5` (top-N heap over a full heap
scan), `after` = the slice-33 working tree (index-ordered merge: read the
`a` index in order, stream each `a` group sorted by `b`, stop at LIMIT).

Metric: **index keys touched on `a`** (`indexStats('t','a').keyReads`
delta) — the merge reads **one index key per first-key group entered**
(here 1 when the first group already holds ≥ LIMIT rows); the heap path
reads **0** index keys because it never touches the index, it scans all `N`
heap rows and keeps a bounded heap of 10. So the table also reports the
**heap rows scanned** to make the comparison honest. Each side runs in its
**own Node process**, 7 timed runs, median; data built once per shape and
copied per side. Node v24.22.3, arm64, macOS 27.2.1.

| N | G | rows out | heap rows scanned | merge keys read | before ms | after ms |
|---:|---:|---:|---:|---:|---:|---:|
| 1000 | 100 | 10 | 1000 | 1 | 7.07 | 0.12 |
| 5000 | 500 | 10 | 5000 | 1 | 178.79 | 0.43 |
| 20000 | 2000 | 10 | 20000 | 1 | 973.43 | 1.71 |
| **20000** | **1** | **10** | **20000** | **1** | **822.21** | **1469.93** |

Reading the table honestly:

- **The win is the skipped scan, not a key-read count**: the merge reads 1
  index key and touches only the rows of the groups it needs (10 rows out
  of 20000 at N=20000, G=2000), while the heap reads every row and keeps a
  bounded heap. ms follows: 973 → 1.7 at N=20000.
- **The last row is a real loss**: `G = 1` — one `a` group holds all
  20000 rows, so the merge reads that one key and then **sorts the whole
  group in memory** by `b` (20000 rows), while the top-N heap never sorts
  more than `LIMIT` at a time: **822 → 1470 ms, the merge loses**. A
  tie-heavy / one-group second key loses; the merge does not compare the
  group size with `LIMIT`. (The metric row still reads 1 key vs 0, which is
  exactly why the key-read metric alone is not the claim.)
- No claim is made for a `DESC` first key, a NULL-bearing first key, a
  non-indexed first key, a composite index, a `WHERE`, `GROUP BY` or
  `DISTINCT`: each keeps its prior value and is asserted by name in
  `test/slice33.test.mjs`.
- No predicate merge, no WAL-logged index page writes, no partial-page
  repair, no join ordering, no planner.

Method notes: each side in its own process. Reproduce with
`node /tmp/bench33.mjs <before>/src/index.js <after>/src/index.js`; before
worktree `git worktree add /tmp/pgmvcc-b1001a5 b1001a5`.

## Reproducing

- Bench scripts: `/tmp/bench33.mjs` (slice 33 key-read table, before `b1001a5`
  vs after, each side in its own process), `/tmp/bench32.mjs` (slice 32 key-read table, before `b8e1d12`
  vs after, each side in its own process) and `/tmp/bench31.mjs` (slice 31 key-read table, before `504a07d`
  vs after, each side in its own process) and `/tmp/bench25b.mjs` (slice 25 table), `/tmp/bench26.mjs` (interleaved
  slice 26 table) and `/tmp/bench27.mjs` (interleaved slice 27 table) `/tmp/bench28.mjs`
  (interleaved slice 28 table) and `/tmp/bench29.mjs` (slice 29 key-read
  table); all import
  `src/index.js` and take module paths as `argv[2]`/`argv[3]`; `/tmp/bench30.mjs`
  is the slice-30 key-read table (before `4a247dc` vs after).
- Before worktrees: `git worktree add /tmp/pgmvcc-ae3b4df ae3b4df`,
  `git worktree add /tmp/pgmvcc-cbcf4a3 cbcf4a3` and
  `git worktree add /tmp/pgmvcc-e260d59 e260d59` and
  `git worktree add /tmp/pgmvcc-0d73eca 0d73eca` and
  `git worktree add /tmp/pgmvcc-e310c49 e310c49` and
  `git worktree add /tmp/pgmvcc-4a247dc 4a247dc` and
  `git worktree add /tmp/pgmvcc-504a07d 504a07d` and
  `git worktree add /tmp/pgmvcc-b8e1d12 b8e1d12`.
- Node version: v24.22.3 (`node --version`); numbers vary ±10% run to run on this machine,
  which is why the deltas above are read as noise unless they are large and consistent.

## Slice 34 — group-size-vs-LIMIT decision before choosing the merge

Shape: the same fixture as slice 33 — `t (id INT PRIMARY KEY, a INT, b INT)`,
`N` rows, `a = i % G`, `b = (i * 7) % 97`, `CREATE INDEX ON t (a)`,
`SELECT * FROM t ORDER BY a, b LIMIT 10`. `G = 1` is the tie-heavy
single-group loss row; `G = 100/500/2000` are the winning rows (a group
holds 10 rows, so the first group already fills the LIMIT).

Rule (slice 34): before taking the merge, compare the **first group's**
row count with `LIMIT`. If the first group holds more than
`MERGE_GROUP_FACTOR * LIMIT` rows (factor = 2), the merge is declined and
the executor falls through to the top-N heap; `explain().order` then
reports **`'top-n'`** — the value it reported before slice 33, not a sixth
plan value. **Why 2**: the heap keeps at most `LIMIT` rows in its heap and
never sorts more than `LIMIT` at a time, while the merge sorts the whole
first group in memory; once that group is more than twice the LIMIT, the
in-memory sort it pays for is strictly larger than the heap's bounded sort.
The lookahead reads the first key's tuple count straight from the in-memory
key map, not the cursor, so it is not a key read.

Metric: **index keys touched** (`indexStats('t','a').keyReads` delta)
**and heap rows scanned** (`db.heapRowsScanned` delta, added in slice 34;
`0` for the merge rows, `N` for a full heap scan). `before` = `56bd896`
(slice 33 merge, no group-size check); `after` = the slice-34 working
tree. The heap baseline `b1001a5` (slice 32, top-N heap over a full heap
scan) is listed too, since the `G = 1` row falls back to exactly that
path. Each side in its **own Node process**, 7 timed runs, median; data
built once per shape and copied per side. Node v24.22.3, arm64,
macOS 27.2.1. The `b1001a5` column has no `heapRowsScanned` counter (it
predates slice 34); its heap path scans all `N` rows by construction.

| N | G | rows out | plan after | keys read | heap rows scanned | heap ms (b1001a5) | merge ms (56bd896) | after ms |
|---:|---:|---:|---|---:|---:|---:|---:|---:|
| 1000 | 100 | 10 | merge | 1 | 0 | 7.85 | 0.14 | 0.17 |
| 5000 | 500 | 10 | merge | 1 | 0 | 157.20 | 0.38 | 0.52 |
| 20000 | 2000 | 10 | merge | 1 | 0 | 866.73 | 1.28 | 1.37 |
| **20000** | **1** | **10** | **top-n (declined)** | **0** | **20000** | **720.88** | **952.06** | **931.43** |

Reading the table honestly:

- **The losing row stops losing**: at `G = 1` the first group holds all
  20000 rows (`> 2 * 10`), so slice 34 declines the merge, reads **0**
  index keys and scans the heap (20000 rows) with the bounded top-N heap
  instead of sorting the whole group in memory. On this run the merge
  measured **952.06 ms** and the fallback **931.43 ms**; the slice-33 run
  measured **822.21 → 1469.93 ms**, so the ms swing on this row is noisy
  across runs, and the durable evidence is the **plan**: keys read 1 → 0
  and the whole-group sort is gone. No claim of a large ms win on this
  row.
- **The winning rows do not regress in plan**: `G = 100/500/2000` still
  report the merge, read **1** index key, scan **0** heap rows, and the ms
  are within noise of slice 33 (0.14 → 0.17, 0.38 → 0.52, 1.28 → 1.37;
  the rule adds one O(1) lookahead). Against the heap baseline they are
  the same large win as slice 33 (7.85 → 0.17, 157.20 → 0.52,
  866.73 → 1.37).
- **No sixth plan value**: a declined shape reports `'top-n'`, the prior
  value, because it really is the prior top-N plan — not a new one. The
  five order values are unchanged: `'sort'`, `'top-n'`, `'index-limit'`,
  `'index-limit-stream'`, `'index-limit-stream-null'`,
  `'index-limit-merge'`.
- Every prior shape is re-tested **by name** in `test/slice34.test.mjs`:
  single-key (`'index-limit-stream'`, `'index-limit-stream-null'`,
  `'index-limit'`), the two-key merge, `DESC`, NULL key, non-indexed
  first key, `WHERE`, `GROUP BY`, `DISTINCT`, composite index, no LIMIT
  (`'sort'`).
- The bound `MERGE_GROUP_FACTOR = 2` is a chosen, justified constant, not
  a measured optimum; no claim is made that 2 is the best cut-off.

## Slice 35 — index-ordered merge for a predicate on the first key

Shape: same fixture as slices 33/34 — `t (id INT PRIMARY KEY, a INT, b INT)`,
`N` rows, `a = i % G`, `b = (i * 7) % 97`, `CREATE INDEX ON t (a)`,
`SELECT * FROM t WHERE <predicate on a> ORDER BY a, b LIMIT <n>`. `before` =
`455d957` (slice 34: no predicate merge, so the shape falls to the top-N heap
over a full heap scan); `after` = the slice-35 working tree (the merge reads
only the keys inside the predicate range, in order, and stops at LIMIT).
Metric: **index keys touched** (`indexStats('t','a').keyReads` delta) and
**heap rows scanned** (`db.heapRowsScanned` delta). Each side in its **own
Node process**, 7 timed runs, median; data built once per shape and copied per
side. Node v24.22.3, arm64, macOS 27.2.1.

| shape | N | G | where | limit | plan after | rows | keys | heap rows | before ms | after ms |
|---|---:|---:|---|---:|---|---:|---:|---:|---:|---:|
| narrow range | 1000 | 100 | `a >= 10 AND a <= 19` | 10 | merge | 10 | 1 | 0 | 0.92 | 0.09 |
| narrow range | 5000 | 500 | `a >= 10 AND a <= 19` | 10 | merge | 10 | 1 | 0 | 3.20 | 0.48 |
| narrow range | 20000 | 2000 | `a >= 10 AND a <= 19` | 10 | merge | 10 | 1 | 0 | 10.97 | 1.20 |
| equality | 20000 | 2000 | `a = 5` | 10 | merge | 10 | 1 | 0 | 1.12 | 1.08 |
| **G = 1 decline** | **20000** | **1** | **`a = 0`** | **10** | **top-n (declined)** | **10** | **0** | **20000** | **854.00** | **897.98** |
| wide range, small LIMIT | 20000 | 2000 | `a >= 0` | 10 | merge | 10 | 1 | 0 | 822.50 | 1.13 |
| **wide range, LIMIT = N** | **20000** | **2000** | **`a >= 0`** | **20000** | **merge** | **20000** | **2000** | **0** | **823.31** | **956.30** |

The same slice-33/34 fixture re-run with no predicate (before `455d957`, after
slice 35), to show the older rows did not regress:

| N | G | rows out | plan | keys read | heap rows scanned | before ms | after ms |
|---:|---:|---:|---|---:|---:|---:|---:|
| 1000 | 100 | 10 | merge | 1 | 0 | 0.08 | 0.08 |
| 5000 | 500 | 10 | merge | 1 | 0 | 0.29 | 0.31 |
| 20000 | 2000 | 10 | merge | 1 | 0 | 1.06 | 1.11 |
| **20000** | **1** | **10** | **top-n (declined)** | **0** | **20000** | **700.64** | **675.38** |

Reading the table honestly:

- **The predicate is now bounded, and the win is the skipped heap scan.**
  With a narrow range the merge reads **1** index key (the first group in
  range already fills LIMIT 10) and **0** heap rows, where slice 34 read 0
  index keys and scanned all N heap rows: 10.97 → 1.20 ms at N=20000, and
  the wide-range `a >= 0` row drops from 822.50 to 1.13 ms because the
  merge no longer starts from the index's first key when the range says
  otherwise.
- **The G = 1 decline still applies, now to the first group OF THE RANGE.**
  `a = 0` with one group of 20000 rows is declined to `'top-n'` (0 keys,
  heap scanned) exactly as in slice 34; the lookahead reads the first key
  of the predicate range, not the first key of the index. ms on that row is
  noise (854 → 898) — the claim is the plan, not the ms.
- **The wide range with `LIMIT = N` is a loss on ms, not on keys.** When
  the LIMIT asks for every row in the range, the merge still walks all
  2000 keys and sorts each group by `b` in memory, which is more work than
  the heap's bounded sort (823.31 → 956.30 ms). It is honest to say so: the
  merge is a win when the LIMIT is small relative to the range, and a loss
  when the LIMIT asks for most of the range. `keys` 2000 vs 0 also shows
  the index work the merge does when it cannot stop early.
- **Equality on `a = 5` is a wash on ms** (1.12 → 1.08) because the whole
  range is one group of 10 rows — the merge and the heap both do a bounded
  amount of work; the plan value changes to `'index-limit-merge'` and the
  heap scan is skipped, but no ms win is claimed there.
- No sixth plan value: the merge reuses `'index-limit-merge'`; a declined
  shape reports `'top-n'`. The five/six order values are unchanged.

## Slice 48 — the estimate is selective: an equality on an indexed column is counted, not the whole chain

Shape: three INNER tables, `a` 3000 rows with a unique `k` and a single-column index on
`a.k`, `b` 30 rows, `c` 1000 rows (no index on `c.k`). Query:
`SELECT c.id, b.id, a.id FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k WHERE a.k = 7`.
`before` = `356ec82` (slice 47: the estimate counts the whole index version chain with no
predicate), `after` = the slice-48 commit. Each side in its **own** Node process, warm-up
then **median**; `explain()` runs 21 times and `query` 21 times. Node v24.22.3, arm64,
macOS 27.2.1.

`joinOrderOf`'s `count(x)` now pushes the side's **single-column equality** predicates into
`indexCountOf`'s `where`, so the side whose WHERE selects one key is counted as **1** row
instead of its full 3000-row chain. Only an equality on an indexed column narrows: a
predicate on an unindexed column (or a non-equality) leaves the full-chain count, never a
silent 0.

| shape | Side | `explain` ms (median) | `query` ms (median) | rows est (c, b, a) | cost written / reversed | plan | chosen |
|---|---|---|---|---|---|---|---|
| **selective: a=3000, b=30, c=1000, `WHERE a.k = 7`** | before `356ec82` | 0.388 | 5.802 | 1000, 30, **3000** | 31030 / 90003030 | `seq` | `c, b, a` |
| **selective** | after | **0.274** | **5.506** | 1000, 30, **1** | 31030 / **30031** | **`cost-ordered`** | **`a, b, c`** |
| `loss2` a=3 b=30 c=20000, no WHERE | before | 3.044 | 720.745 | 20000, 30, 3 | 620030 / 1800033 | `seq` | `c, b, a` |
| `loss2` | after | 2.596 | 697.046 | 20000, 30, 3 | 620030 / 1800033 | `seq` | `c, b, a` |
| `small` a=3 b=30 c=120, no WHERE | before | 0.051 | 0.144 | 120, 30, 3 | 3750 / 10833 | `seq` | `c, b, a` |
| `small` | after | 0.076 | 0.143 | 120, 30, 3 | 3750 / 10833 | `seq` | `c, b, a` |

- **The win is the estimate and the order, not the ms.** With `a.k` indexed the count for
  `a` drops 3000 → 1, the reversed price drops 90003030 → 30031 and beats the written
  31030, so `explain().plan` becomes `'cost-ordered'` and the chain is walked `a, b, c`.
  `lost2` and `small` (no WHERE) are **unchanged by name** — same rows, same cost pair,
  same `reason` (`cost-model-written-cheaper`), same `plan` and `joinSteps` — and the
  `WHERE` query gets the same 1-row result as before (`query` rows equal).
- **A predicate on an unindexed column leaves the full count.** `WHERE a.v = 3` (a.v not
  indexed) keeps `a` at 3000 and the written order (`plan` `seq`, cost 31030 / 90003030);
  `WHERE c.k = 7` (c.k not indexed) keeps `c` at 1000. That is the negative case the
  slice's test pins: the estimate falls back to the full chain, not to 0.
- **Honest loss rows: none on this shape, and the tiny shapes got faster, not slower.**
  The tiny row `a=3000, b=3, c=3` (`WHERE a.k = 7`) measured `explain` 0.264 → 0.078 ms and
  `query` 0.189 → 0.049 ms — both under 0.3 ms and inside the noise; no shape measured a
  regression on ms. The claim is the estimate number and the order it picked.
- `pagesTotal` / `pagesWritten` are 0 on every row (no flush between runs).

## Slice 47 — the estimator reads the index instead of the heap (the numbers are the contract, not the ms)

Shape: the slice-45/46 `loss2` chain (`a` 3 rows, `b` 30 rows, `c` 20000 rows, index on
`a.k`). `before` = `367c817` (slice 46, row counts from `snap._rows(table, null).length`),
`after` = the slice-47 commit. Each side in its **own** Node process, **7 runs, median**.
Node v24.22.3, arm64, macOS 27.2.1.

`explain()` was the slowest part of the query: on this shape the row-count estimate cost
more than the join it was planning. `count(x)` in `joinOrderOf` now calls
`indexCountOf` + `snap._indexCount` (the slice-37 path) and falls back to `_rows` only
when the table has no primary key; `_joinBuildInfo`'s build-side counts take the same
path. The duck-typed statement carries `limit: null`, or `indexCountOf` returns null
silently and nothing changes.

| shape | Side | `explain` ms (median) | `query` ms (median) | plan | cost written / reversed | rows est | heap rows scanned by explain |
|---|---|---|---|---|---|---|---|
| **`loss2` a=3 b=30 c=20000, index on `a.k`** | before `367c817` | **3718.529** | 1463.651 | `seq` | 620030 / 1800033 | c 20000, b 30, a 3 | **80129** |
| **`loss2`** | after | **7.032** | 1100.952 | `seq` | 620030 / 1800033 | c 20000, b 30, a 3 | **0** |
| `small` a=3 b=30 c=120, index on `a.k` | before | 0.194 | 0.321 | `seq` | 3750 / 10833 | c 120, b 30, a 3 | 609 |
| `small` | after | 0.143 | 0.173 | `seq` | 3750 / 10833 | c 120, b 30, a 3 | 0 |

- **The estimate numbers are unchanged — that is the contract, not the ms.** Every row
  on both sides reports the same `rows` per side, the same `cost` pair, the same
  `reason` (`cost-model-written-cheaper`) and the same `plan` (`seq`) and `joinSteps`
  (`hash, index-nested-loop`). `test/slice47.test.mjs` asserts those values by name,
  so a future change that speeds the estimate up by changing the estimate is a failure.
- **The win is `explain` ms and total ms on a shape where the estimate dominated.**
  `explain` 3718.529 → 7.032 ms (≈529×) on `loss2`, and `query` 1463.651 → 1100.952 ms
  because the plan call itself is part of every query. `heapRowsScanned` during
  `explain` alone is **80129 → 0** (the table column, measured in its own run): three
  full `_rows` scans — 20000 + 30 + 3 plus the build-side counts — become zero heap
  rows, all answered from the index version chains.
- **A small table sees ~0.** `small` c=120: `explain` 0.194 → 0.143 ms and `query`
  0.321 → 0.173 ms, both inside the noise of a 0.2 ms measurement; the `small` row is
  the honest "no meaningful win" row. This slice claims no speedup on small tables.
- **The fallback matters and is tested.** A table with no primary-key column (so
  `indexCountOf` returns null) still estimates correctly through `_rows`: `c` 120 rows,
  cost 10950 / 10833, `cost-model`, plan `cost-ordered`, 1200 output rows, and
  `heapRowsScanned` moves — `test/slice47.test.mjs` pins that a fallback happened
  rather than a silent 0. After churn (deletes + updates on `c`), the index estimate
  equals `SELECT COUNT(*) FROM c` and still scans 0 heap rows.
- `pagesTotal` / `pagesWritten` are 0 on every row (no flush between runs).

## Slice 46 — the cost model: per-step price with an index-probe term (`joinOrder.cost`)

Shape: the same three-table INNER chain as slice 45 (`c JOIN b ON b.k = c.k JOIN a ON
b.k = a.k`). `before` = `94b1c8d` (slice 45, row-count estimate only), `after` = the
slice-46 commit, each side in its **own** Node process, **7 runs, median**. Node
v24.22.3, arm64, macOS 27.2.1.

The model prices each order as `r0 + r1 + (r0*r1) * (probe ? 1 : r2)` — step 1 is the
hash over the first two sides, step 2 scans the third side once per accumulated row
unless that side's ON column carries a single-column secondary index, in which case the
probe costs one row. Both prices are exposed as `joinOrder.cost`.

| shape | Side | ms (median) | plan | chosen | reason | cost written / reversed | steps |
|---|---|---|---|---|---|---|---|
| `small-start` a=3 b=30 c=120 | before `94b1c8d` | 0.641 | `cost-ordered` | `[a,b,c]` | `row-estimate` | — | `hash, nested-loop` |
| `small-start` | after | 0.471 | `cost-ordered` | `[a,b,c]` | `cost-model` | 10950 / 10833 | `hash, nested-loop` |
| `big` a=200 b=2000 c=20000 | before | 5005.797 | `cost-ordered` | `[a,b,c]` | `row-estimate` | — | `hash, nested-loop` |
| `big` | after | 5058.554 | `cost-ordered` | `[a,b,c]` | `cost-model` | 8000022000 / 8000002200 | `hash, nested-loop` |
| **`loss2` a=3 b=30 c=20000, index on `a.k`** | before | **1386.157** | `cost-ordered` | `[a,b,c]` | `row-estimate` | — | `hash, nested-loop` |
| **`loss2`** | after | **1531.526** | `seq` | `[c,b,a]` (kept) | `cost-model-written-cheaper` | 620030 / 1800033 | `hash, index-nested-loop` |
| `wash` a=500 b=500 c=500 | before | 20.406 | `seq` | `[c,b,a]` (kept) | `row-estimate-written-smaller` | — | `hash, nested-loop` |
| `wash` | after | 23.462 | `seq` | `[c,b,a]` (kept) | `cost-model-tie` | 125001000 / 125001000 | `hash, nested-loop` |

- **What the slice fixes is the choice, not the ms.** On `loss2` the row-count rule
  picked `[a,b,c]` (a 3-row `a` end) and paid a full nested-loop scan of the 20000-row
  `c`; the cost model prices `a.k`'s index (`reversed = 1800033` vs `written =
  620030`), keeps the written order, and step 2 becomes `index-nested-loop` again — the
  plan slice 44 had before the estimate existed. `reversedCost < writtenCost` is false,
  so `reordered` stays false and `plan` stays `seq` (no new plan value: the plan did
  not change, only which order it belongs to).
- **Honest loss in ms: `loss2` after is 1531.526 vs before 1386.157, and still slower
  than slice 44's 706.209 for the same `index-nested-loop` plan.** Cause measured: the
  slice-45 estimate counts every side with a full `_rows` scan on every query, and a
  standalone count of the 20000-row `c` costs ~1701 ms in a fresh process; the same
  plan measured 885 ms median on `6b8d391` (slice 44), 1743 ms on `94b1c8d` (slice 45)
  and 1603 ms on this tree. So the ms here is dominated by the estimate's own counting,
  not by the join, and it is present on **both** sides of the before/after column. The
  cost model fixed the plan; it did not make the query faster. Re-runs of the `after`
  `loss2` row: 1539.054, 1443.398, 2160.313 ms; `before` re-run 1528.669 ms — the ms
  difference is noise, the plan change is not.
- **`wash` is a wash:** both orders price at 125001000, the written order is kept, the
  reason is `cost-model-tie`, and 20.406 → 23.462 ms is noise.
- `pagesTotal` / `pagesWritten` are 0 on every row (no flush between runs).
- **Negative case:** a star chain (`c JOIN b ON b.k = c.k JOIN a ON a.k = c.k`) has
  only one connectable order and keeps `plan: 'seq'` and `reason:
  'one-connectable-order'` with **no** `cost` field — `test/slice46.test.mjs` pins it.
  A chain with no secondary index anywhere prices to the slice-45 rule (smaller end
  starts), and a tie keeps the written order. Every existing `plan` / `order` / `join`
  / `joinKind` / `joinSteps` / `buildSide` / `builtSide` / `group` value is re-asserted
  by name in `test/slice46.test.mjs`.

## Slice 45 — first-step join order from a row-count estimate (`explain().plan` reports `cost-ordered`)

Shape: a three-table INNER chain `a JOIN b ON b.k = a.k JOIN c ON c.k = b.k` (written order
`c, b, a` in the SQL below; the middle table `b` connects both ends, so both
`[a,b,c]` and `[c,b,a]` are connectable). The decision is ONE: which end table starts
the chain, chosen by the visible row count of each end (`joinOrder.rows` reports the
estimate per side in written order). `before` = `6b8d391` (slice 44), `after` = the
slice-45 commit, each side in its **own** Node process, **7 runs, median**. Node
v24.22.3, arm64, macOS 27.2.1. Query: `SELECT c.id AS cid, b.id AS bid, a.id AS aid
FROM c JOIN b ON b.k = c.k JOIN a ON b.k = a.k`.

| shape | Side | ms (median) | plan | chosen | steps | pagesTotal | pagesWritten |
|---|---|---|---|---|---|---|---|
| `small-start` a=3 b=30 c=120 | before `6b8d391` | 0.598 | `seq` | — (no decision) | `hash, nested-loop` | 0 | 0 |
| `small-start` | after | 0.465 | `cost-ordered` | `[a,b,c]` | `hash, nested-loop` | 0 | 0 |
| `big` a=200 b=2000 c=20000 | before | 4732.376 | `seq` | — | `hash, nested-loop` | 0 | 0 |
| `big` | after | 4560.325 | `cost-ordered` | `[a,b,c]` | `hash, nested-loop` | 0 | 0 |
| **`loss2` a=3 b=30 c=20000, index on `a.k`** | before | **706.209** | `seq` | — | `hash, index-nested-loop` | 0 | 0 |
| **`loss2`** | after | **1377.954** | `cost-ordered` | `[a,b,c]` | `hash, nested-loop` | 0 | 0 |
| `wash` a=500 b=500 c=500 | before | 11.493 | `seq` | — | `hash, nested-loop` | 0 | 0 |
| `wash` | after | 15.014 | `seq` | `[c,b,a]` (not reordered) | `hash, nested-loop` | 0 | 0 |

- **The honest losing row is `loss2`:** the estimate picks `[a,b,c]` because `a` has 3
  rows and `c` has 20000, but `a.k` carries a single-column index, so the old written
  order got an `index-nested-loop` probe on step 2 and the new order rebuilds a hash
  table over 20000 rows instead: **706.209 → 1377.954 ms (≈1.95× slower)** and step 2
  falls from `index-nested-loop` to `nested-loop`. The estimate is row-count-only; it
  does not know about index availability on the far side, which is the named limit.
- **`wash` is declared a wash:** the plan value stays `seq`, the written order is kept
  (`reordered: false`, reason `row-estimate-written-smaller`), and the ms difference
  (11.493 → 15.014) is noise on equal-size tables; no claim is made there.
- **The wins are not the claim.** `small-start` and `big` are faster (0.598 → 0.465,
  4732.376 → 4560.325 ms) but the claim of this slice is that the estimate is
  **observable** (`joinOrder.rows`, `joinOrder.chosen`, `joinOrder.reason`) and that it
  drives the first step — not that the engine got faster. Slice 26 already measured the
  join heuristic as within noise (small JOIN big N=200 0.4 → 0.5, N=4000 132.4 → 131.0).
- `pagesTotal` and `pagesWritten` are 0 on every row (the fixture builds no secondary
  index except `loss2`, where the index is on `a.k` and the benchmark does not flush
  between runs).
- One connectable order (a star: `c JOIN b ON b.k = c.k JOIN a ON a.k = c.k`) keeps
  `plan: 'seq'` and reports `joinOrder.reason: 'one-connectable-order'`; a tie keeps
  the written order; outer joins keep `seq`. All existing `plan` / `order` / `join` /
  `joinKind` / `joinSteps` / `buildSide` / `builtSide` / `group` values are re-asserted
  by name in `test/slice45.test.mjs`.

## Slice 44 — B-tree page split (a hot key's version chain no longer overflows one page)

Shape: `t (id INT PRIMARY KEY, k INT, v INT)` with `rows` rows, `k = i % 20`; then `hot`
more rows inserted with the **same** key `7`, so that one key's version chain grows. The
measured operation is the insert batch plus the index flush, and the reload that follows it.
`before` = `e315351` (slice 43), `after` = the slice-44 commit, each in its **own** Node
process, **7 runs, median**. Node v24.22.3, arm64, macOS 27.2.1.

| rows / hot | Side | ms (median) | pagesTotal | pagesWritten | keys after reload | found of 20 |
|---|---|---|---|---|---|---|
| 400 / 600 | before `e315351` | 105.161 | 11 | 11 | 20 | **19** (one key lost) |
| 400 / 600 | after | 109.112 | 22 | 22 | 20 | **20** |
| 200 / 60 | before `e315351` | 28.998 | 6 | 6 | 20 | 20 |
| 200 / 60 | after | 28.138 | 6 | 6 | 20 | 20 |
| 1000 / 900 | before `e315351` | **throws on reload** | — | — | — | — |
| 1000 / 900 | after | 263.788 | 37 | 37 | 20 | **20** |

- **The honest losing row is the 400/600 one on ms:** 105.161 → 109.112 ms (+3.8%, within
  noise on this machine) while the page count **doubles** (11 → 22) and `pagesWritten`
  doubles with it (11 → 22) — the split writes more pages because the key's chain now spans
  them. The claim is **not** ms; it is that no data page exceeds the slot capacity and every
  key survives a reload.
- **The 1000/900 `before` row is a hard failure, not a slow row:** the old image truncates the
  slot frame at the page boundary, the JSON parse throws on reload, and the key set is gone
  (`SyntaxError: Unexpected non-whitespace character after JSON at position 35` in
  `Database._slotEntries`). That is the same defect the fail-before recorded on `e315351`.
- **The 200/60 row does not split** (6 pages both sides): below the slot budget the split
  code is a no-op and the numbers are within noise (28.998 → 28.138 ms).
- **What this does NOT claim:** no B-tree node merge on delete is *not* needed to shrink the
  image — `db.vacuum()` + `db.checkpoint()` already shrinks it (measured in
  `test/slice44.test.mjs`: 12 → 5 pages after 400 superseded versions are dropped), and
  `DELETE` alone leaves the tombstone as the newest version so the chain length is unchanged.
  No planner, no join ordering.

## Slice 43 — a covering read for joins (the probe side stops fetching heap rows)

Before: commit `bc2a709` (slice 42) — an `index-nested-loop` join probed the
probe side's in-memory index chain but still resolved each probed tuple from
the heap, and the probe path never incremented `heapRowsFetched` at all, so
the counter could not tell a covering probe from a heap one (`pagesVisited`
delta **0**). After: the working tree — when the probe side's single-column
secondary index carries the ON column and **every projected column of that
side** is that same column, the probe reads the key's slot from the on-disk
index image (counting the directory page and the data page it points at in
`pagesVisited`) and fetches **0** heap rows for the probe side. The **build
side is untouched**: it still reads its own heap rows. `SELECT *`, an
aggregate/expression projection, and a projection naming a column outside the
index all keep the prior path and still count their probe heap rows.

Method: each side in its **own** Node process (`node /tmp/bench43.mjs <repo>
<label>`), Node **v24.22.3**, arm64, macOS 27.2.1; `a (id INT PRIMARY KEY, k
INT)` with `N` rows and `b (id INT PRIMARY KEY, k INT, v INT)` with `2N`
rows, `k = i % 20`, `CREATE INDEX ON b (k)`, 7 runs, **median**, timed region
= one `db.query(...)` on a fresh database per run. Before = `bc2a709`, after =
working tree.

| shape | N (a/b) | rows | heapRowsFetched before → after | pagesVisited (after) | keyReads | ms before → after | verdict |
|---|---|---|---|---|---|---|---|
| **covering** `SELECT a.id, b.k` | 20 / 40 | 40 | 20 → **20** | 40 | 20 | 0.246 → **1.539** | **loss on ms** — 20 probe keys × 2 page reads cost more than 20 heap rows |
| **covering** `SELECT a.id, b.k` | 200 / 400 | 4,000 | 200 → **200** | 40 | 200 | 1.394 → **3.347** | **loss on ms** |
| **covering** `SELECT a.id, b.k` | 2000 / 4000 | 400,000 | 2000 → **2000** | 40 | 2000 | 147.073 → **216.685** | **loss on ms** |
| **non-covering** `SELECT a.id, b.v` | 200 / 400 | 4,000 | 200 → **4,200** | 0 | 200 | 1.228 → **2.603** | the counter now shows the probe's 4,000 heap rows |

**Honest losing rows:** every covering row is slower on ms than the slice-42
path — the page walk is a real cost (1.539 ms against 0.246 ms at N=20), and
the slice-43 code does not claim a speed win. What it claims is the counter:
before, the probe's heap reads were invisible; after, a covering probe
contributes **0** of the join's `heapRowsFetched` (the 20 / 200 / 2000 above
is the **build** side only), while the non-covering projection contributes
its 4,000 probe rows on top of the build side's 200. `pagesVisited` = 40 =
20 distinct keys × 2 pages (header directory + one data page), so the read is
a counted walk, not a claimed seek.

## Slice 42 — a `!=` projection through the index (`heapRowsFetched` = 0, pages walked)

Before: commit `18be2cb` (slice 41) — `SELECT g FROM t WHERE g != 7` planned `'seq'`,
fetched every heap row and visited **0** index pages. After: the working tree — the
single-column secondary index serves a `!=`-only projection, so the scan walks the whole
index image (header page + every data page), re-checks the predicate per tuple and fetches
**0** heap rows. A composite index, or a predicate on a non-indexed column, still falls back
to `'seq'`.

This is a **correctness / index-coverage** win with a **latency** cost at the small end: the
walk cannot seek, because `!=` excludes one key and reads the rest of the key space.

Method: each side in its **own** Node process (`node /tmp/bench42.mjs <repo> <label>`),
Node **v24.22.3**, arm64, macOS 27.2.1; `t (id INT PRIMARY KEY, g INT, n INT)` with
`g = i % 10`, `CREATE INDEX ON t (g)`, 7 runs, **median**, timed region = one
`db.query('SELECT g FROM t WHERE g != 7')` on a fresh database per run. Before = `18be2cb`,
after = working tree. `pagesVisited` is the delta across the one query.

| N | plan before → after | heapRowsFetched before → after | pagesVisited (after) | ms before → after | verdict |
|---|---|---|---|---|---|
| 50 | seq → **secondary-index** | 50 → **0** | 2 | 0.068 → **0.092** | **loss on ms** — the walk costs more than 50 heap rows |
| 500 | seq → **secondary-index** | 500 → **0** | 11 | 2.658 → **0.118** | win |
| 5000 | seq → **secondary-index** | 5000 → **0** | 11 | 133.066 → **0.773** | win |

**Honest losing row:** N=50, `SELECT g FROM t WHERE g != 7` — 0.068 ms on the heap scan
against **0.092 ms** through the index, while `heapRowsFetched` drops 50 → 0. A tiny table
loses on latency; the claim is index coverage, not speed.

`pagesVisited` is at least the index page count in every row (2 ≥ 1 at N=50, 11 ≥ 5 at
N=500, 11 ≥ 10 at N=5000): the scan walks the directory page and every data page, it does
not claim a seek. At N=5000, 11 of 10+1 pages are touched, i.e. the whole image.

## Slice 41 — B-tree page format: ordered slot frames, a page directory and a `pagesVisited` counter

The index image is no longer one JSON blob per data page. Each page is a slot frame:
a header line (`magic`, 1-based `page`, `slots`, `first`/`last` key), one JSON line per key
slot in key order, and a crc32 footer line; the file header carries a page directory
(first key of each page, thinned by `stride`). `db.pagesVisited` counts pages read by
`db.indexLookup(table, col, key)`, which binary-searches the directory and reads only the
page(s) it points at.

Method: each side in its **own** Node process (`node /tmp/bench41.mjs <repo> <label>` for the
flush numbers, `node /tmp/bench41b.mjs <repo> <label>` for the lookup numbers); 7 runs per
cell, median reported. Before = `027feae` (single JSON blob pages, no `indexLookup`).

### One insert's flush cost and the index size

| N | pages before → after | one-insert flush before → after (ms) | reopen + lookup before → after (ms) | verdict |
|---|---|---|---|---|
| 50 | 1 → 2 | 22.87 → **21.07** | 5.96 → **4.00** | win |
| 500 | 9 → 15 | 22.72 → **21.78** | 7.04 → **5.66** | win |
| 10000 | 178 → 321 | 49.92 → **56.95** | 36.01 → **39.96** | **loss** — the slot frames cost more than the single blob at large N (and the page count is 1.8× because each page now carries a header + footer line and packs to 60% of a page) |

**Honest losing row:** N=10000, one-insert flush 49.92 → 56.95 ms and reopen+lookup
36.01 → 39.96 ms. The format is a structure win (ordered slots, per-page crc, a directory),
not a speed win at the top end.

### Key lookup: the `pagesVisited` counter

Before, there was no `indexLookup` and no page counter: the lookup column is
`db.query('SELECT * FROM t WHERE g = 3')` on an open database. After, it is
`db.indexLookup('t', 'g', 3)`.

| N | pages | lookup before → after (ms) | `pagesVisited` |
|---|---|---|---|
| 50 | 2 | 0.094 → **0.139** | 2 |
| 500 | 15 | 0.119 → **0.151** | 2 |
| 10000 | 321 | 0.082 → **0.171** | 2 |

**Honest losing rows:** every size, the new read is slower on ms than the old in-memory query
(the before column includes executing the SQL, not just the disk read, so this is a shape
comparison, not a like-for-like one). What the counter does claim: the lookup touches 2 pages
at all three sizes (header directory + one data page), not O(n) pages; at N=10000 that is 2 of
321 pages. The ms loss is reported as measured.

## Slice 40 — covering-index-only projection read (`heapRowsFetched` = 0)

Before: commit `9e9cb1d` (slice 39) — a `SELECT g FROM t WHERE g = 7` already
reported `plan: 'secondary-index'` and `heapRowsScanned` delta 0, but the
newest-visible-version check still walked the **heap** tuple list per row
(`tbl.tuples.some`), and no `heapRowsFetched` counter existed to see it.
After: the working tree — the check reads the **primary-key index chain**
(one map lookup), so a projection of indexed columns fetches **0** heap rows;
`db.heapRowsFetched` is the new counter (heap tuple reads for version
resolution), and the seq scan increments it too.

Method: each side in its **own Node process**, Node **v24.22.3**, arm64,
macOS 27.2.1, `t (id INT PRIMARY KEY, g INT, n INT)` with `g = i % 10`,
`CREATE INDEX ON t (g)`, 7 runs, **median**, timed region = one `db.query(...)`
on a fresh database per run.

| shape | N | before plan | after plan | before heapRowsFetched | after heapRowsFetched | before ms | after ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `SELECT g WHERE g = 7` | 200 | secondary-index | secondary-index | (no counter) | **0** | 0.53 | **0.09** |
| `SELECT g WHERE g = 7` | 20000 | secondary-index | secondary-index | (no counter) | **0** | 524.41 | **0.65** |
| `SELECT g, n WHERE g = 7` | 20000 | secondary-index | secondary-index | (no counter) | **0** | 274.41 | **0.76** |
| `SELECT * WHERE g = 7` | 20000 | secondary-index | secondary-index | (no counter) | **0** | 108.69 | **0.65** |
| `SELECT g ORDER BY g LIMIT 5` (control) | 20000 | secondary-index | secondary-index | (no counter) | 0 | 242.39 | 227.16 |
| **tiny N=5** `SELECT g, n WHERE g = 3` | 5 | secondary-index | secondary-index | (no counter) | 0 | 0.067 | **0.138** |
| **tiny N=20** `SELECT g, n WHERE g = 3` | 20 | secondary-index | secondary-index | (no counter) | 0 | 0.110 | 0.085 |
| **tiny N=100** `SELECT g, n WHERE g = 3` | 100 | secondary-index | secondary-index | (no counter) | 0 | 0.108 | 0.085 |

Reading the table honestly:

- **The durable claim is the counter, not the ms.** `heapRowsFetched` delta
  is **0** for every projection shape, including `SELECT *` (the secondary
  index entry carries the full row values, so no heap tuple is read). The
  ms numbers follow from removing an O(rows) walk per row: 524.41 → 0.65 ms
  at N=20000 for `SELECT g`, 274.41 → 0.76 for `SELECT g, n`, 108.69 → 0.65
  for `SELECT *`.
- **The honest losing row is the tiny table: N=5 0.067 → 0.138 ms.** A
  5-row table through the index path pays the index lookup and chain walk for
  no benefit; N=20 (0.110 → 0.085) and N=100 (0.108 → 0.085) are already
  wins. The path is chosen by shape, not by a cost model.
- **The control is unchanged** (242.39 → 227.16 ms, both `'secondary-index'`;
  the ordered cursor was not touched this slice).
- **What this does NOT claim:** no new plan value (still `'secondary-index'`
  — the plan is the same secondary-index read, only the version check moved
  off the heap), no cost model / planner (tiny tables lose and are measured),
  no `!=` index-only for a composite index, no B-tree page format. The
  `!=` projection shape (`SELECT g WHERE g != 7`) still takes the heap.

## Slice 39 — `!=` index-only `COUNT(*)` (and where the index walk loses)

Before: commit `fc657a4` (slice 38) — a `!=`-only predicate on a single-column
secondary index fell back to the heap (`plan: 'seq'`), so `COUNT(*) WHERE g != 7`
at N=20000 cost ~900 ms. After: the working tree — a **single-column** index
walks its keys and re-checks the predicate per tuple (`plan: 'index-only'`),
so the count is the arithmetic complement of the excluded key(s) without a
heap scan. A **composite** `(g, n)` index with only `!=` still falls back to
`seq` (its range needs a real bound on the leading column); `!=` on an
unindexed column still falls back to `seq`.

Method: each side in its **own Node process**, Node **v24.22.3**, arm64,
macOS 27.2.1, `t (id INT PRIMARY KEY, g INT, n INT)` with `g = i % 10` (10
distinct keys) unless the row says otherwise, `CREATE INDEX ON t (g)`, 7 runs,
**median**, timed region = one `db.query(...)` on a fresh database per run.
`keys` = `indexStats().keyReads` delta for the query.

| shape | N | before plan | after plan | before ms | after ms | after keys |
| --- | --- | --- | --- | --- | --- | --- |
| `WHERE g != 7` (10 keys) | 200 | seq | **index-only** | 0.44 | **0.11** | 10 |
| `WHERE g != 7` (10 keys) | 5000 | seq | **index-only** | 62.49 | **0.52** | 10 |
| `WHERE g != 7` (10 keys) | 20000 | seq | **index-only** | 903.60 | **3.46** | 10 |
| `WHERE g = 7` (control) | 20000 | index-only | index-only | 0.73 | 0.33 | 1 |
| **high-cardinality N=3** `WHERE g != 1` | 3 | seq | **index-only** | 0.079 | **0.098** | 3 |
| **high-cardinality N=10** `WHERE g != 1` | 10 | seq | **index-only** | 0.101 | **0.104** | 10 |
| **high-cardinality N=50** `WHERE g != 1` | 50 | seq | **index-only** | 0.167 | **0.240** | 50 |

Reading the table honestly:

- **The durable claim is the plan and the key count, not the ms.** The
  `!=` count on a single-column index no longer scans the heap: at N=20000
  it walks 10 keys instead of 20000 rows, and 903.60 → 3.46 ms is the
  measurement of that. At N=5000: 62.49 → 0.52 ms; at N=200: 0.44 → 0.11 ms.
- **The losing rows are the tiny high-cardinality tables: N=3 0.079 → 0.098,
  N=50 0.167 → 0.240 ms.** When the table has as many distinct keys as rows,
  walking the key list plus the per-tuple visibility re-check costs more than a
  3-to-50-row heap scan. The N=10 row (0.101 → 0.104) is within noise. The
  index path is chosen by shape, not by a cost model, so these small tables
  pay a little for the plan; a future slice could keep the heap for tiny
  cardinality.
- **The control is unchanged** (0.73 → 0.33 ms, both `'index-only'`).
- **What this does NOT claim:** no new plan value (still `'index-only'`), no
  `!=` index-only path for a **composite** index (falls back to `seq`), no
  planner or cost model, no covering-index read beyond a bare `COUNT(*)`, no
  `!=` on an unindexed column (falls back to `seq`).

## Slice 38 — composite-index `COUNT(*)` correctness (and the cost of falling back)

Before: commit `c95eac0` (slice 37) — `indexCountOf` accepted a predicate on
**any** column of a composite index, but `range()` needs a bound on the
**leading** column. So on a `(g, n)` index, `SELECT COUNT(*) FROM t WHERE n = 5`
and `SELECT COUNT(*) FROM t WHERE g != 3` took `'index-only'` and returned
**0** while the heap held 1 and 18000 rows — a wrong count, fast.

After: the working tree — `indexCountOf` mirrors `_plan`'s rule (a real bound
`=, <, <=, >, >=` on the leading column), so those shapes fall back to the
heap (`plan: 'seq'`) and return the right count; the leading-column shapes
(`g = 3`, `g = 3 AND n = 33`) still report `'index-only'`.

Method: each side in its **own Node process**, Node **v24.22.3**, arm64,
macOS 27.2.1, `t (id INT PRIMARY KEY, g INT, n INT)` with `g = i % 10`,
`CREATE INDEX ON t (g, n)` unless noted, 7 runs, **median**, timed region =
one `db.query(...)` on a fresh database per run. `heapRows` = the row count of
the same query as `SELECT id ...` (the oracle).

| shape | N | before plan | after plan | before count | after count | heapRows | before ms | after ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `WHERE n = 5` (trailing only) | 20000 | index-only | **seq** | **0 (wrong)** | **1** | 1 | 0.07 | 1.02 |
| `WHERE n = 5` (trailing only) | 50 | index-only | **seq** | **0 (wrong)** | **1** | 1 | 0.08 | 0.07 |
| `WHERE g != 3` (`!=` only) | 20000 | index-only | **seq** | **0 (wrong)** | **18000** | 18000 | 0.07 | **1026.17** |
| `WHERE g = 3` (leading) | 20000 | index-only | index-only | 2000 | 2000 | 2000 | 1.70 | 1.85 |
| single `(g)` `WHERE g = 3` (control) | 20000 | index-only | index-only | 2000 | 2000 | 2000 | 0.58 | 0.59 |

Reading the table honestly:

- **The durable claim is the count, not the ms.** Two shapes that returned
  `0` from the index now return the heap's answer (`1` and `18000`) because
  they fall back to the seq scan. That is the slice.
- **The `!=` row is the honest losing row, and it is a big one: 0.07 → 1026.17 ms**
  at N=20000. The old number was fast only because it was wrong (it returned
  0 rows for a predicate matching 18000). A `!=`-only predicate on a composite
  index now scans the whole heap and sorts/aggregates the 18000 matching rows;
  the single-column index has the same `!=` fallback (`_bound` yields no
  bounds for `!=`), so this is the cost of the correct path, not a regression
  introduced by the fix. A future slice could keep `!=` index-only by walking
  every key except the excluded one.
- **The trailing-column row is a smaller loss on ms (0.07 → 1.02 ms at
  N=20000, a wash at N=50)** and a win on correctness (0 → 1).
- **The leading-column rows are unchanged** (1.70 → 1.85 and 0.58 → 0.59,
  both within noise) and still report `'index-only'`.
- **What this does NOT claim:** no new plan value (still `'index-only'` /
  `'seq'` / `'secondary-index'`), no `!=` index-only path, no covering-index
  read beyond a bare `COUNT(*)`, no planner, no B-tree page format.

## Slice 37 — index-only `COUNT(*)`

Before: commit `38e8d56` (slice 36) — `SELECT COUNT(*) FROM t` is a full heap
seq scan (`plan: 'seq'`); a `COUNT(*)` with a predicate on an indexed column
still reads the heap (`plan: 'secondary-index'` / `'index'`).

After: the working tree — the count is taken from the index version chains
with the same snapshot visibility and newest-visible-version rules the heap
scan applies, so the heap tuple list is never touched and
`heapRowsScanned` does not move. `explain().plan` reports a new value
`'index-only'` for exactly this shape; every other aggregate shape keeps its
prior value.

Method: each side in its **own Node process**, Node **v24.22.3**, arm64,
macOS 27.2.1, `t (id INT PRIMARY KEY, g INT, n INT)` with `g = i % 10` and a
single-column index on `g`, 7 runs, **median**. Timed region = one
`db.query(...)` on a fresh database per run. `N = 20000` unless noted.
`keys` = `indexStats('t', 'g').keyReads` delta.

| shape | N | before plan | after plan | before ms | after ms | after keys |
| --- | --- | --- | --- | --- | --- | --- |
| whole-table `COUNT(*)` | 20000 | seq | **index-only** | 965.64 | **1.33** | 0 (PK keys) |
| PK range `id BETWEEN 100 AND 199` | 20000 | index | **index-only** | 0.37 | 0.36 | 0 |
| secondary `g = 7` | 20000 | secondary-index | **index-only** | 221.41 | **0.61** | 1 |
| secondary `g >= 8` | 20000 | secondary-index | **index-only** | 442.42 | **2.03** | 2 |
| **tiny table `COUNT(*)` (losing row)** | **50** | seq | index-only | **0.07** | **0.16** | 0 |
| **tiny table secondary `g = 7`** | **50** | secondary-index | index-only | **0.07** | **0.16** | 1 |
| control: unindexed `WHERE n = 3` | 20000 | seq | seq | 0.72 | 1.02 | 0 |

Reading the table honestly:

- **The durable claim is the plan value and the heap-read counter, not the
  ms.** The whole-table count goes `seq` → `index-only` with
  `heapRowsScanned` delta 0, the secondary-index counts go
  `secondary-index` → `index-only` with 1 or 2 index keys read instead of a
  heap scan, and the control keeps `seq` and its prior ms.
- **The two tiny-table rows are losses and are reported as such.** At N=50
  the count is already 0.07 ms on the heap, and building the index count
  path's per-key work (a chain walk plus the primary-chain lookup for each
  secondary tuple) makes it **0.16 ms** — roughly 2x slower on a table small
  enough that the heap scan is a handful of tuples. The win appears once the
  table is large enough for the heap scan to dominate (N=20000: 965.64 →
  1.33 ms for the whole table).
- **The PK range row is a wash on ms** (0.37 → 0.36): the pre-change path
  already read the PK index for the range, so the plan value changes but the
  timing does not.
- **What this does NOT claim:** no covering-index-only read beyond
  `COUNT(*)` (a `SELECT` of any column still reads the heap), no planner, no
  B-tree page format, and no change to any aggregate other than a bare
  `COUNT(*)` with no `GROUP BY`/`HAVING`/`DISTINCT`/`ORDER BY`/`LIMIT`.
- The secondary-index count consults the primary-key chain (in memory, one
  map lookup per tuple) to decide the newest-visible-version rule, because a
  key change leaves the old version in the old key's chain; that lookup is
  why the small-table rows lose.

## Slice 36 — WAL-logged index page writes and partial-page repair

Before: commit `388c2fe` (slice 35) — index pages are flushed but **not** WAL-logged,
so a crash between the commit record and the flush leaves a stale image that the
digest check catches and **rebuilds from the heap**; a flipped byte in one index
page also rebuilds the whole index.

After: the working tree — every index flush first appends one `index-page` WAL frame
carrying the whole page image at the applied LSN, then writes the pages. On open the
index is loaded in one of four ways, each counted separately in `indexStats()`:
clean (`pagesRepaired: 0`), page repair (`pagesRepaired`), WAL replay
(`replayedFromWal: 1`), or heap rebuild (`rebuiltFromHeap: 1`, only when no WAL copy
remains — e.g. after a checkpoint truncated the segment).

Method: each side in its **own Node process**, Node **v24.22.3**, arm64, macOS 27.2.1,
`t (id INT PRIMARY KEY, v TEXT, n INT)` with an index on `v`, the index file restored
to the scenario's on-disk state before each timed open, 7 runs, **median**. Timed
region = `Database.open()` + one `SELECT * FROM t WHERE v = 'v3'` so the index load is
inside the measurement. `N = 20000` (399 index data pages) unless noted.

| shape | N | before ms | after ms | before source | after source | after pagesTotal |
| --- | --- | --- | --- | --- | --- | --- |
| clean reopen | 20000 | 54.76 | 58.74 | disk | disk | 399 |
| crash-then-replay (index file emptied) | 20000 | 49.45 | 63.01 | **rebuilt** | **disk** (`replayedFromWal`) | 399 |
| corrupted page (one byte flipped) | 20000 | 49.33 | 57.75 | **rebuilt** | **disk** (`pagesRepaired: 1`) | 399 |
| **tiny index (losing row)** | **20** | **0.38** | **3.92** | rebuilt | disk (`replayedFromWal`) | **1** |

Reading the table honestly:

- **The durable claim is the path and the counter, not the ms.** The crash row goes
  from `rebuilt` to `disk` with `replayedFromWal: 1` and `rebuiltFromHeap: 0`, and
  the corrupted-page row goes from `rebuilt` to `disk` with `pagesRepaired: 1` of
  `pagesTotal: 399` — the WAL restores the index without a heap rebuild, and one
  flipped byte repairs one page. That is what the two new tests assert.
- **ms is not a win on this shape, and the table says so.** The replay path
  (49.45 → 63.01 ms) and the repair path (49.33 → 57.75 ms) are **slower** than the
  heap rebuild they replace at N=20000; the clean reopen is also slightly slower
  (54.76 → 58.74). Both paths are O(index size); the WAL copy adds a frame parse and
  a full page-image write where the rebuild only scanned the heap. The reason to take
  the change is that the index is now **recoverable from the log** (no dependence on
  the heap to hide a stale image), not that it is faster.
- **The tiny index is the honest losing row.** At N=20 (1 data page) the WAL replay
  costs **3.92 ms** against a **0.38 ms** heap rebuild — ~10× more work for the same
  1 page, because the fixed WAL frame read + parse dominates when the image is one
  page. A small index is better served by the rebuild; the code still takes the
  replay path because the WAL copy exists, and that is the measured cost.
- **No plan value changed.** The index WAL is a storage/recovery change; `explain()`
  reports the same values by name (`index-limit-merge`, `index-limit-stream`,
  `index-limit-stream-null`, `secondary-index`, `top-n`, `sort`, `index`,
  `seq`, `index-nested-loop`), re-asserted in `test/slice36.test.mjs`.
- **Still uncovered (named in the README):** join ordering/planner, a
  covering-index-only read, and a B-tree page format (the index is still a sorted
  map in a page image).
