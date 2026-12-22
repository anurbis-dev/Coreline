# Gantt save benchmark, 2026-12-21

`tools/bench/src/schedule.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `scheduleTask` (ADR-0059, ADR-0071) as an administrator, as a Gantt drag saves it.

Dataset: 100,000 tasks in one project, in chains of four, one task with 200 tasks waiting for it. PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 30 runs after 3 warm-up runs.

| Save | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Move one task | 17.9 | 27.0 | 27.2 | pass (150) |
| Move one task with its 3 dependents | 24.1 | 29.8 | 33.2 | pass (150) |
| Split, then join, with 3 dependents (dates and pauses) | 25.9 | 38.2 | 38.9 | pass (150) |
| Move the hub task with its 200 dependents | 327.5 | 455.1 | 458.8 | **fail** (300) |
## Reading the results

- A drag that saves one task, a split, or a move with a few waiting tasks is well inside the budget, so pauses add no visible cost.
- The fan-out case misses the delivery budget. A profile of it shows where the time goes:
  - the walk that plans the move: about 15 ms;
  - the same walk again inside the transaction, under the dependency lock: 15 to 115 ms;
  - `applyBatch` writing and journaling 201 updates one by one: 140 to 270 ms.
- This cost comes from `shift: "dependents"` as ADR-0059 built it, not from splits. One task with 200 tasks waiting for it is rare; a shot's pipeline has a handful.
- Follow-up, recorded in `docs/STATUS.md`: write a batch's updates to one type with one multi-row statement in `applyBatch`. This also speeds up bulk edits.
