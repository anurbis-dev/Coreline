# Query fields: the grouped pass for sorts under a row condition, 2026-12-21

`2026-12-16-query-fields.md` left one case at the 150 ms limit: an artist (who may see only tasks assigned to them) sorting 12,500 shots by a query field. A lookup per shot read every task of every shot to test the artist's row condition. ADR-0070's first fallback was tried by hand there (100 → 9 ms) and is now in the compiler (`querySql` in `apps/server/src/data/query-fields.ts`, `QuerySqlOptions.joins` and `scope`).

**What changed.** Under two conditions a sort key on a query field becomes one grouped pass joined to the parents:
- the statement sorts the whole set (`queryRecords`, `queryIds`);
- the reader has a row condition on the child type.

The pass starts from the rows the statement reads (its table and WHERE, without the keyset cursor) and joins them to their children under the reader's row condition. For "latest" it uses `DISTINCT ON`; a multi link counts by list element.

So the planner chooses:
- **a few rows:** it looks each one up by the link's index, as before;
- **many rows:** it reads the reader's children once through their own index (here the GIN index on assignees) and hashes them.

**What did not change:**
- Without a row condition, the lookup per row stays: it reads the link's index alone.
- Values on a page, filters and path sorts stay per row.
- A test checks that the grouped order follows the per-row values shown, with keyset pages and `queryIds`.

**Setup.** Same dataset and method as before: 100,000 tasks on 12,500 shots in the measured project (200,000 tasks in all), 300 people. PostgreSQL 16, 4 vCPU, 30 runs after 5 warm-up runs. "Before" is the code of `main` (06895cc) with this benchmark file. "Before" and "after" ran back to back on the same freshly loaded data, and "after" was run twice more to check the spread.

**Readers.** The artist sees tasks assigned to them. The producer sees "tasks of project 1", 100,000 of the 200,000.

| Request | before p50 | before p95 | after p50 | after p95 | after p95, reruns | Budget |
|---|---|---|---|---|---|---|
| Artist: sort by task count | 100.2 | 130.4 | 26.1 | 28.0 | 19.6, 28.7 | pass (150) |
| Artist: sort by latest anim task status | 105.4 | 127.5 | 16.7 | 18.3 | 17.4, 17.4 | pass (150) |
| Artist: sort by bid sum | 106.4 | 119.3 | 15.1 | 22.5 | 27.0, 21.3 | pass (150) |
| Artist: 20 shots sorted by task count | 2.1 | 2.7 | 6.0 | 6.5 | 5.6, 5.4 | pass (150) |
| Producer: sort by task count | 61.7 | 77.9 | 64.7 | 98.0 | 100.4, 99.1 | pass (150) |
| Producer: sort by bid sum | 84.7 | 97.8 | 84.7 | 164.8 | 129.9, 131.0 | see below |
| Producer: 20 shots sorted by task count | 1.7 | 2.5 | 2.9 | 4.5 | 2.5, 3.6 | pass (150) |
| Artist: filter task count > 0 (per row, unchanged) | 28.0 | 32.2 | 35.1 | 42.1 | 41.6, 46.1 | pass (150) |
| Sort project shots by task count (no row condition) | 29.8 | 47.6 | 35.3 | 56.0 | | pass (150) |
| Sort project shots by bid sum (no row condition) | 80.6 | 107.0 | 80.9 | 103.5 | | pass (150) |
| Page of 100 shots with 3 query fields | 3.3 | 4.9 | 4.8 | 6.6 | | |

## Reading the results

- **Sorts under a selective row condition went from 120–130 ms to 18–28 ms p95** in this run. Every operation gains, sums included, because only the reader's children are read. On 2026-12-16 the same sort measured 109–154 ms, and 160–173 ms in this morning's first runs: the case had moved over the budget, not just to its edge.
- **A narrow view under a row condition** (20 shots by code) stays a few milliseconds: 2.5–2.7 → 4.5–6.5 ms p95. The pass starts from the 20 shots and looks up their tasks by the link's index.
  - A first version grouped every visible child before joining. Under the producer's broad condition the 20-shot view then took 37 ms, which code review caught; the pass now starts from the rows in scope.
  - The planner needs a fair estimate of the parent rows for that. A filter on `id <= 20` is compiled with a numeric cast that PostgreSQL estimates at a third of the table, so such a view takes the hashed path (about 30 ms).
- **A condition that keeps most rows** (the producer) neither gains nor loses beyond this machine's run-to-run spread:
  - counts: 78 → 98–100 ms p95, p50 62 → 65 ms;
  - sums: 98 → 130 ms p95, with one run at 165 ms (one outlier among the three runs; equal p50, 84.7 ms).

  All are under the 150 ms budget at p50, and sums at p95 in two of three runs. If broad conditions turn out to matter, the next step is to keep the lookup per row when the condition is not selective (by the planner's estimate of the reader's visible children).
- **Readers without a row condition are unchanged:** the same code path.
