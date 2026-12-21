# Query fields: grouping, panel sections and summaries, 2026-12-21

ADR-0070 left grouping out of its first version: group counts, filter-panel sections, column summaries, group by in the grid, and charts all refused query fields. This run measures them now that they work (ADR-0070 amendment of 2026-12-21). Each part of the aggregation engine (ADR-0048) reads the value with the reader's own expression, the one shown, filtered and sorted by. A reader with a selective row condition on the child type gets the grouped pass: one grouped read of their children, starting from the rows in scope (`2026-12-21-query-fields-grouped.md`).

There is no "before": these requests were refused with 400 until now.

**Dataset.** The same as the other query-field reports: 100,000 tasks on 12,500 shots in the measured project (200,000 tasks in all), 300 people.

**Query fields on the shot:**
- `n_tasks`: count of tasks;
- `bid_sum`: sum of their bids;
- `anim_status`: the latest anim task's status.

**Readers:**
- an administrator;
- an artist, who sees only tasks assigned to them, a selective condition;
- a producer, who sees "tasks of project 1", half of all tasks, so per-row lookups.

**Setup.** PostgreSQL 16, 4 vCPU, 30 runs after 5 warm-up runs. `tools/bench/src/query-fields.ts`.

The table gives p95 in ms for three runs; the last column is the third run's p50.

| Request | run 1 | run 2 | run 3 | p50 | Budget |
|---|---|---|---|---|---|
| Panel: shots by task count (one section) | 43.4 | 42.2 | 42.0 | 24.7 | pass (150) |
| Panel: shots by latest anim task status | 99.9 | 109.3 | 133.5 | 83.7 | pass (150) |
| Panel: code section alone (baseline, no query field) | | | 31.8 | 24.1 | pass (150) |
| Panel: code + task count + bid sum by 10 | 111.5 | 193.1 | 139.3 | 98.6 | see below |
| Panel: tasks by their shot's task count (100k tasks) | 64.5 | 69.1 | 66.8 | 57.6 | pass (150) |
| Summary row: sum of bid sum, average task count | 126.1 | 153.3 | 144.8 | 111.9 | pass (300) |
| Group by task count, bid sum per group | 130.4 | 128.9 | 115.1 | 104.1 | pass (300) |
| Artist: shots by task count (section) | 12.4 | 12.5 | 11.9 | 7.1 | pass (150) |
| Artist: summary row, sum of bid sum | 8.2 | 8.1 | 7.9 | 6.4 | pass (300) |
| Producer: shots by task count (section) | 84.1 | 73.0 | 79.6 | 65.0 | pass (150) |

## Reading the results

- **A count section** costs about what the code section does (42 ms). A count reads the link's index alone.
- **Through a link** (100,000 tasks by their shot's task count), the engine counts tasks per shot first (ADR-0048, counting per raw value). Each shot's value is then worked out once, not once per task: 65–69 ms.
- **The artist's counts and sums take 8–12 ms** with the grouped pass. Before the grouped pass was wired into the engine, the same artist section measured 151.5 ms p95 with a lookup per shot.
- **Sums and "latest"** read every task row of the counted shots: 85–110 ms for one such section, 105–150 ms for the summary row (budget 300).
- **A panel with a sum section beside two others** sits around the panel budget. It ran at p50 99 ms, and at p95 111, 139 and 193 ms in three runs. The query-field part of that panel is the sum section; the code section costs 24–32 ms on its own.
  - Panel sections over sums and "latest" are therefore the heavy kind, as non-indexed (JSONB) fields already are (ADR-0048).
  - The studio's default sections (`ui.filterSections`) should keep to counts.
- **Tried and dropped: the grouped pass for readers without a row condition.** An engine part reads every record either way, so one grouped read of all children might beat one lookup per record. Measured:
  - "latest" improved (100 → 64 ms p95);
  - counts got worse (42 → 48 ms);
  - sums and the summary row got worse (145 → 155 ms).

  Per-row lookups stay the rule without a row condition.
