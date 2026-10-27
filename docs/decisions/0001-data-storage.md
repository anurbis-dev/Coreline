# ADR-0001: Entity data storage

- Status: accepted (amended after the Stage 0 benchmark)
- Date: 2026-10-27

## Context

The schema is edited from the admin panel at runtime: new entity types and fields without deploys. Filtering, sorting, and grouping on arbitrary fields must stay fast, and the journal must stay consistent with the data.

## Options considered

1. **One table per entity type, system columns plus a JSONB column for the rest, expression indexes on fields flagged `filterable`.** Flexible, no DDL per field, indexes keep filters fast.
2. **A real column per field through DDL.** Fastest queries, but every schema change is a heavy migration with locking risks.
3. **EAV (one row per field value).** Maximum flexibility, but slow joins and large tables.

## Measurement

Full results: [docs/benchmarks/2026-10-27-adr-0001.md](../benchmarks/2026-10-27-adr-0001.md). 10M records, stress project with 1.34M tasks.

- Filters, sorting, link lookups, link paths, keyset pagination, counts with a selective filter: all within the 150 ms budget with expression indexes (0.2 to 70 ms p95).
- Writes with their journal event in one transaction: 1.8 ms p95 for one record, 72 ms p95 for a batch of 100.
- Adding an expression index to 6M rows: 5.5 s, writes not blocked (p95 1.8 ms during the build).
- **Fails with JSONB:** group-by counts over large sets (1.28 s p95 for the whole stress project, 376 ms with a step filter). PostgreSQL cannot answer them from an expression index alone and has to read every JSONB row.
- **Same group-by on real columns:** 83 ms and 40 ms p95 (index-only scan).
- Promoting two fields of 6M rows from JSONB to columns in the background: 321 s batched backfill plus 11 s index plus 24 s vacuum, writes kept working (p95 3.4 ms, one outlier at 1.4 s).
- Substring search for a common word in the stress project: 286 ms p95 (trigram index). Specific text: 28 ms p95.

## Decision

Hybrid of options 1 and 2, decided by the `filterable` flag:

- Every entity type has its own table with system columns (`id`, `project_id`, `version`, `created_at`, `updated_at`, `deleted_at`) and a `data` JSONB column.
- **Fields not flagged `filterable` live in JSONB.** Adding or removing them is a metadata change only.
- **Fields flagged `filterable` live in a real typed column** with a btree index (GIN for multi-value fields, trigram for text search). A field's value lives in exactly one place, never duplicated.
- Creating a new field as `filterable` is instant: `ADD COLUMN` with no default is metadata-only in PostgreSQL.
- Changing the flag on an existing field is a background job: add the column, move values in small batches, build the index concurrently, vacuum. Writes keep working. The admin panel shows progress and an estimate (about 1 minute per million rows on the benchmark machine).
- The query compiler reads the column-or-JSONB location from field metadata, so filters, views and permissions do not care where a field lives.
- Text "contains" search is debounced on the client and does not block the grid; common-word search on very large projects is a known slow case. Revisit with word-based full-text search in M1 if real projects hit it.

## Consequences

- Grouping and totals stay inside the budget even for unrealistically large projects.
- The `filterable` flag now has a visible cost (background migration on existing data). The admin panel must explain it.
- Promotion and demotion jobs need a resumable state machine, tested on a populated copy (AGENTS.md migration rule).
- PostgreSQL allows at most 1600 columns per table; the admin panel must cap filterable fields per entity type well below that (for example 200).
- A promoted table temporarily grows (old row versions) until vacuum reuses the space.
- The benchmark stays in `tools/bench` and is rerun when the storage layer changes.
