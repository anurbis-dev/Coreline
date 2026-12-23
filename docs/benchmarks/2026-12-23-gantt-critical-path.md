# Gantt save benchmark, 2026-12-23

`tools/bench/src/schedule.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `scheduleTask` (ADR-0059, ADR-0071) as an administrator, as a Gantt drag saves it.

Dataset: 100,000 tasks in one project, in chains of four, one task with 200 tasks waiting for it. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 30 runs after 3 warm-up runs; the task table is vacuumed before each case.

| Save | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Critical path of the project (100,000 tasks) | 239.7 | 323.2 | 326.9 | pass (800) |
## Critical path (ADR-0075 amendment "critical path")

Run `node src/schedule.ts --only Critical` four times on this machine (4 cores, PostgreSQL in the same container): p50 183, 186, 201, 240 ms; p95 216, 228, 265, 323 ms. The budget used is the cold first render from the server (800 ms, docs/ARCHITECTURE.md): turning the highlight on is a read the person waits for.

Where the time goes (one call, 100,000 tasks, about 75,000 links):

- the read of every task's id, dates (as day numbers) and dependency ids, through the reader's row conditions: 80–140 ms;
- building the tasks and the shared `criticalPath` (dense arrays, one backward pass): 50–100 ms;
- settings and the rest: a few ms.

Before tuning, the same call took 600 ms p50 and 809 ms p95: dates sent as text and parsed with `dayNumber` (about 1 µs each), dependency lists sent as objects, and maps and sets made per task in the pass. Sending day numbers and `jsonb_path_query_array(list, '$[*].id')`, and indexing tasks by position, removed most of it.

Not cached: a project of 100,000 tasks is the largest the benches use, and both parts are linear in tasks and links, so smaller projects cost proportionally less (not measured separately here). A cache would need invalidation on every date, dependency, term, milestone and permission change; see the ADR.
