# Board view benchmark, 2026-12-22

`tools/bench/src/board.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through server code (`queryIds`, `queryRecords`, `applyBatch`) as an administrator, and the web client's placement code (`apps/web/src/lib/board.js`) run in Node.

Dataset: 100,000 tasks, 5,000 in the board's project, 60 people, columns by assignees (a multi-link). PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 20 runs after 3 warm-up runs.

| Step | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Id list of the board's 5,000 tasks | 2.9 | 4.6 | 6.9 |  |
| Read the 5,000 records, 200 per request | 430.1 | 507.3 | 542.2 |  |
| Read the 5,000 records, 1,000 per request | 110.4 | 145.5 | 153.4 |  |
| Open the board: id list, records (1,000 per request) and placement | 116.9 | 133.7 | 138.8 | pass (800) |
| Place 5,000 cards in columns (web client code) | 2.8 | 3.8 | 4.4 |  |
| Drop 1 card (one batch) | 3.5 | 5.2 | 8.4 | pass (150) |
| Drop 50 selected cards (one batch) | 8.6 | 19.2 | 33.5 | pass (300) |
| Place 5,000 cards in lanes by status and columns (web client code) | 7.3 | 9.9 | 12.5 |  |
| Hide empty lanes of 7 (web client code) | 0.5 | 0.6 | 1.4 |  |
| Column load: open tasks and bid per person (aggregate) | 5.7 | 6.9 | 8.9 | pass (150) |
| This week's capacity of 60 people columns (workload, 100,000 tasks) | 66.1 | 79.6 | 98.3 | pass (150) |
| Drop 1 card in another lane and column (one batch) | 2.5 | 3.2 | 7.5 | pass (150) |
Dataset additions for this run: every task has start and due dates over half a year around the measured week (one in ten without dates), and 600 bookings (ten per person, one to five days).

Browser check (Chromium, starter schema, 6 people): heads read "This week: 3.5 / 5 d" (neutral), "5.5 / 5 d" (warning, 110 %), "7 / 5 d" (danger, 140 %), and a person with two days of leave "3.5 / 3 d" (warning). With lanes by status, 5 of 9 lanes hold cards and only they are drawn; "Show empty lanes" draws all 9.

## Reading the results

- **This week's capacity** is one `readWorkload` of one week for the 60 people with a column: 80 ms p95 over 100,000 tasks of all projects, inside the 150 ms read budget. Its cost grows with the tasks of those people that overlap the week (one SQL statement, array overlap on the assignee ids), not with the board's size. It is read again at most once a second while tasks or bookings change.
- **Hiding empty lanes** is a filter over the lanes after placement: under a millisecond.
