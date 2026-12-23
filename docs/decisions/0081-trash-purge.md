# ADR-0081: Permanent delete, file cleanup and retention of the Trash

- Status: accepted
- Date: 2026-12-22

## Context

ADR-0076 decided that a record in the Trash can be deleted for good by an administrator, that the journal records it as a `purge` event without touching past events, that files nobody references any more are removed by a background job through the storage adapters, and that a studio setting `trash.retentionDays` (default off) purges old entries daily. PR 3 builds it. Open details: what goes with a purged record, what a purge may not do, how a file is known to be unreferenced without a race, and where the jobs run.

## Options considered

### Tracking files to clean up

1. **Enqueue a pg-boss job with the file ids after the commit.** A crash between the commit and the send loses the ids: the files stay forever, unseen.
2. **Write the candidates to a table in the purge's own transaction** (`file_cleanup`), and let a pg-boss job (sent after the commit, and a periodic sweep as a fallback) work the table. Nothing is lost; the job is idempotent.

### Knowing a file is unreferenced

1. A reference count kept on every write. Every write path (records, review, Deck releases) would have to keep it exact; one miss deletes a file still in use.
2. **Look when it matters**: files still being processed wait in the list (left out of each batch, so they never hold up the rest); under a row lock on the file, check every file and image field of every entity table (retired types and fields included, live and trashed rows), review stills and Deck releases. The write path takes `FOR KEY SHARE` on a file it attaches, so an attach and a cleanup cannot pass each other: the cleanup waits for the write and then sees its row.

## Decision

- **`POST /api/trash/purge { items: [{ type, id }] }`**, administrators only (403 otherwise), at most 5,000 items. Every item must be in the Trash (400 otherwise, 404 for an unknown record). Records that went to the Trash with an item (`deleted_via`, nested) are purged with it; at most `MAX_CASCADED_BATCH` (20,000) records in all. One transaction: rows locked `FOR UPDATE`, deleted, one `purge` event per record with the display field's last value as `changes` (`{ "<display field>": [name, null] }`), the type and project in the event's own columns. Past events stay. Answers `{ tx, purged, files }`; `tx` cannot be undone (`POST /api/undo` answers 400 for a transaction with a `purge`).
- **A project is purged only when it holds no records**, live or in the Trash, in any project-scoped type (409 names how many): its records would be left with a project that no longer exists. Purge the records first, or move them.
- **Links** to a purged record keep their stored value and show nothing, as they did while it was in the Trash. `GET /api/records/:type/:id` for a purged record answers 404 with `details.purged = { at, name }`, so the record page says "Permanently deleted" with the name instead of a bare "not found". Notifications, follows and review rows that name the record are left; they open that page.
- **Who learns about a purged record.** Its row is gone, so a role's row condition (own projects, assigned to me) can no longer be checked. Only a reader with unconditional view of the type gets `details.purged` (the name only when they may see the display field) and the record's history in `GET /api/activity` (its earlier events and the `purge`, named by the value the `purge` event kept). Everyone else gets a plain "does not exist" and no history: nothing about a row they might never have seen (rule 3).
- **Files** to clean up are read from every file and image field of the type, retired fields included, before the row goes.
- **Files.** The purge writes the file ids its records held to `file_cleanup` (migration 0035) in the same transaction and, after the commit, sends a `files.cleanup` pg-boss job. The worker locks each candidate file, checks references as above, and for an unreferenced file deletes its row (renditions and job items cascade) and hands its stored objects (original and renditions) to `storage_trash`, which the worker's sweep removes through the storage adapters once signed links have expired (6 hours, as for replaced renditions). A referenced file is simply dropped from the list. The worker's 10-minute sweep also works the list, so a lost job delays cleanup and loses nothing.
- **Retention.** Setting `trash.retentionDays`, an integer 0–3650, **0 = off (default)**. A pg-boss schedule (`trash.retention`, daily at 03:23 server time) runs in the worker: records trashed directly more than that many days ago are purged as the system (no actor), 1,000 at a time, with `purge` events and file cleanup as above. Projects that still hold records are skipped, not failed. When a batch is refused (an entry restored meanwhile, too much went with one), each entry is tried alone, and an entry still refused is logged and kept, so one entry never stops the rest. The job expires after 6 hours and is not retried, so a long run is not started twice.
- **CLI**: `coreline trash purge TYPE --ids 1,2 --yes` (the flag is required: it cannot be undone).
- **Web**: "Delete permanently" on the Trash screen for administrators, beside Restore, with a dialog that states how many records (and how many linked ones go with them) and that it cannot be undone. Admin, Settings has "Trash: delete after" (Off or a number of days). The journal and history show `purge` as "Deleted permanently".

## Consequences

- The journal keeps a purged record's whole life, ending with its `purge` event; readers already handle events whose record is gone.
- A purge of a record with files costs nothing in the request beyond inserting the candidate ids; the reference check scans each entity table once per cleanup batch (sequential reads of `data`), which runs in the background. Measured (local PostgreSQL 16): `POST /api/trash/purge` of 10, 100 and 1,000 Trash entries took 22, 48 and 77 ms over HTTP; the cleanup's reference check of 200 candidate files took 49 ms median (7 runs) with a 100,000-row shot table among the scanned tables.
- A file referenced only by the journal (an old value in history) is removed: history shows its name, and the link no longer opens. This is the point of a permanent delete.
- Project side tables (members, views, settings overrides) of a purged empty project are left; they reference nothing that is read without the project.
