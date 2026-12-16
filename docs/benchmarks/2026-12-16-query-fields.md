# Query fields, 2026-12-16

The first measurement of query fields (ADR-0070), as the ADR asks before filters and sorts on them merge. `tools/bench/src/query-fields.ts` (`npm run query-fields -w @coreline/bench`):
- schema and query fields are created through `MetaService`;
- data is bulk-loaded with SQL;
- every measured call goes through `queryRecords`, the path of `/api/query`.

**Dataset.** 100,000 tasks on 12,500 shots in the measured project, 200,000 tasks in all. Shots have 0 to 15 tasks, 8 on average; 13 have none. 300 people. The task link to the shot is a fast filter, so it is indexed (ADR-0070 requires that).

**Query fields on the shot:**
- `n_tasks`: count of tasks;
- `bid_sum`: sum of task bids;
- `anim_status`: the latest anim task's status, with a step filter.

**Readers.** An administrator, and an "artist" who may see only tasks assigned to them (a row condition on tasks), so every value is computed under that condition.

**Setup.** Machine: the cloud sandbox, 4 vCPU, PostgreSQL 16.15 with default settings. 30 runs after 5 warm-up runs. Pages of 100 records.

| Request | p50 ms | p95 ms | max ms | Budget |
|---|---|---|---|---|
| Page of 100 shots, no query fields (baseline) | 0.9 | 1.6 | 2.7 | |
| Page of 100 shots with 3 query fields | 3.4 | 5.4 | 6.3 | +20 ms per field: pass |
| Sort project shots by task count, first page | 29.7 | 45.8 | 45.9 | pass (150) |
| Filter project shots: task count > 10 | 3.7 | 5.3 | 5.9 | pass (150) |
| Filter project shots: no tasks | 23.5 | 34.9 | 35.6 | pass (150) |
| Sort project shots by bid sum | 89.1 | 135.8 | 138.3 | pass (150) |
| Filter project shots: latest anim task status is ip | 77.7 | 117.3 | 119.6 | pass (150) |
| Artist (row condition): sort by task count | 108.6 | 154.3 | 156.2 | at the limit (150) |
| Artist (row condition): filter task count > 0 | 34.3 | 46.6 | 47.1 | pass (150) |

An earlier run of the same data gave 100.9 / 109.5 ms for the artist's sort. That row sits at the budget's edge, within this machine's run-to-run spread.

## Reading the results

- **Values on a page are cheap.** Three query fields add about 3 ms to a page of 100 shots. PostgreSQL works them out after the sort and the limit, for the rows returned only.
- **Filters stop early where they can.** "More than 10 tasks" fills a page from the first matches. "No tasks" checks every shot, but a count reads the link's index alone (index-only scan), so 12,500 shots take 35 ms.
- **Sorts read every child row.**
  - Sorting by a count reads the index: 46 ms.
  - Sorting by a sum, or by a latest value under a filter, reads each task row once (100,000 rows): 117–136 ms.
  - The artist's count does the same, because the row condition reads each task's assignees: 109–154 ms.

## The grouped pass (ADR-0070's first fallback), tried by hand

One grouped pass over the children, joined to the parents, instead of one lookup per parent:

| Case | Lookup per shot | Grouped pass |
|---|---|---|
| Artist's task count (row condition on assignees) | 100 ms | **9 ms**: the GIN index on assignees finds the artist's tasks directly |
| Bid sum | 103 ms | 105–113 ms: every task row is still read, and without a project limit, other projects' too |
| Latest anim status, filtered to "ip" | 78 ms | 48 ms |

The grouped pass helps when the child condition is selective and indexed, and not when every child row must be read anyway. It is therefore not switched on by default in this PR. It is the next step if sorts under row conditions show up as slow in use: a compiler choice for whole-set sorts when the reader has a row condition on the child type. The query field definition does not change.
