# Gantt save benchmark, 2026-12-22

`tools/bench/src/schedule.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `scheduleTask` (ADR-0059, ADR-0071) as an administrator, as a Gantt drag saves it.

Dataset: 100,000 tasks in one project, in chains of four, one task with 200 tasks waiting for it. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 30 runs after 3 warm-up runs; the task table is vacuumed before each case.

| Save | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Move one task | 25.2 | 38.9 | 39.7 | pass (150) |
| Move one task with its 3 dependents | 37.8 | 42.4 | 43.6 | pass (150) |
| Split, then join, with 3 dependents (dates and pauses) | 37.2 | 43.2 | 45.0 | pass (150) |
| Move the hub task with its 200 dependents | 107.5 | 168.6 | 169.2 | pass (300) |
| Move 50 selected tasks together with their 150 dependents | 118.4 | 142.9 | 160.3 | pass (300) |
| Move the hub task with its 200 dependents, in working days | 121.9 | 182.3 | 223.7 | pass (300) |
| Move 50 selected tasks with their 150 dependents, in working days | 111.8 | 155.5 | 167.9 | pass (300) |
Working days (ADR-0071, PR 4): the last two rows move by one working day (`days: "working"`), each dependent from its own dates with its working days kept (`shiftWorkdays`). They cost the same as the calendar moves: the walk, the locks and the multi-row update are the same, and the date arithmetic is a few microseconds per task.

A second run on the same machine: hub with 200 dependents 222.7 ms p95 in calendar days and 173.5 ms in working days; 50 selected with 150 dependents 168.5 ms and 187.7 ms. All within the 300 ms budget.

Method change: the task table is now vacuumed before each case. Without it, each case measured the dead rows left by the cases before it (every save writes new row versions): in one run in the old order, the working-day cases (run last) took 382 ms and 614 ms p95; run first, they took 284 ms and 180 ms. This machine is slower than the one of `2026-12-22-gantt-save.md` (the hub move took 102 ms p95 there).
