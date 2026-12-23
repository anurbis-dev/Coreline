# Gantt group summaries benchmark, 2026-12-22

ADR-0075 amendment "group summary bars". Two costs: folding the summaries on the client, and saving a summary drag, which sends up to `MAX_MOVES` (500) moves to `POST /api/tasks/schedule`.

## Client: summaries

`tools/bench/web/gantt-summaries.mjs` (run from `apps/web`: `node --import ./test/setup.js ../../tools/bench/web/gantt-summaries.mjs`): 5,000 tasks (the grouping limit), grouped two levels deep (20 × 500 = 520 groups), every task's bar read once and every group's summary folded, as one redraw would if every band were drawn at once (the pane folds only the bands it draws).

| Case | p50 ms | p95 ms |
|---|---|---|
| 520 groups over 5,000 tasks | 3.4 | 5.8 |

Within a frame (the grid scrolling budget, 60 fps).

## Server: saving a summary drag

`tools/bench/src/schedule.ts` (as in `2026-12-22-gantt-milestones.md`) with three new cases: a group of 500 tasks (the first tasks of 500 chains of four) moved by working days, without and with the 1,500 tasks waiting for them. 100,000 tasks, 30 runs after 3 warm-up runs, the table vacuumed before each case. Main (acac6e2, the same bench file) on the same machine, runs interleaved: branch, main, branch, main.

"Back to back": 33 saves of 2,000 rows in a row. Every new row version adds entries to the pending list of the dependency list's GIN index (`fastupdate`), and every walk query scans that list until autovacuum (or the 4 MB limit) merges it. "Index merged": the table vacuumed before each save, outside the timing, as autovacuum does between drags minutes apart.

| Save | main p50 / p95 ms | branch p50 / p95 ms | Budget |
|---|---|---|---|
| Move one task | 30.5 / 40.4; 27.6 / 31.6 | 39.0 / 45.3; 26.8 / 31.5 | 150 |
| Move one task with its 3 dependents | 40.1 / 53.6; 31.5 / 42.1 | 42.0 / 49.8; 32.9 / 37.9 | 150 |
| Split, then join, with 3 dependents | 40.3 / 49.9; 32.6 / 42.0 | 37.3 / 47.5; 31.0 / 39.5 | 150 |
| Move the hub task with its 200 dependents | 116.3 / 139.2; 117.5 / 208.3 | 123.6 / 157.9; 102.9 / 146.1 | 300 |
| Move 50 selected tasks with their 150 dependents | 99.6 / 143.8; 102.0 / 148.7 | 112.8 / 146.4; 95.1 / 132.8 | 300 |
| Hub with 200 dependents, working days | 103.5 / 141.9; 113.3 / 145.6 | 112.4 / 169.9; 110.0 / 150.2 | 300 |
| 50 selected with 150 dependents, working days | 98.0 / 121.5; 121.5 / 159.2 | 106.3 / 126.4; 98.7 / 125.9 | 300 |
| Push from the hub, 200 dependents, working days | 60.4 / 97.1; 86.9 / 137.1 | 63.8 / 102.2; 62.2 / 104.8 | 300 |
| Group of 500 by its summary, working days | 64.3 / 73.6; 81.9 / 89.8 | 73.5 / 86.3; 59.7 / 67.8 | 1000 |
| Group of 500 with 1,500 dependents, index merged | 317.7 / 349.6; 348.9 / 382.5 | 313.3 / 356.4; 289.1 / 315.5 | 1000 |
| Group of 500 with 1,500 dependents, back to back | 4,925 / 14,748; 5,307 / 16,713 | 2,499 / 4,305; 2,142 / 4,313 | 2000 (fail) |

## What changed and what is left

- The walk of waiting tasks asked for 500 ids per query (`@> ANY`). PostgreSQL priced 500 GIN probes above a sequential scan and tested every task against every id. It now asks for 100 per query (`WALK_CHUNK`), which stays on the index (5 ms a query on a merged index, against 0.5–4 s). That halves the back-to-back case; the earlier cases are unchanged within this machine's noise.
- The back-to-back case still misses its budget, on main as on the branch: the GIN pending list grows with every row version a save writes (dates only, but the updates are not HOT), and each walk query scans it whole for each id. Ordinary use (a big group moved now and then) is the "index merged" row. The fix is `fastupdate = off` on the GIN indexes of dependency fields (writes pay the index insert at once, reads never scan a pending list); it changes index definitions on every server, so it gets its own ADR and migration. Until then, moving 500 tasks with 1,500 waiting tasks again and again within a minute can take a few seconds per save; the saving state stays on the bars until it answers.
- Fixed by ADR-0080 (`fastupdate = off` on list field indexes, migration 0034): back to back 431–491 ms p50, `2026-12-23-list-index-fastupdate.md`.
