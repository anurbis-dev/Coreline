# ADR-0008: Changing a field's storage on existing data

- Status: accepted
- Date: 2026-10-27

## Context

ADR-0001 stores `filterable` fields in real columns and the rest in JSONB. An admin can change the flag on a field that already holds millions of values. The change must not stop writes, must not lose a write made while it runs, and must survive a server restart.

## Decision

A background job per field, stored in `field_jobs`, with three phases:

1. **Copying.** For promotion, add the typed column(s) (metadata-only `ADD COLUMN`), then copy values from JSONB in id batches. For demotion, copy column values into JSONB. The old location stays the source of truth; readers and writers do not notice anything. Progress (`last_id`) is saved after every batch, so a restarted server resumes where it stopped.
2. **Switching.** One short transaction: `UPDATE meta_version` waits for writes in flight (they hold it `FOR SHARE`) and blocks new ones until commit; rows created or changed since the job started are found through the journal (`events` with `seq > start_seq`) and copied again; the field's storage flips in metadata; a schema event is written. A demotion drops the column here. Writers that loaded the old schema get `StaleSchemaError` and retry with the new one.
3. **Cleanup** (promotion only). Build the indexes concurrently, then remove the stale JSONB key in batches.

Copy and cleanup batches move storage, not data: they write no journal events and do not change record versions. An advisory lock per job keeps two servers from running the same job. At most one unfinished job exists per field.

API: `POST /api/schema/entity-types/:type/fields/:field/filterable` returns 202 with the job; `GET /api/schema/jobs/:id` reports state and progress.

## Consequences

- The switch blocks writes for as long as it takes to re-copy the rows changed during the copy phase, normally well under a second.
- Values look the same from either storage; date-time fields always read as ISO 8601 UTC with milliseconds.
- The benchmark measured about one minute per million rows for the copy phase on the Stage 0 machine; the admin panel shows progress from the job.
- Each filterable field has its own index. Combined filters on two filterable fields over a very large project (for example group by status within one pipeline step across 1.3M tasks) cannot use a single index and are slower; composite indexes for common combinations are a later optimization if real projects need them.
