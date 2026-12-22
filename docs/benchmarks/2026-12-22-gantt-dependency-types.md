# Gantt save benchmark, 2026-12-22

`tools/bench/src/schedule.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `scheduleTask` (ADR-0059, ADR-0071) as an administrator, as a Gantt drag saves it.

Dataset: 100,000 tasks in one project, in chains of four, one task with 200 tasks waiting for it. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 30 runs after 3 warm-up runs; the task table is vacuumed before each case.

| Save | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Move one task | 23.5 | 28.7 | 29.3 | pass (150) |
| Move one task with its 3 dependents | 27.4 | 29.8 | 30.2 | pass (150) |
| Split, then join, with 3 dependents (dates and pauses) | 26.6 | 31.7 | 37.1 | pass (150) |
| Move the hub task with its 200 dependents | 90.2 | 127.4 | 131.8 | pass (300) |
| Move 50 selected tasks together with their 150 dependents | 82.8 | 112.1 | 117.4 | pass (300) |
| Move the hub task with its 200 dependents, in working days | 97.5 | 134.0 | 141.0 | pass (300) |
| Move 50 selected tasks with their 150 dependents, in working days | 80.6 | 114.7 | 115.1 | pass (300) |
| Push from the hub task, 200 dependents of every kind and lag, in working days | 55.3 | 93.3 | 94.5 | pass (300) |
Before this change (origin/main at 0039494, the same machine and dataset without terms, two runs): the hub with 200 dependents 130.7 and 136.8 ms p95; 50 selected with 150 dependents 118.2 and 110.6 ms p95. After it, with every hub dependent carrying a kind and a lag: 128.1 and 127.4 ms p95; 112.8 and 112.1 ms p95. Reading the terms costs nothing measurable. The push walks the same tasks and writes only those that must move (here all 200 every time, as each save moves the hub a week later).
