# Workload grid: sums only, a cell's tasks on open, 2026-12-22

`tools/bench/src/workload.ts` (`npm run workload -w @coreline/bench`): schema through `MetaService`, data bulk-loaded with SQL, every measured call through the server's `readWorkload` / `readWorkloadCell` (ADR-0064) as an administrator. Each call now includes `JSON.stringify` of the answer, as the route sends it. The ADR-0064 amendment of the same day explains the changes.

Dataset: 100,000 tasks in project 1 (200,000 in all) over 2026, 500 people in 7 departments, 3,000 bookings. PostgreSQL 16.16 defaults (2 parallel workers per query), cloud sandbox with 4 vCPU, 10–20 % run-to-run spread. 30 runs after 3 warm-up runs. "Before" is the code of `main` (cells list their tasks, up to 50) on the same data and the same machine.

## Server (p95, ms; budget 150)

| Request | Before | After | Answer before → after |
|---|---|---|---|
| Studio, all 500 people, 26 weeks | 430.5 **fail** | 122.0 pass | 3,794 → 1,166 KB |
| Studio, all 500 people, 12 weeks | 231.4 **fail** | 82.4 pass | 1,783 → 569 KB |
| Studio, all 500 people, 4 weeks | 133.9 | 60.5 | 631 → 228 KB |
| Project 1 (100k tasks), all people, 26 weeks | 238.9 **fail** | 71.3 | 2,453 → 1,155 KB |
| Project 1 (100k tasks), all people, 12 weeks | 153.8 **fail** | 46.1 | 1,158 → 564 KB |
| Project 1, one department, 12 weeks | 115.5 | 71.8 | 164 → 80 KB |
| Board week: 60 people, 1 week (ADR-0073) | 65.8 | 56.7 | 24 → 12 KB |
| Cell: one person's week, studio (new) | – | 38.8 | 1 KB |
| Cell: one person's week, project 1 (new) | – | 27.4 | 1 KB |

p50 after: 100.0, 71.0, 52.1, 60.9, 39.3, 65.2, 38.7, 31.3, 23.2 ms in the same order. Earlier runs of the same code: studio 26 weeks 128–130 ms p95, one department 91–92 ms (the department filter is a link condition read beside the tasks; it varies most between runs). Before, the old opening of a cell also ran two `/api/query` reads (names, bookings); the cell read replaces both.

## Where the time went (studio, 26 weeks, before)

Measured inside `readWorkload` on the same data, single runs after warm-up:

| Part | Before | After |
|---|---|---|
| Tasks: statement and rows to JavaScript (79,256 tasks) | 180–250 ms (rows parsed by `pg`, a JSONB list each) | 65–80 ms (one text, built by parallel workers) |
| Parsing the tasks | inside the above | 25–30 ms → fused with the sums |
| Sums (per-cell task maps before) | 120–140 ms | about 20 ms (flat arrays) |
| Bookings | 20–30 ms, after the tasks | hidden: read beside the tasks |
| JSON of the answer | 25–30 ms (3.8 MB) | 5–7 ms (1.2 MB) |

Tried and dropped, measured in `psql` on the same data:

- **The whole aggregation in SQL** (week shares per person and week): 250–450 ms. A row per task, person and week through `generate_series` or a weeks join costs about 2 µs a row in PostgreSQL, more than the JavaScript sums.
- **Distinct assignee lists joined back by value**: 300 ms.
- **`json_agg` / a JSON array for `JSON.parse`**: as fast to parse as the scanner, slower to build in PostgreSQL.
- **Tasks without dates in a second statement** (summed in SQL by assignee list): a third pool connection per read for no gain once the text is capped at the task limit; dropped.
- **Closed-form working days** instead of the shared calendar: within the noise; the shared calendar stays (holidays will be added there).

## In the browser

Headless Chromium (Playwright), the page's component with the 26-week studio answer above, 1600×1000 viewport: from the answer's text to the grid laid out and painted.

| Case | Before | After |
|---|---|---|
| Parse the answer | 16–31 ms | 2–5 ms |
| Draw and lay out the grid | 820–980 ms (13,000 cells, 41,000 elements) | 35–65 ms (about 48 rows, 2,700 elements) |
| Scrolling 60 px a step, redraw and layout | – | p50 0 ms, p95 9–10 ms, max 13 ms |
| A jump far down (all rows new) | – | 50–110 ms |

## Reading the results

- **Every case is inside the 150 ms read budget**; the whole studio over 26 weeks has the least margin (122–130 ms p95, 100 ms p50). It runs with PostgreSQL's default of two parallel workers; under heavy concurrent load a statement may get none, and the tasks statement then takes about 120 ms instead of 60 (measured with `max_parallel_workers_per_gather = 0`).
- **The answer is a third of its size**: cells carry sums and a task count, not task lists.
- **The page drew every cell**, which alone took most of a second for a whole studio, beyond the 800 ms cold-start budget even with an instant server. Rows are now drawn near the view only.
- **Each read uses two pool connections** (tasks and bookings at once). The tasks text is capped: the statement reads at most the task limit plus one row, and a cut grid reads the first tasks by id again.
- **A cell's tasks** take 25–40 ms when opened; the popover shows "Loading tasks…" meanwhile.
