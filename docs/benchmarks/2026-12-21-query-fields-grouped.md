# Query fields: the grouped pass for sorts under a selective row condition, 2026-12-21

`2026-12-16-query-fields.md` left one case at the 150 ms limit: an artist (who may see only tasks assigned to them) sorting 12,500 shots by a query field. A lookup per shot read every task of every shot to test the artist's row condition. ADR-0070's first fallback was tried by hand there (100 → 9 ms) and is now in the compiler (`querySql` in `apps/server/src/data/query-fields.ts`, `QuerySqlOptions`).

## What changed

**When the grouped pass is used.** A sort key on a query field becomes one grouped pass joined to the parents when all three hold:
- the statement sorts the whole set (`queryRecords`, `queryIds`);
- the reader has a row condition on the child type;
- that condition is **selective**: it keeps at most a tenth of the child type's live rows (`selectiveTypes`, `selectivity.share`).

  The rows are counted, not estimated. A condition on a JSONB field has no statistics, and the planner's default guess (about 0.5%) would call nearly any such condition selective. The count stops one row past a tenth of the table (the table's size is the planner's estimate), so a condition that keeps most rows is settled after reading that many. The answer is kept for 5 minutes per type and condition.

**How it reads.** The pass starts from the rows the statement reads (its table and WHERE, without the keyset cursor) and joins their children under the reader's condition. For "latest" it uses `DISTINCT ON`; a multi link counts by list element. The condition's own index (here the GIN index on assignees) finds the reader's children at once. A lookup per row would instead read every child of every row to test the condition.

**Everything else reads as before, a lookup per row.**
- **No row condition.** The link's index alone answers.
- **A condition that keeps most rows** (a producer's whole project). Most children are read either way, and the first version of this change, which grouped those too, measured 98 → 130–165 ms p95 on the producer's sum.
- **Values on a page, filters and path sorts.**

A test checks that both paths give the order of the per-row values shown, with keyset pages and `queryIds`, and that the estimate decides.

## Numbers

**Setup.** Same dataset and method as before: 100,000 tasks on 12,500 shots in the measured project (200,000 tasks in all), 300 people. PostgreSQL 16, 4 vCPU, 30 runs after 5 warm-up runs.

**Runs.** "Before" is `main` (3d502be) with this benchmark file. Before and after ran back to back, twice, on the same freshly loaded data.

**Readers.**
- The artist sees tasks assigned to them: about 1 task in 300, so the condition is selective.
- The producer sees "tasks of project 1": 100,000 of 200,000, so it is not.

| Request (p95, ms) | before, run 1 | before, run 2 | after, run 1 | after, run 2 | Budget |
|---|---|---|---|---|---|
| Artist: sort by task count | 173.5 | 158.1 | 28.2 | 28.4 | pass (150) |
| Artist: sort by latest anim task status | 160.8 | 172.0 | 17.2 | 19.0 | pass (150) |
| Artist: sort by bid sum | 165.5 | 165.2 | 23.6 | 22.7 | pass (150) |
| Artist: 20 shots sorted by task count | 4.9 | 3.9 | 7.0 | 6.0 | pass (150) |
| Artist: filter task count > 0 (per row, unchanged) | 44.7 | 47.2 | 44.2 | 44.2 | pass (150) |
| Producer: sort by task count (per row) | 109.4 | 106.9 | 102.6 | 104.8 | pass (150) |
| Producer: sort by bid sum (per row) | 132.1 | 141.0 | 142.4 | 138.4 | pass (150) |
| Producer: 20 shots sorted by task count (per row) | 3.0 | 2.7 | 3.0 | 3.9 | pass (150) |
| Sort project shots by task count (no row condition) | 72.4 | | 69.7 | | pass (150) |
| Sort project shots by bid sum (no row condition) | 133.9 | | 130.9 | | pass (150) |

## Reading the results

- **The artist's sorts went from 158–174 ms, over the budget, to 17–28 ms p95.** Every operation gains, sums included, because only the artist's own tasks are read.
- **The producer's sorts take the same per-row path as `main`.** Their numbers match `main` within this machine's run-to-run spread: counts 107–109 vs 103–105 ms, sums 132–141 vs 138–142 ms.
- **A narrow view under a selective condition** (20 shots) costs 1–3 ms more than the lookup per row (4–5 → 6–7 ms). The pass still starts from those 20 shots, so this stays far under the budget.
- **The check** runs once per type, condition and 5 minutes: an estimate of the table's size and a count capped at a tenth of it, a few milliseconds on the first sort and nothing after. A third run of "after" with the count in place of an estimate of the condition gave the same picture: artist 28.3 / 16.9 / 21.9 ms, producer 105.5 / 136.6 ms p95.
- **A filter on `id`** (for example `id <= 20`) is compiled with a numeric cast that PostgreSQL estimates at a third of the table. Under a selective condition, such a narrow view takes the hashed path (about 30 ms). Filters people use (codes, links, statuses) are estimated well.
