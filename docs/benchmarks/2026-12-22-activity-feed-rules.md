# Activity feed rules benchmark, 2026-12-22

`tools/bench/src/activity.ts` (ADR-0079): the starter schema, 1,000 shots with 10 tasks and 2 versions each, then
1,000,000 journal events bulk-loaded with SQL (date shifts, a third of them cascades, bids, assignees, statuses,
descriptions). A tenth of the events are about one hot shot and its tasks (about 100,000 events under one record page).
Every measured call goes through `activity()` as an administrator. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. 30 runs after 3 warm-up runs.

| Read (40 events) | main p50 ms | main p95 ms | branch p50 ms | branch p95 ms | Budget |
|---|---|---|---|---|---|
| Hot shot feed (record page, related records), no rules | 156.0 | 183.6 | 8.5 | 10.7 | pass (150) |
| Ordinary shot feed, no rules | 8.9 | 14.6 | 7.8 | 8.9 | pass (150) |
| Project feed (overview), no rules | 4.1 | 7.5 | 4.0 | 4.6 | pass (150) |
| Hot shot feed, page 2, no rules | 137.0 | 181.2 | 7.4 | 9.7 | pass (150) |
| Hot shot feed, starter rule | (no rules on main) | | 13.1 | 18.1 | pass (150) |
| Ordinary shot feed, starter rule | | | 7.8 | 9.2 | pass (150) |
| Hot shot feed, starter rule, statuses only | | | 19.7 | 25.5 | pass (150) |
| Project feed, default rules | | | 6.4 | 7.8 | pass (150) |
| Hot shot feed, a rule that matches rarely (own description changes only) | | | 5.6 | 7.1 | pass (150) |

## Reading the results

- **Record feeds** read each related record's newest events backwards through the `(entity_type, entity_id, seq)`
  index, a batch per record (`LATERAL ... LIMIT`), then merge. On main the query joined every event of the related
  records and sorted them all, so a record page with a long history (100,000 events under the hot shot) cost
  150-180 ms; now it costs a batch per record, under 11 ms. With rules the condition is part of each record's scan,
  so a rule that matches rarely costs one pass, not ten.
- **Project feeds** stream `events (project_id, seq DESC)`; with rules each batch looks at a window of at most 2,000
  rows, so a rule that matches rarely answers with fewer events and a cursor instead of scanning the journal.
- No new index was needed. The `source` column is nullable without a default: adding it does not rewrite `events`.
