# Ten heavy filter-panel sections, 2026-12-16

`2026-12-15-counts.md` left one panel case over budget: 10 sections with nothing ticked on a 100k-task project, 194 ms p95 against 150 ms. That report named two ways out: fewer default sections on very large types, or pre-aggregated counts. This run takes a third, inside the aggregation engine (`apps/server/src/data/aggregate.ts`, ADR-0048 amendment of 2026-12-16), and keeps the panel's sections as they are.

Machine: the cloud sandbox, 4 vCPU, PostgreSQL 16 with default settings. This container was faster than the one of 2026-12-15: the same code of `main` gave 144 ms p95 for the 10 sections here, 194 ms there. So "before" (the code of `main`) and "after" ran on the same freshly loaded dataset in this container, and only their ratio carries over.

## Where the 10 sections spent their time

Each section is one SQL part, and the parts run 4 at a time. `EXPLAIN ANALYZE` of each part, one at a time (sum: 393 ms of work for 4 cores):

| Section | ms | Where |
|---|---|---|
| Assignees (multi link, top 50) | 77 | grouping 100k rows by their jsonb list: hashing and comparing jsonb |
| Link (12,500 shots, top 50) | 56 | reading the link column from the table, 12,500 groups ranked |
| Link > Shot > Sequence | 48 | the link hop for each of 100k rows |
| Tags | 51 | grouping by the jsonb list, though there are 5 distinct lists |
| Link > Shot > Sequence > Code | 42 | two link hops for each of 100k rows |
| Bid, buckets of 1 | 40 | `floor(bid / 1) * 1` in numeric arithmetic, once per row |
| Due, by week | 31 | `date_trunc` once per row |
| Started, by month | 22 | index-only scan, `date_trunc` once per row |
| Status, step, totals | 13 each | index-only scans |

Most of the cost is work repeated for every record: a bucket or a link hop worked out 100,000 times over a few hundred distinct values.

## The change: count per raw value first

The 2026-12-15 change already did this for lists in count-only queries, the panel's kind: count the records per distinct list, then unnest only those lists. This run applies the same idea wherever it pays:

1. **Buckets over few values.** A date bucket counts the records per date first (a project has a few hundred), then buckets each date once. A number bucket does the same when PostgreSQL's planner statistics say the column has few values: at most a thousand, or one per ten rows. On nearly distinct numbers, a duration to the frame for example, the extra pass would cost about twice as much (measured: 57 → 103 ms on 100k distinct values), so those keep the per-row bucket. Date-times are nearly distinct by nature and keep it too. The statistics are read once per column and kept for 5 minutes.
2. **Link hops after the count.** The records are counted per link value (100k tasks on 12,500 shots), and each linked record is looked up once. This applies when the hops start from stored columns; a link kept in JSONB data keeps the hop per row.
3. **Lists grouped as text.** Hashing and comparing jsonb values costs more than printing them as text and grouping the text: tags 67 → 48 ms for the grouping alone.

Per part afterwards (same method): assignees 61, link 54, sequence 39, tags 40, sequence code 37, bid 14, due 7, started 22, status/step/totals 13 each. That is 309 ms of work instead of 393.

What did not work: one scan with several sections as grouping sets. On the table (not an index), PostgreSQL sorts the rows for each set, and 3 sections in one scan took 144 ms against 93 ms as 3 parts.

## Before and after

30 runs after 5 warm-up runs, warm cache, times include the Node.js server code.

| Request | before p50 | before p95 | after p50 | after p95 | Budget |
|---|---|---|---|---|---|
| Default panel: 6 sections, none ticked | 80.0 | 100.3 | 64.3 | 69.2 | pass (150) |
| Default panel: 6 sections, status and tags ticked | 71.9 | 86.5 | 61.9 | 65.9 | pass (150) |
| 10 sections, none ticked | 120.9 | 144.2 | 89.5 | 105.3 | pass (150) |
| 10 sections, 3 ticked (status, step, tags) | 42.6 | 51.5 | 40.2 | 54.9 | pass (150) |
| 1 section: status | 13.1 | 13.4 | 13.0 | 13.8 | pass (150) |
| 1 section: assignees (multi link, top 50) | 37.8 | 40.4 | 30.5 | 34.3 | pass (150) |
| 1 section: Link > Shot > Sequence > Code | 61.7 | 65.3 | 34.1 | 37.2 | pass (150) |
| Summaries, grouped by step | 71.9 | 95.6 | 70.1 | 75.0 | pass (300) |
| Summaries, grouped by step and status | 107.7 | 118.7 | 102.8 | 105.0 | pass (300) |
| Summaries, no grouping | 45.5 | 49.6 | 43.4 | 44.4 | pass (300) |
| JSONB fields: status section + bid sum by status (no budget) | 58.4 | 96.3 | 55.7 | 58.3 |   |
| Cache: default panel, cold (nothing cached yet) | 84.0 | 101.5 | 64.8 | 71.8 | pass (150) |
| Cache: default panel opened again (nothing changed) | 0.1 | 0.2 | 0.1 | 0.1 | pass (150) |
| Cache: default panel loaded, then status ticked (two requests) | 125.4 | 158.9 | 102.7 | 115.2 |   |
| Cache: the status tick alone | 41.4 | 52.3 | 38.6 | 45.4 | pass (150) |
| Cache: a person changed, then the default panel (two steps) | 2.1 | 3.9 | 2.1 | 4.0 |   |
| Cache: panel after an unrelated change | 0.3 | 0.5 | 0.3 | 1.1 | pass (150) |

### Reading the results

- **10 sections, nothing ticked: 144.2 → 105.3 ms p95 (−27%).** At the same ratio, the 194 ms of the slower container would be about 142 ms: under the budget there too, with less room.
- **The default panel: 100.3 → 69.2 ms p95.** The link path to the sequence code: 65.3 → 37.2 ms.
- **Unchanged in kind:** summaries and anything with an aggregate besides the count (they keep the per-row path); status and step (already index-only). The ticked 10-section row (51.5 → 54.9 p95, p50 42.6 → 40.2) and the 1.1 ms cache row are within this machine's run-to-run spread.

## Why not pre-aggregated counts

Stored counts per project and value would have to be updated by every write in the same transaction (rule 2), and they hold only for the unfiltered panel of one project. A panel under a filter, or for a reader with a row condition (ADR-0009), would still count live, and a reader with a row condition must never see counts that include records hidden from them. The counts cache (ADR-0048) already answers a panel opened again in 0.1 ms. Fewer default sections stays possible as data (`ui.filterSections`), but no longer needed for the budget.

## What is left

The largest remaining parts read a link column from the table: the link by count (54 ms) and the hops under it. An index on `(project_id, link)` for project-scoped types would let them read the index alone, as status and step do. That changes the index of every entity field on existing databases, so it is a migration of its own, not part of this change.
