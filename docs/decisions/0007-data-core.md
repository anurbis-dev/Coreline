# ADR-0007: Metadata, migrations, writes, and the event journal

- Status: accepted
- Date: 2026-10-27

## Context

M1 needs the data core: metadata tables that describe entity types and fields, a way to evolve the system's own SQL schema, and one write path that changes records and writes journal events in the same transaction (AGENTS.md rules 1 and 2). Realtime, the agent, and audit read the journal by `seq`, so `seq` must never let a reader skip an event.

## Decision

### System migrations

- Plain SQL files `apps/server/migrations/NNNN_name.sql`, applied in order, each in its own transaction, recorded in `schema_migrations`. A PostgreSQL advisory lock stops two servers from migrating at once.
- Forward only. Rollback is restoring the backup that `deploy/install.sh` takes before applying migrations to a non-empty database.
- Run on server start and by `npm run migrate -w @cuetrack/server`.
- These migrations cover system tables only. Entity tables and their columns are created at runtime from metadata, not by migration files.

### Metadata

- `entity_types`: `key` (stable, `^[a-z][a-z0-9_]{0,39}$`), `label`, `label_plural`, `project_scoped`, `table_name`, timestamps, `deleted_at`.
- `fields`: `entity_type`, `key`, `label`, `type`, `settings` (JSONB: link targets, enum values, status list), `required`, `filterable`, `storage` (`json` or `column`), `column_name`, `position`, timestamps, `deleted_at`.
- `status_lists` and `statuses` (`key`, `label`, `color`, `position`).
- `meta_version`: one row, incremented by every metadata change, so servers and clients can tell that their cached schema is stale.
- Keys are never renamed or reused; labels change freely. Deleting a type or field is soft and reversible; its data stays.
- Built-in fields that every entity has are not rows in `fields`: `id`, `project` (when `project_scoped`), `created_at`, `updated_at`, `created_by`, `updated_by`. They map to system columns.

### Entity tables

As ADR-0001: `e_<key>` with `id bigint` identity, `project_id`, `version`, `created_at`, `updated_at`, `created_by`, `updated_by`, `deleted_at`, `data jsonb`, plus one typed column per field with `storage = column` (link fields get `<key>_id` and, with several targets, `<key>_type`).

Creating an entity type creates its table in the same transaction as the metadata row. Creating a field as `filterable` adds its column (metadata-only `ADD COLUMN`) and builds its index right after the transaction with `CREATE INDEX CONCURRENTLY`. Changing storage of an existing field is a background job (later in M1).

### Writes

One function applies a batch of operations (`create`, `update`, `delete`, `restore`) for one actor in one transaction:

1. Validate every value against the field type (validators in `packages/shared`, reused by clients for forms).
2. `update` and `delete` carry the record `version` they expect; a mismatch fails the whole batch with a conflict listing the current values (HTTP 409 later).
3. Write rows; `version` increments by one per change.
4. Allocate journal numbers and insert events, then commit.

### Journal

`events`: `seq bigint` primary key, `created_at`, `actor_id`, `entity_type`, `entity_id`, `op`, `project_id`, `changes` (JSONB: `{ field: [before, after] }`; for `create` all set fields with `before` null), `tx_seq` (first `seq` of the same transaction, so readers can apply a batch atomically).

**Ordering:** `seq` comes from a one-row counter updated with `UPDATE ... RETURNING` as the last step of the write transaction. The row lock is held until commit, so transactions commit in `seq` order and a reader that has seen `seq` N never later finds a smaller uncommitted one. A plain sequence or identity column does not give this: a transaction that took a number earlier can commit later and be skipped by a reader. The lock is held only between the counter update and commit (a few milliseconds), which is far above the expected load of a few writes per second.

After commit, `pg_notify('events', <last seq>)` wakes realtime listeners (M3).

Events are never updated or deleted. Partitioning is postponed until the table approaches 50 million rows (years at the expected load); the archive design comes with it.

## Consequences

- Every write path in the server goes through the batch write function; there is no other way to change entity data.
- Writes are serialized at commit through the counter row. Measured cost is part of the M1 benchmark; if it becomes a bottleneck, the fallback is per-transaction ordering with a "safe seq" watermark.
- Down migrations do not exist; every migration must be safe to roll forward from a backup.
