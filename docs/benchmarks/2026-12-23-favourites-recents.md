# Favourites and recent records benchmark, 2026-12-23 (ADR-0090)

`tools/bench/src/marks.ts`: the starter schema with 20 projects, 2,000 shots, 500 assets and 100,000 tasks in one project (bulk-loaded with SQL), measured through the server's code (`apps/server/src/people/marks.ts`) as an artist whose role has a row condition on tasks, so every read pays it. The delivery case goes through HTTP (`PUT /api/me/favourites/...`) and the realtime hub to a second socket of the same person. PostgreSQL 16.16 in the same container, 4 cores. 30 runs after 3 warm-up runs.

Recents are at their cap (50 over tasks, shots, assets and projects) and every measured open drops the oldest; favourites are at 499 of their 500.

Three runs on this machine (p50 / p95 ranges):

| Call | p50 ms | p95 ms | Budget (docs/ARCHITECTURE.md) |
|---|---|---|---|
| Record an open (visibility read, upsert, prune to 50) | 22–25 | 31–37 | pass (150 server-side) |
| Read 50 recents over 4 types (JSON included) | 24–31 | 34–39 | pass (150) |
| Read 500 favourites (JSON included) | 28–37 | 36–48 | pass (150) |
| Star and unstar a task (journaled, at the cap) | 27–37 | 39–46 | pass (150) |
| Star reaches the person's other socket (HTTP PUT to message) | 50–64 | 60–78 | pass (300, change delivered to another client) |

Notes:

- A read is one indexed read of the person's rows plus one `queryRecords` per entity type in them (primary key probes through the reader's row conditions), run in parallel; it does not grow with the size of the project.
- Recording an open is not on the page's critical path: the client sends it 1.5 s after the open, in the background.
- No existing budget changes: the record page and grid make no extra request before they draw (the lists come from the stored copy, then the server).

## Migration 0039

Tested on a copy of the populated bench database (100,000 tasks, 973,159 events, rolled back to migration 0038) after a `pg_dump -Fc` backup (1.0 MB, 0.36 s): `npm run migrate` applied `0039_favourites_recents.sql` in 309 ms (the whole command). Additive (two new tables and an index); nothing existing is rewritten.
