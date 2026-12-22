# Gantt save benchmark, 2026-12-22

`tools/bench/src/schedule.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `scheduleTask` (ADR-0059, ADR-0071) as an administrator, as a Gantt drag saves it.

Dataset: 100,000 tasks in one project, in chains of four, one task with 200 tasks waiting for it. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 30 runs after 3 warm-up runs.

| Save | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Move one task | 17.2 | 20.7 | 27.9 | pass (150) |
| Move one task with its 3 dependents | 19.1 | 22.3 | 22.9 | pass (150) |
| Split, then join, with 3 dependents (dates and pauses) | 18.3 | 19.6 | 20.2 | pass (150) |
| Move the hub task with its 200 dependents | 74.3 | 106.7 | 113.2 | pass (300) |
| Move 50 selected tasks together with their 150 dependents | 143.5 | 170.0 | 172.1 | pass (300) |
## Reading the results

- Before this change, the same benchmark on this machine gave 215 ms p50 and 276 ms p95 for the hub task with 200 dependents. The report of 2026-12-21 measured 455 ms p95 on a slower run.
- Two changes (ADR-0071 amendment of 2026-12-22) bring it to about 105 ms p95:
  - `applyBatch` writes consecutive updates of one type with one locking read, one multi-row `UPDATE` and one permission check. Writing 201 updates took 140 to 270 ms in the earlier profile and takes about 12 ms now.
  - The dependents are walked once, in the transaction. The second walk, under the dependency lock, runs only when the journal shows a dependency write since the first one began. Each walk takes about 45 ms here.
- The walk is now most of the cost. Its query is `@> ANY (array)` on the dependency field's GIN index, about 0.2 ms for each task in the frontier. 50 selected tasks with 150 dependents spend most of their 145 ms there. When a dependency write does land during a move, the second walk adds as much again: 50 selected tasks then take about 310 ms p95, over the budget, but this is rare.
- Not done: a faster walk, for example a dependency index table. It is worth doing only if real projects show fan-outs much larger than 200.
