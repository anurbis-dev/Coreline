# List field indexes without a pending list, benchmark, 2026-12-23

ADR-0080: `fastupdate = off` on the GIN indexes of list fields (the dependency list among them). `tools/bench/src/schedule.ts` (as in `2026-12-22-gantt-summaries.md`), with three new write cases: one task's name edited, one task's dependency list edited, 100 names in one batch, each through the server's write path (`applyBatch`) on tasks no other case moves.

100,000 tasks in one project, PostgreSQL 16.16, 30 runs after 3 warm-up runs, the task table vacuumed before each case. Main (e41abc4, with the same bench file) on the same machine, runs interleaved: branch, main, branch, main. Each cell gives both runs.

| Case | main p50 / p95 ms | branch p50 / p95 ms | Budget |
|---|---|---|---|
| Move one task | 26.8 / 37.7; 32.0 / 41.0 | 28.7 / 43.1; 34.2 / 45.5 | 150 |
| Move one task with its 3 dependents | 37.6 / 46.8; 38.2 / 43.6 | 39.1 / 44.6; 36.7 / 50.0 | 150 |
| Split, then join, with 3 dependents (dates and pauses) | 32.3 / 42.8; 38.3 / 45.7 | 36.9 / 48.3; 35.3 / 45.9 | 150 |
| Move the hub task with its 200 dependents | 98.4 / 167.2; 106.3 / 162.5 | 62.7 / 78.6; 65.3 / 82.3 | 300 |
| Move 50 selected tasks together with their 150 dependents | 99.3 / 163.0; 101.8 / 162.8 | 63.9 / 78.0; 70.7 / 80.6 | 300 |
| Move the hub task with its 200 dependents, in working days | 127.8 / 168.3; 115.4 / 163.7 | 60.0 / 69.5; 72.1 / 81.8 | 300 |
| Move 50 selected tasks with their 150 dependents, in working days | 104.1 / 146.2; 106.2 / 144.4 | 58.6 / 66.8; 72.5 / 87.4 | 300 |
| Push from the hub task, 200 dependents of every kind and lag, in working days | 72.1 / 126.0; 66.7 / 116.6 | 52.0 / 63.8; 57.2 / 68.7 | 300 |
| Move a group of 500 tasks by its summary, in working days | 68.2 / 81.4; 70.7 / 84.9 | 62.8 / 76.9; 74.1 / 90.6 | 1000 |
| Move a group of 500 tasks by its summary with their 1500 dependents, in working days, back to back | 2,537.5 / 5,769.5; 2,508.0 / 4,276.2 | 430.7 / 537.0; 490.9 / 540.1 | 2000 |
| Move a group of 500 tasks by its summary with their 1500 dependents, in working days, index merged | 296.0 / 333.1; 306.4 / 340.7 | 344.5 / 368.4; 325.1 / 350.4 | 1000 |
| Edit one task's name (single edit) | 4.0 / 6.5; 4.0 / 6.0 | 3.5 / 5.6; 4.3 / 5.9 | 150 |
| Edit one task's dependency list (single edit) | 5.7 / 10.1; 4.8 / 7.8 | 5.9 / 9.9; 5.4 / 8.2 | 150 |
| Edit the names of 100 tasks in one batch | 12.8 / 14.7; 12.7 / 14.0 | 13.3 / 15.7; 13.6 / 14.7 | 300 |

## Reading

- **Back to back** (33 saves of 2,000 rows in a row): 431–491 ms p50 against 2.5 s on main, within the 2 s budget. Reads no longer scan a pending list that grows with every save.
- **The 200-dependent cascades** get faster too (60–72 ms p50 against 98–128 ms): on main they paid for the pending entries the cases before them had left in the dependency index.
- **Write cost.** Single edits and the 100-task batch are unchanged within this machine's noise. The one case that pays is a save writing 2,000 rows on a merged index: 325–345 ms p50 against 296–306 ms (about 10%), because each new row version inserts its index entries at once instead of appending them to the pending list. Budget 1,000 ms.

## Migration 0034 on a populated database

The bench database after main's run (100,000 tasks, the dependency index built with `fastupdate = on`, schema at migration 0032), with 20,000 more task updates to leave entries pending. Backup first: `pg_dump -Fc` (1.0 s, 2.9 MB). `migrate()` applied 0033 and 0034 in 84 ms together; the index then reads `fastupdate=off`, and `@>` lookups return the same rows (217 tasks waiting for the hub).
