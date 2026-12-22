# ADR-0076: Trash: soft delete, restore, permanent delete

- Status: accepted
- Date: 2026-12-22

## Context

The owner's decision (2026-12-22): deleting a record hides it in a Trash; a separate Trash screen restores it or deletes it for good, as in ShotGrid, rethinking what is awkward there.

Much of the base exists. Every entity table has `deleted_at` (ADR-0001, ADR-0007); the write path has `delete` and `restore` operations, checked against the role's `delete` right (ADR-0009) and journaled; undo restores a deleted record (ADR-0017). Every read goes through `prepare()` / `compileFilter()`, which add `deleted_at IS NULL` on the record and on every link step, so lists, filters, search, linked columns, summaries, dashboards, Gantt, workload, review and notifications already skip deleted rows. The realtime hub sends `remove` when a record stops matching a view (a delete) and `upsert` when it matches again (a restore); the agent and the Deck sync through the same hub.

What is missing: who deleted a record, a list of what is in the Trash, what happens to records that cannot live without the deleted one, a bulk route, permanent deletion with file cleanup, and retention.

ShotGrid's trash ("retired" entities, revived from a page in the admin menu) is admin-only, shows one entity type at a time, and leaves a shot's tasks behind as orphans that clutter task pages until someone finds them. Both are what we rethink.

## Options considered

1. **Trash as a filter on each type's page** ("Show deleted", as the gap audit suggested). No new screen, but a person looking for "what did I delete yesterday" has to visit every page; there is no place for a permanent delete with a count. Rejected by the owner's decision.
2. **A separate archive table** that deleted rows move to. Restoring is a move back; links and the journal still point at the old table; every type's columns would need copying. More moving parts for no gain over a flag.
3. **The existing flag plus metadata, one Trash screen across types** (chosen).

## Decision

### Storage

- A trashed record keeps its row; `deleted_at` is set. New columns on every entity table: `deleted_by bigint` (the user) and `deleted_via text` (`"<type>:<id>"` of the record whose trashing took this one along; null when trashed directly). Migration 0032 adds them to existing tables (and backfills `deleted_by` from `updated_by`, the last writer, which a deleted record cannot change); `MetaService.createEntityType` creates them for new types.
- A partial index `trash_<table> (deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL` serves the Trash list, and `trash_via_<table> (deleted_via)` finds what went with a record. The names start with `trash_`, not the table name, so they never clash with another type's table (`e_<key>`). Live reads keep using their existing partial indexes (`WHERE deleted_at IS NULL`), so hiding trashed rows costs live lists nothing (measured below).
- A trashed record holds no unique value: unique indexes are partial on `deleted_at IS NULL`. Restoring a record whose value has been taken since is refused with "this value is already used by another record", and the person renames one of them.

### Read paths

- Every list and lookup hides trashed records, as today. A single-record read (`GET /api/records/:type/:id`) still returns a trashed record with `deleted: true`, so a link or a notification opens a page that says "In Trash" and offers Restore instead of "not found". The journal, field history and activity keep showing a trashed record's events.
- A link field pointing at a trashed record keeps its stored value. Reads resolve link names through the same hidden-row rule, so the link shows nothing until the target comes back; restoring the target brings every link back without a write. Writing a new link to a trashed record is refused (as today).
- Realtime: trashing sends `remove` to every subscriber whose view held the record, restoring sends `upsert` back. Covered by tests over REST, the WebSocket and the agent's sync client.

### What goes to the Trash with a record

