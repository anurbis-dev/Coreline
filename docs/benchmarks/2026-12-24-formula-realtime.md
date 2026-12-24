# Formula values in realtime deltas, 2026-12-24

`tools/bench/src/realtime.ts` (the M3 load test) with and without `--formulas` (ADR-0093, step 3b). With `--formulas` tasks have the five row-local formula fields of the formula fields benchmark (`bid - coalesce(spent, 0)`, `spent > bid`, `round(spent / bid * 100, 1)`, `name & " (" & status & ")"`, `if(bid >= 5, "big", "small")`); every delta carries their values (the run fails if one lacks them), and every view's filter also names one (`remaining > -1000`, passing every row, so the same clients get the same changes), judged in memory.

500 WebSocket clients (50 artists, 10 connections each), each subscribed to "my open tasks" through a role with a `me` row condition, 20,000 tasks; each change writes status, name and `spent`. Server, database and clients on one machine (cloud container, PostgreSQL 16). Three runs of each, 50 changes per run.

| Run | Change until every affected subscriber has it, p50 / p95 ms | Until one subscriber has it, p50 / p95 ms |
|---|---|---|
| Without formulas, run 1 | 13.4 / 18.6 | not recorded |
| Without formulas, run 2 | 15.7 / 22.5 | 14.0 / 20.9 |
| Without formulas, run 3 | 17.2 / 21.5 | 14.5 / 19.7 |
| Five row-local formulas, run 1 | 16.4 / 22.1 | 14.1 / 20.2 |
| Five row-local formulas, run 2 | 17.7 / 22.3 | 15.3 / 20.8 |
| Five row-local formulas, run 3 (per-reader null list cached) | 13.8 / 19.2 | 12.1 / 17.8 |

Budget: a change delivered to another client under 300 ms (pass). The difference between the two modes is within the run-to-run noise.

Stamping alone, on 10,000 records (the most a catch-up sends, `MAX_CATCH_UP_EVENTS`): 35–57 ms p50 to evaluate the five formulas (3.5–5.7 µs a record, once per batch, shared by every subscriber), and 6 ms p50 to cut them for one reader (fields the reader may see, nulls for formulas over hidden operands; the list of those is computed once per reader and type). Budget: catch-up of up to 10,000 events under 2 s (pass; the stamping is under 3% of it).

Notes:

- A delta needs no query for formula values: the hub stamps the records it already loads (`loadRecords`), so a delta costs one evaluation per row-local formula per changed record per batch.
- Until this step, a delta to a view with formula fields was followed by a `columns_stale` notice naming the row and a `/api/columns`-style re-read by every client showing it. Row-local formulas no longer cause either; only formulas through links, over query fields or with `today()` do.
