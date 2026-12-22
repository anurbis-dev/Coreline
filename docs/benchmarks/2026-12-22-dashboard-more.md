# Dashboard benchmark, 2026-12-22

`tools/bench/src/dashboard.ts` (ADR-0074): the data of `facets.ts`; a 12-widget dashboard (KPI, KPI over this week and the last, bars, stacked bars, a pie of sums, a line, a line with series, a pivot of averages, burn-up, burn-down, people top 10, sequence by status) read in one `POST /api/read-many` through the HTTP routes, as a producer whose row condition keeps project 1's tasks. The server runs 4 reads at a time. The PR 4 page swaps the open-tasks KPI, the pie and the burn-down for a saved view's grid (25 rows of open tasks by due date with a linked shot code) and the workload heatmap (8 weeks, the project's people; no bookings in this data), plus a note that reads nothing.

Dataset: 100,000 tasks in the measured project (200,000 in all), 300 people, 25,000 shots, 200 sequences. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 20 runs after 3 warm-up runs, warm database cache, times include the Node.js server code and the routes. First load in a fresh server process: 225 ms (once).

| Request | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Dashboard: 12 widgets, one read-many (first load) | 164.9 | 213.0 | 213.4 | pass (1000) |
| PR 4 page: 9 charts + saved view grid + workload heatmap + note (first load) | 156.4 | 181.3 | 182.4 | pass (1000) |
| Refresh after a task change (12 widgets read tasks; write not timed) | 189.0 | 215.6 | 246.1 | none |
| Refresh alone: the read-many after the change | 184.8 | 209.0 | 240.1 | pass (500) |
| PR 4 page: refresh after a task change (write not timed) | 176.0 | 212.1 | 230.1 | none |
| PR 4 page: refresh alone, the read-many after the change | 167.7 | 208.0 | 225.3 | pass (500) |

Each widget alone (one read-many of one read):

| Widget | p50 ms | p95 ms |
|---|---|---|
| kpi_open | 6.2 | 7.1 |
| kpi_bid_week | 7.5 | 8.4 |
| bar_status | 17.3 | 21.5 |
| bar_step_status | 49.0 | 61.0 |
| pie_step | 47.0 | 54.0 |
| line_due | 29.6 | 38.3 |
| line_due_step | 80.2 | 87.7 |
| pivot_step_status | 60.2 | 67.6 |
| burnup | 59.0 | 82.3 |
| burndown | 34.1 | 66.0 |
| bar_people | 79.0 | 90.0 |
| bar_seq_status | 86.5 | 94.1 |
| grid_view | 8.3 | 11.0 |
| workload | 42.7 | 49.9 |
