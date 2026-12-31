# Measured join performance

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

## Reproducing

- Bench script: `/tmp/bench25b.mjs` (slice 25 table) and `/tmp/bench26.mjs` (interleaved
  slice 26 table); both import `src/index.js` and take the module path as `argv[2]`.
- Before worktrees: `git worktree add /tmp/pgmvcc-ae3b4df ae3b4df` and
  `git worktree add /tmp/pgmvcc-cbcf4a3 cbcf4a3`.
- Node version: v24.22.3 (`node --version`); numbers vary ±10% run to run on this machine,
  which is why the deltas above are read as noise unless they are large and consistent.
