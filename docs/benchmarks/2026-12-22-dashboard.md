# Dashboard benchmark, 2026-12-22

`tools/bench/src/dashboard.ts` (ADR-0074): the data of `facets.ts`; a 12-widget dashboard (KPI, KPI over this week and the last, bars, stacked bars, a pie of sums, a line, a line with series, a pivot of averages, burn-up, burn-down, people top 10, sequence by status) read in one `POST /api/read-many` through the HTTP routes, as a producer whose row condition keeps project 1's tasks. The server runs 4 reads at a time.

Dataset: 100,000 tasks in the measured project (200,000 in all), 300 people, 25,000 shots, 200 sequences. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 20 runs after 3 warm-up runs, warm database cache, times include the Node.js server code and the routes. First load in a fresh server process: 258 ms (once).

| Request | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Dashboard: 12 widgets, one read-many (first load) | 236.1 | 258.2 | 265.5 | pass (1000) |
| Refresh after a task change (12 widgets read tasks; write not timed) | 237.6 | 276.0 | 281.7 | none |
| Refresh alone: the read-many after the change | 233.2 | 270.9 | 271.8 | pass (500) |

Each widget alone (one read-many of one read):

| Widget | p50 ms | p95 ms |
|---|---|---|
| kpi_open | 6.7 | 8.6 |
| kpi_bid_week | 7.8 | 9.0 |
| bar_status | 24.1 | 26.5 |
| bar_step_status | 52.0 | 59.7 |
| pie_step | 40.0 | 67.0 |
| line_due | 32.9 | 45.1 |
| line_due_step | 86.2 | 101.5 |
| pivot_step_status | 76.6 | 92.1 |
| burnup | 89.0 | 92.4 |
| burndown | 50.3 | 59.9 |
| bar_people | 89.4 | 136.1 |
| bar_seq_status | 97.0 | 131.8 |
