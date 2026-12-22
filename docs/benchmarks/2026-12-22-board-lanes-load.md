# Board view benchmark, 2026-12-22

`tools/bench/src/board.ts`: schema through `MetaService`, data bulk-loaded with SQL, every measured call through server code (`queryIds`, `queryRecords`, `applyBatch`) as an administrator, and the web client's placement code (`apps/web/src/lib/board.js`) run in Node.

Dataset: 100,000 tasks, 5,000 in the board's project, 60 people, columns by assignees (a multi-link). PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 20 runs after 3 warm-up runs.

| Step | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Id list of the board's 5,000 tasks | 3.5 | 4.4 | 5.6 |  |
| Read the 5,000 records, 200 per request | 604.4 | 651.8 | 662.4 |  |
| Read the 5,000 records, 1,000 per request | 138.3 | 167.2 | 172.5 |  |
| Open the board: id list, records (1,000 per request) and placement | 155.2 | 177.0 | 177.0 | pass (800) |
| Place 5,000 cards in columns (web client code) | 3.2 | 4.0 | 4.1 |  |
| Drop 1 card (one batch) | 4.2 | 6.7 | 7.5 | pass (150) |
| Drop 50 selected cards (one batch) | 11.0 | 27.3 | 32.1 | pass (300) |
| Place 5,000 cards in lanes by status and columns (web client code) | 12.1 | 13.0 | 13.4 |  |
| Column load: open tasks and bid per person (aggregate) | 9.5 | 10.6 | 12.1 | pass (150) |
| Drop 1 card in another lane and column (one batch) | 3.9 | 5.5 | 5.9 | pass (150) |

Browser check (Chromium, starter schema, 48 tasks, 6 people, columns by assignees, lanes by status): a drop into another lane and column wrote both fields in one batch ("Moved 1 card to In progress · Ann Lee", with Undo), and the people's load in the column heads changed within about a second through `aggregates_stale`. A 500 ms touch on a card on a Pixel 7 profile opened "Move to…" without selecting the card or following its link.

## Reading the results

- **Lanes** cost about 9 ms on top of placing the columns (13 ms p95 against 4 ms for the same 5,000 records): each card gets one cell per lane and column, and lanes and columns are placed too. This is redone on every change, well under a frame budget's worth at this size.
- **Column load** is one grouped aggregate over the board's filter with closed statuses left out: 11 ms p95 for 61 columns, far inside the 150 ms server budget. It is read again at most once a second while tasks change (`createStaleWatch`).
- **A drop across lanes** writes two fields of one record in one update: no slower than a drop within a lane.
- **DOM size with lanes**: only lanes within 400 px of the viewport draw their cards (`IntersectionObserver`), and each cell is windowed, so a board of many lanes keeps the same bounded card count as one without.
