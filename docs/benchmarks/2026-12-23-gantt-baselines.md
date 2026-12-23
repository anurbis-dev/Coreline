# Gantt baselines benchmark, 2026-12-23 (ADR-0082)

`tools/bench/src/schedule.ts --only aseline`: the Gantt save bench's dataset (100,000 tasks in one project, schema through `MetaService`, data bulk-loaded with SQL), every measured call through the server's baseline code (`apps/server/src/tasks/baselines.ts`) as an administrator. PostgreSQL 16.16 in the same container, 4 cores. 30 runs after 3 warm-up runs; the task table is vacuumed before each case.

Three runs on this machine:

| Call | p50 ms | p95 ms | Budget (ADR-0082) |
|---|---|---|---|
| Take a baseline of the project (100,000 dated tasks: one `INSERT … SELECT` with the journal seq, one event) | 548–618 | 586–810 | pass (3,000) |
| Read 5,000 loaded tasks' baseline dates (the Gantt's rows; primary key probes joined to the task table through the reader's row conditions) | 17–24 | 20–36 | pass (300) |
| Show a baseline with the count of entries the reader may see (100,000) | 25–73 | 28–79 | pass (800) |
| Delete a baseline of 100,000 tasks (cascade to its entries, one event) | 30–37 | 32–57 | pass (3,000) |

Notes:

- The snapshot's time is the copy itself: 100,000 rows written to `baseline_tasks` with their primary key and the `task_id` index (the index, added for the trash purge after review, costs about 100 ms: 452–492 ms p50 without it); the advisory lock, the count of baselines, the event and the visible count are a few ms.
- The read is independent of the baseline's size: each id is one probe of `(baseline_id, task_id)`, then a probe of the task's primary key for the row conditions.
- The first "show" of a run is slower (73–74 ms p50) because the visible count is the first read of the new entries after the bulk insert; later runs read them from cache.

## Migration 0036

Tested on a copy of the populated bench database (100,000 tasks, at migration 0035) after a `pg_dump -Fc` backup (1.4 MB, 0.2 s): `npm run migrate` applied `0036_baselines.sql` in 122 ms (the whole command). Additive (two new tables); nothing existing is rewritten.