- **Tasks follow their parent.** The tasks model (ADR-0058) already says a task belongs to its parent through `link`. Trashing a shot trashes its live tasks in the same transaction, each with `deleted_via = "shot:<id>"`; nested parents (a task linked to a task) are followed too.
- **Everything else stays**: notes, versions, playlists, time logs, bookings. They are history, reviews and money; a shot's notes are still worth reading after the shot is cut, and ShotGrid keeps them too. They keep their link, which shows nothing while the shot is in the Trash.
- Restoring a record restores the records that went with it (same `deleted_via`, in every type), not ones trashed earlier on their own. This reads `deleted_via` only, not the tasks model, so a model changed since still brings the tasks back. A record that went with its parent cannot be restored alone while the parent is in the Trash ("restore shot 12 first"): it would come back without the record it belongs to.
- The Trash lists only records trashed directly, each with the number of records that went with it ("SH010 and 12 tasks").
- A loop of task links (a task linked to itself, or two to each other) never makes a loop of `deleted_via`: the planner does not mark a record as going with one of the records it took along, so one of them stays a Trash entry.
- **Concurrency.** A link check holds `FOR KEY SHARE` on the linked records until its write commits; a Move to Trash or a restore locks the record `FOR UPDATE` before reading its tasks, so a task created for a shot at the same moment is either seen and taken along, or refused because the shot is in the Trash. Edits lock `FOR NO KEY UPDATE`, which does not wait for link checks, so editing a shot and adding tasks to it do not block each other.
- One batch holds at most 20,000 operations once the records going along are added (`MAX_CASCADED_BATCH`), whatever its own limit; undo takes as many, so a large Move to Trash can be undone.
- A per-field "trashed with the linked record" setting for other types (a studio's own child types) can be added to the schema editor later if a studio asks; the rule is one function in the write path.

### Permissions

- Moving to the Trash and restoring need the `delete` right on the type and the role's row condition (as today, ADR-0009), on the record and on every record that goes with it. A shot whose tasks the user may not delete is refused with the reason, rather than leaving the tasks behind.
- The Trash list shows only records the user may see (the `view` rule, with fields narrowed as everywhere) and marks which of them the user may restore.
- **Permanent delete is for administrators only.** It cannot be undone, and a studio wants one person accountable for it; ShotGrid does the same. No new right in role rules; it can be added if studios ask.
- All of it is enforced in the write path and the query layer, on REST, the CLI and every other path that reaches them.

### Journal and undo

- Trash and restore write `delete` and `restore` events in the same transaction as the change (as today), one per record, the tasks that went along included, in one journal transaction.
- Undo of a Move to Trash restores everything it trashed; undo of a restore trashes it again with the same `deleted_via`. Restore expansion skips records the batch already names, so an undo is not refused for its own children.
- **Permanent delete** removes the row and appends a `purge` event (op `purge`) carrying the record's display name, type and project. Past events are never deleted or rewritten (AGENTS.md): the journal, field history and activity still show the record's whole life, and a link to it answers "permanently deleted" with the name from the `purge` event. A purge cannot be undone.
- **Files** of a purged record (file fields, thumbnails) that no live or trashed record references are removed from storage by a background pg-boss job through the storage adapters, never inline in the request. Files of trashed records stay until purge.

### Retention

- Studio setting `trash.retentionDays`: records in the Trash longer than that are purged by a daily pg-boss job, as the system user, each with a `purge` event. **Default off**: losing data silently is the one thing a trash must never do, and a studio that wants ShotGrid-like housekeeping sets 30 days in the admin panel.

### API and CLI (ADR-0012)

- `GET /api/trash?type&project&limit&cursor`: newest first; entries `{ type, id, name, project, deletedAt, deletedBy: { id, name }, with: n, canRestore }`; at most 200 a page.
- `POST /api/bulk/delete { type, ids, expectedCount? }` and `POST /api/bulk/restore { type, ids, expectedCount? }`: at most 5,000 records (`MAX_BULK`), one transaction, one journal transaction; return `{ tx, matched, changed }` (`tx` for Undo).
- `POST /api/trash/purge { items: [{ type, id }] }` (admin): PR 3.
- CLI: `coreline trash list [--type T] [--project ID]`, `coreline trash put TYPE --ids 1,2`, `coreline trash restore TYPE --ids 1,2`, `coreline trash purge` (PR 3).

### Screens (PR 2)

- Trash screen, studio-wide from the user menu and per project from the project bar's settings: type, name, project, deleted by, when; filter by type and project; select many; Restore; Delete permanently (admins) with a dialog that states the count and that it cannot be undone. Empty, loading and error states per `docs/ui-states.md`; works on a phone.
- "Move to Trash" on the record page, the batch bar and the grid's row menu, with Undo in the toast.

### Pull requests

1. This ADR, storage, the cascade, trash list and bulk routes, CLI, tests over REST, realtime and agent sync.
2. Trash screen and the Move to Trash actions.
3. Permanent delete, `purge` events, file cleanup job, retention setting and job.

## Consequences

- One rule decides visibility everywhere (`deleted_at IS NULL` in `prepare()`), so a new read path is safe by default; a read that must see the Trash says so (`includeDeleted`, `trash`).
- Hiding trashed rows needs no extra index on live reads. Measured on a 100,000-row shot table with 10% in the Trash (PostgreSQL 16, test container, 20 runs each): the grid's first page by `updated_at` takes 1.05 ms median before migration 0032 and 0.96 ms after, on the same `e_shot_updated` index; counting live shots 12.6 ms before and 11.9 ms after (the same sequential scan). The Trash list's first page takes 0.25 ms on `trash_e_shot`; finding what went with a record 0.17 ms on `trash_via_e_shot`. Migration 0032 itself took 113 ms on that table (columns without defaults, backfill of 10,000 deleted rows, two partial indexes).
- A purged record leaves events whose entity no longer exists; readers of the journal must handle a missing record (they already do for retired types).
- Studios with child types other than tasks get no cascade until the per-field setting exists.
