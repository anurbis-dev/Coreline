# Formula fields benchmark, 2026-12-24

`tools/bench/src/formula-fields.ts`: schema and formula fields through `MetaService`, data bulk-loaded with SQL, every measured call through `queryRecords`, `facetCounts` or `runAggregates` (ADR-0093).

Dataset: 100,000 tasks on 12,500 shots in the measured project (200,000 tasks in all), 300 people. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 30 runs after 5 warm-up runs, warm cache, times include the Node.js server code.

Page of 100 rows with five row-local formulas: **+0.63 ms** p50 over the same page without them (administrator), **+0.64 ms** for a reader with a row condition. Budget: under +5 ms (pass).

| Request | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Page of 100 tasks, no formula fields (baseline) | 1.0 | 1.4 | 1.5 | none |
| Page of 100 tasks with 5 row-local formulas | 1.6 | 2.1 | 2.4 | none |
| Page of 100 tasks with every formula (7, one through a link) | 2.1 | 2.8 | 3.3 | none |
| Artist page of 100 tasks, no formula fields (baseline) | 2.3 | 3.5 | 3.7 | none |
| Artist page of 100 tasks with 5 row-local formulas | 2.9 | 3.4 | 4.3 | none |
| Filter project tasks: remaining > 5 (first page) | 1.9 | 2.8 | 2.8 | pass (150) |
| Filter project tasks: over is true (first page) | 1.7 | 2.3 | 2.3 | pass (150) |
| Filter project tasks: remaining < -10 (few rows: reads every row) | 5.8 | 8.9 | 9.2 | pass (150) |
| Sort project tasks by bid_j (stored in JSONB, no index; baseline) | 32.9 | 37.1 | 37.2 | none |
| Sort project tasks by remaining (first page) | 40.3 | 43.7 | 49.3 | pass (150) |
| Sort project tasks by ratio (first page) | 108.0 | 136.9 | 151.6 | pass (150) |
| Sort project tasks by label (text, first page) | 74.5 | 116.5 | 124.3 | pass (150) |
| Producer (project condition): sort by remaining | 40.0 | 49.9 | 50.7 | pass (150) |
| Artist (row condition): sort by remaining | 3.5 | 4.4 | 4.7 | pass (150) |
| Panel: project tasks by over (section) | 45.6 | 54.4 | 55.8 | pass (150) |
| Summary row: sum of remaining | 43.2 | 52.9 | 69.3 | pass (150) |
| Group by size, sum of remaining | 64.2 | 66.8 | 106.0 | pass (150) |
| JSONB operands: sort project tasks by remaining_j | 44.7 | 50.6 | 51.1 | none |
| Through a link: sort project tasks by shot_code | 128.4 | 141.9 | 156.2 | none |
| Query field alone: sort project shots by n_tasks (baseline) | 18.7 | 21.3 | 28.2 | none |
| Formula over a query field: sort project shots by busy | 19.6 | 21.4 | 21.4 | pass (150) |

Notes:

- Every budgeted request passes. A whole-type sort by a formula costs what any whole-type sort without an index costs (the JSONB `bid_j` baseline: the scan and the top-N sort carry each row), plus the formula's arithmetic: about 7 ms for `bid - coalesce(spent, 0)`, about 75 ms for `round(spent / bid * 100, 1)` (four guarded operations and a rounding per row). In an `EXPLAIN ANALYZE` of the text sort, the bitmap heap scan of 100,000 rows takes 54 ms of the 81 ms; the expression itself is the smaller part.
- A sort through a link (`entity.code`) reads one shot per task (128 ms p50) and is reported without a budget, like path sorts (ADR-0048).
- The fallback in ADR-0093 (an expression index on a row-local formula over column-stored fields, made by the fast-filter job) is not needed at this size; it is the answer if a studio's formulas over millions of rows ask for it.
