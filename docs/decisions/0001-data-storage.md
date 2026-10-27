# ADR-0001: Entity data storage

- Status: proposed (to be confirmed by benchmark in Stage 0)
- Date: 2026-10-27

## Context

The schema is edited from the admin panel at runtime: new entity types and fields without deploys. Filtering, sorting, and grouping on arbitrary fields must stay fast, and the journal must stay consistent with the data.

## Options considered

1. **One table per entity type, system columns plus a JSONB column for the rest, expression indexes on fields flagged `filterable`.** Flexible, no DDL per field, indexes keep filters fast.
2. **A real column per field through DDL.** Fastest queries, but every schema change is a heavy migration with locking risks.
3. **EAV (one row per field value).** Maximum flexibility, but slow joins and large tables.

## Decision

Option 1, pending measurement. Benchmark on a dataset of 10M records across several entity types: filter, sort, group, and update latency, index build time when a field is flagged `filterable`, and behavior of concurrent writes.

## Consequences

- Adding a field is a metadata change, not a table change.
- Flagging a field `filterable` creates an expression index; the admin panel must show that this has a cost.
- If the benchmark misses the budgets, fallback: promote hot fields into real columns while keeping JSONB for the long tail.
