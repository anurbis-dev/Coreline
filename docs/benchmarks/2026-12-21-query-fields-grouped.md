# Query fields: the grouped pass for sorts under a row condition, 2026-12-21

`2026-12-16-query-fields.md` left one case at the 150 ms limit: an artist (who may see only tasks assigned to them) sorting 12,500 shots by a query field. A lookup per shot read every task of every shot to test the artist's row condition. ADR-0070's first fallback was tried by hand there (100 → 9 ms) and is now in the compiler (`querySql` in `apps/server/src/data/query-fields.ts`, `QuerySqlOptions.joins`).

**What changed.** Under two conditions a sort key on a query field becomes one grouped pass over the children, joined to the parents by the link:
- the statement sorts the whole set (`queryRecords`, `queryIds`);
- the reader has a row condition on the child type.

The pass reads the children the reader may see, grouped by the parent they link to (`DISTINCT ON` for "latest", the element of a multi link for a list). The row condition's own index (here the GIN index on assignees) finds those children at once.

**What did not change:**
- Without a row condition, the lookup per row stays: it reads the link's index alone.
- Values on a page, filters and path sorts stay per row.
- The same reader sees the same values everywhere, so a test checks that the grouped order follows the per-row values shown, with keyset pages and `queryIds`.

**Setup.** Same dataset and method as before: 100,000 tasks on 12,500 shots in the measured project (200,000 tasks in all), 300 people. PostgreSQL 16, 4 vCPU, 30 runs after 5 warm-up runs. "Before" is the code of `main` (06895cc) with this benchmark file. The two ran back to back on the same freshly loaded data.

| Request | before p50 | before p95 | after p50 | after p95 | Budget |
|---|---|---|---|---|---|
| Artist (row condition): sort by task count | 149.0 | 160.0 | 24.4 | 25.4 | pass (150) |
| Artist (row condition): sort by latest anim task status | 169.0 | 172.6 | 11.4 | 15.7 | pass (150) |
| Artist (row condition): sort by bid sum | 119.5 | 163.2 | 20.1 | 21.7 | pass (150) |
| Producer (condition: tasks of project 1): sort by task count | 103.6 | 108.1 | 54.0 | 74.4 | pass (150) |
| Producer (condition: tasks of project 1): sort by bid sum | 82.9 | 130.0 | 99.1 | 106.0 | pass (150) |
| Artist (row condition): filter task count > 0 | 42.5 | 45.3 | 36.0 | 44.9 | pass (150) |
| Sort project shots by task count (no row condition) | 43.2 | 49.1 | 45.8 | 48.8 | pass (150) |
| Sort project shots by bid sum (no row condition) | 121.0 | 126.4 | 87.2 | 130.7 | pass (150) |
| Page of 100 shots with 3 query fields | 5.3 | 5.6 | 4.5 | 6.7 | |

## Reading the results

- **Sorts under a selective row condition went from 160–173 ms to 16–25 ms p95.** Every query field sort under such a condition now passes, sums included. The hand test of 2026-12-16 had left sums out, because without a condition every task row is read either way. Under a condition, only the reader's rows are read.
- **A row condition that keeps most rows** (the producer's "tasks of project 1", 100,000 of 200,000) does not get slower. Counts improve (108 → 74 ms); sums stay within this machine's run-to-run spread (p95 130 → 106 ms, p50 83 → 99 ms).
- **Readers without a row condition are unchanged** (rows without one: same code path).
- The 2026-12-16 report put the artist's sort by task count at 109–154 ms p95; on this machine today "before" measured 160 ms, so the case had moved over the budget, not just to its edge.
