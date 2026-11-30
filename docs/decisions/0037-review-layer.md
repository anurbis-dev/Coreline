# ADR-0037: Review layer (Sight's review format inside Coreline)

- Status: accepted
- Date: 2026-11-25

## Context

The owner wants Sight's desktop review built into Coreline: a player with notes, drawings, threads, note states and a file's review state. Sight stays an optional external reviewer of Coreline. The plan is `docs/PLAN-coreline.md` in the Sight repository (https://github.com/anurbis-dev/sight-media-viewer); this ADR covers its stage R1, the server side. The review screen is R2.

Sight's review data is specified in its `docs/FORMAT.md` (version 1):

- **Rows.** A row is one object: a note, a drawing (`stroke`, `shape`, `text`, `pin`, `image`, `grade`) or the file's review state (`status`). Each row has the columns `id`, `kind`, `shape_kind`, `x`, `y`, `w`, `h`, `rotation`, `z_index`, `color`, `locked`, `data`, `created_at` and `updated_at`.
- **Inside `data`.** A note's thread (replies and status events), its state, captions and picture ids live in `data`.
- **Packages.** A `.srev` package is the rows plus tombstones (`deleted`), the media's identity and the pictures ("shots") as data URLs.
- **Merge.** The merge rules (FORMAT.md "Merge rules") are implemented twice in Sight and tested for parity: `Library.import_annotations` in Python, and `mergeRows` in `app/static/review-core.js`, a plain script with no imports.

What Coreline has:

- The data core with permissions down to fields (ADR-0009).
- The journal with realtime views of entity records (ADR-0007, ADR-0010).
- Files with signed URLs for a file field (ADR-0013).
- A `note` entity (ADR-0036).

Review rows are not entity records. One review holds hundreds of rows, written by several reviewers at once, often offline, and merged by stamps rather than by record versions.

Constraints: AGENTS.md rules 1 to 9, and the plan's decisions 2 to 4:

- the rows are stored as they are;
- the server merges with Sight's own `mergeRows`;
- Sight is the source of the shared code, and Coreline vendors it unchanged.

## Options considered

1. **Map review rows onto Coreline `note` records** (and a new entity type for drawings). It reuses the data core, but it is a second annotation model: every client, `.srev` and Sight would need a translation both ways, and the merge rules (stamps, reply unions, tombstones) do not fit record versions with 409 conflicts. Mirroring notes into `note` records stays possible later (plan R5) as a derived copy.
2. **Store FORMAT.md rows as they are, in a table of their own, and merge with a Coreline port of the rules.** One contract, but a third implementation of the merge to keep in parity with two others.
3. **Store FORMAT.md rows as they are and merge with Sight's `review-core.js` itself, vendored unchanged.** One contract and one merge. The cost is loading a plain script into an ES-module server and keeping the copy in step.

## Decision

Option 3.

### Storage

- **Table `reviews`.** One row per review: `id` (bigint), and `(record_type, record_id, field)`, unique. A review belongs to one file field of one record. It is created on the first write. Its `id` is the journal's `entity_id` for review events, the row the merge locks, and the short key of the two tables below.
- **Table `review_rows`.** Every FORMAT.md row column, plus `deleted_at` (a tombstone is a row with `deleted_at` set, as in Sight's table), plus `seq`. The key is `(review_id, id)`, which is the plan's `(record_type, record_id, field, id)` through `reviews`.
  - **Ids are 16 lower-case hex characters**, as FORMAT.md "Ids" requires. Every client of the format makes them that way. `mergeRows` lower-cases them, and the server stores the result and never changes it afterwards. A re-derived id would come back to Sight as a new row, a duplicate note.
  - **Other ids are re-derived once.** Sight's own import re-derives an id that is not hex, so the routes of Coreline's own clients refuse such ids. `merge` and `import` re-derive them once, the way Sight does: `sha1("anno-import:coreline:<type>:<id>:<field>:<row id>")[:16]`, with `data.note` and the tombstones remapped. The same package imported twice gives the same ids.
  - **`seq`** is the journal seq of the write that last changed the row (indexed with the review). Realtime deltas and catch-up read `WHERE seq > since` per review, without reading the journal's copies.
  - **Column types.** Stamps are integer milliseconds (`bigint`). `x` / `y` / `w` / `h` / `rotation` are `double precision`. `z_index` is an `integer`, `locked` is 0 / 1, `data` is `jsonb`.
  - **`data` is stored whole.** Fields the server does not know (ShotGrid links, compare, captions, future fields) are kept, because FORMAT.md says readers keep unknown fields.
- **Table `review_shots`.** It maps a shot id of the review to a Coreline file: `(review_id, shot_id) → file_id`.
  - Shots are ordinary files, uploaded through the resumable uploads (ADR-0013) and stored behind the storage adapters (rule 9). A `.srev` import does that upload itself.
  - A shot id is never re-pointed: the same id is the same picture (FORMAT.md "Ids").
  - On import, a hex id is kept; a non-hex id becomes the first 16 hex digits of the picture's SHA-1, as Sight's `review.put_shot` does. The rows are remapped through `mergeRows`' `shotMap`.
  - **A shot keeps its original.** An export must write the JPEG / PNG bytes (FORMAT.md "Shots"), and the media worker's `web` rendition is WebP. So `media.originals = delete` (ADR-0015) skips files that a review uses as a shot.
- **A review may sit on any `file` or `image` field** of any entity type (the plan's open question for R1, answered as proposed). It is keyed by record and field. A review does not need the field to hold a file yet.
- **Lifecycle.** A review follows its record and its field, and is never deleted:
  - A deleted record hides its review (records are deleted softly), and a restore brings it back.
  - A retired field hides it too (ADR-0019), until the field is restored. Coreline deletes no field or record for good today; a purge, when it comes, must delete reviews too.

### Merge: Sight's `mergeRows`, vendored

- **Vendored files.** Sight's `app/static/review-core.js` is copied byte for byte into `apps/web/src/vendor/sight/`. The web client loads it from there in R2; the server image already ships `apps/web/src`. Sight's merge cases, `tests/fixtures/merge_cases.json`, are copied into `apps/server/src/review/fixtures/`.
- **`VERSION`.** `apps/web/src/vendor/sight/VERSION` records the Sight commit, and the SHA-256 of each copied file.
- **Sync script.** `npm run sync:sight -- --from <Sight checkout> --commit <sha>` copies the files and rewrites `VERSION`. It reads the files with `git show`, so the checkout's working tree does not matter.
- **Check.** `npm run sync:sight -- --check` fails when a copy differs from the hash in `VERSION`. A server test runs it, so CI fails on an edited copy. Vendored files are never edited here; a fix goes to Sight, then the pin moves. `.gitattributes` turns off line-ending conversion for them, so the hashes hold on Windows checkouts too.
- **Loading.** Coreline is ESM, so the script's `module.exports` line is dead code here. The server imports the script for its effect and reads `globalThis.SightReviewCore` (`apps/server/src/review/core.ts`).
- **Types.** `review-core.d.ts` beside the script is Coreline's own file, not a copy. TypeScript reads it instead of the script, so neither the server nor the web client (R2) type-checks Sight's code. The web `tsconfig` also excludes `src/vendor/**` from `checkJs`.
- **Diffing.** `mergeRows(local, incoming, { deleted, now })` returns `{ rows, stats }`. The server compares each result row with the stored one by every column (`same`), and writes, journals and sends only the rows that changed.
- **Tests.** The merge cases run through the vendored script in memory, and through the server's merge with the rows stored in PostgreSQL. Sight's parity test already proves the script equals the Python reference on the same cases, so Coreline compares the server's result with the script's.
- **One lock per review.** A write locks its `reviews` row (`SELECT … FOR UPDATE`). It reads the stored copies of the rows it names, merges, and writes the changed rows, all in one transaction. Two reviewers writing at once are merged one after the other, so neither loses the other's reply. `mergeRows` only changes the rows its input names, so a write does not read the whole review.

### API (docs/API.md, "Review")

All routes are under `/api/review/:type/:id/:field`:

| Route | What it does |
|-------|--------------|
| `GET` | Live rows, tombstones, shots with signed URLs (`/api/media/...`, as for file fields), and the journal `seq` to subscribe from. |
| `POST …/merge` | Rows and tombstones from another copy of the review (Sight, a `.srev`, the phone app). Runs `mergeRows`; answers the changed rows and the merge stats. |
| `POST …/rows` | The same merge for the web client's write queue (R2), with the authors stamped (below). |
| `PUT …/rows/:rowId` | One row, **merged, not replaced**. Replies, status events and captions live inside `note.data`. A replace would lose one of two replies written at once, and a replayed offline outbox would overwrite newer content. The client sends its own `created_at` / `updated_at` (and a note's `data.edited_at`), so a stale copy loses the merge. Answers the merged row. |
| `DELETE …/rows/:rowId?deletedAt=` | A tombstone through the same merge (default stamp: now). It deletes only when it is later than the row's content stamp. |
| `PUT …/shots/:shotId` | Links an uploaded file (the caller's own upload, as for file fields) as a shot. |
| `GET …/export`, `POST …/import` | A `.srev` package (below). |

Limits:

- 10,000 rows per write;
- 1 MiB per row's `data`, and 16 MiB of rows per write, so a journal event (two copies of each row) stays far below `jsonb`'s limit;
- request bodies of 16 MiB for `merge` and `rows`, 2 MiB for a single row, and 64 MiB for an import (the shots travel there as data URLs).

Every row is validated before it is stored. Its id is 16 hex characters (re-derived first by `merge` and `import`, above). Stamps are safe integers. Numbers are finite, and `z_index` fits an integer column.

### Author

The plan's rule: a row's author is the signed-in user, not a typed name.

- **Row routes stamp the author.** The routes Coreline's own clients write through (`PUT …/rows/:rowId` and `POST …/rows`) stamp it with the user's display name:
  - a new note's `data.author`;
  - a new reply's and a new status event's `author`;
  - a review-state row's `data.author`, and the `author` of its new history entries.
- **Existing authors are kept from the stored copy**, so nobody can rename the author of something already there.
- **The stamping happens before the merge**, on the incoming copies, so the merge decides on what is stored.
- **`merge` and `import` keep the authors given.** Sight's and the phone app's reviewers are free-text names, and a `.srev` is somebody else's review. So any writer can put any name there through these two routes. That is accepted because the journal records which signed-in user sent each write; the name in a row is what the review shows, not proof of who wrote it.
- **No user id in the rows.** A user id beside the name would survive a rename. But it is a new field of the format, and new fields are added in Sight's FORMAT.md first (its "Rules for changing the format"). The journal's actor serves until then. Mirroring notes into `note` records (plan R5) will need it, so it is proposed to Sight then.

Who may edit or change the state of somebody else's note is the plan's open question for R2. In R1, anyone who may write the review may edit any of its rows.

### Permissions (rule 3)

- **Reading** a review needs two things: the user sees the record (its view row condition; a deleted record is not seen), and the field is a `file` or `image` field in their view of the schema. This is the check `GET /api/records/:type/:id/files/:field` makes.
- **Writing** also needs the row condition for `edit` and edit permission on that field.
- **What the user does not see answers 404**, as for records. A review the user may read but not write answers 403.
- **The review of a field a user cannot see never reaches them.**
  - The review routes and the realtime subscription check the field.
  - Activity and notifications skip `_`-prefixed journal types.
  - A record's history reads only events of its own entity type, so `_review` events never show there.
  - The journal view is for administrators only.

### Journal (rule 2)

- **One event per write that changes something**, in the same transaction: `entity_type` `_review`, `entity_id` the review id, `op` `update`, `project_id` the record's project.
- **`changes` holds the review and both copies of every changed row**: `{ target: { type, id, field }, rows: { <rowId>: [before | null, after] }, shots?: { <shotId>: [null, fileId] } }`. The copies are full FORMAT.md rows with `deleted_at`, so the audit and a later undo have both copies.
- **Order.** The rows are written first, then the event (`appendEvents`), then the rows' `seq` is set to the event's seq. The counter lock `appendEvents` takes is held until commit, so the extra update keeps commit order equal to seq order; it is a small update by primary key.
- **A write that changes nothing writes no event.** Bulk undo already refuses `_` events.
- **Volume.** The editor sends one row per finished stroke and debounces updates by 300 ms (plan, "Journal volume"), so an event is a request, not a pointer move. A stroke row is a few kilobytes; an event holds two copies.

### Realtime (rule 5)

A review is not a view of records, so it gets its own subscription, carried by the same WebSocket:

| Message | Direction | Meaning |
|---------|-----------|---------|
| `{ t: "review_sub", sub, type, id, field, since? }` | client → server | Subscribe to one review. Checked like `GET`. |
| `{ t: "review", sub, seq, rows, deleted, shots }` | server → client | The whole review, sent without `since`. The rows and `seq` come from one snapshot. |
| `{ t: "review_delta", sub, seq, rows, shots }` | server → client | Sent with `since` for the rows changed after it, then for every change: the changed rows by id (tombstones with `deleted_at`) and new shots with signed URLs. |
| `{ t: "unsub", sub }` | client → server | Ends the subscription, as for views. |

- **Catch-up.** It reads `review_rows WHERE seq > since`, so its cost is bounded by the review, not by the journal: there is no "too many changes" answer for a review. `GET` returns its `seq` from the same snapshot as its rows. A `since` beyond the journal's counter (a restored database, another server) gets the whole review.
- **Pump.** It reads `_review` events with the rest of the journal, in seq order, and sends each subscriber the rows of its review whose `seq` is in the batch. The access check, the rows and the message are computed once per batch and review, and shared by its subscribers; a change of the record, or of a type the reader's row condition goes through, runs the access check alone. Review deltas of a batch go out before its `delta` / `seq` message.
- **Size.** A whole review is one message, as `GET` is one response. A review of thousands of strokes is a few megabytes; paging both waits until real reviews need it.
- **Visibility.** Before sending, it checks again that the subscriber still sees the record. A change to the record itself also triggers that check. A schema or permission change ends review subscriptions the same way it ends views (`reload`).
- **Losing access** sends `{ t: "reload", sub, reason }` and drops the subscription.

### `.srev` and the CLI (ADR-0012)

- **Export** writes a FORMAT.md package:
  - the live rows, without `deleted_at`;
  - the tombstones;
  - the pictures the live rows use (notes, replies that are not deleted, reference images) as data URLs, as Sight's `build_package` does; a picture whose bytes cannot be read is left out. An export above 64 MiB is refused, because an import could not take it back;
  - `app` `"Coreline <version>"`, and `author` the user's name;
  - `asset` with `id` `coreline:<server id>:<file id>`, and the original's `name` / `size`, so Sight's name-and-size match finds a local copy; also `kind`, `width`, `height`, `duration` from the file. With no file in the field, the asset's `id` is `coreline:<server id>:<type>:<id>:<field>` and its other keys are null.
  - **Server id, not host.** The plan wrote `<host>`. A host name differs by how the server is reached (IP, LAN name, domain) and comes from the client's `Host` header, so the id would change and could be forged. Instead, each server has a random id made once by migration 0016 (`server_identity`).
- **Import** takes a package for the record and field it is sent to: there is no asset matching, since the caller names the target.
  - It checks the package as Sight's `_check_package` does: `format`, `version` (a newer one is refused, "made by a newer Sight"), `annotations` and `asset`. A bundle (`sight-review-bundle`) is refused with a message to import its clips one by one.
  - **Everything is checked before anything is stored**: access, the package, and every row as the merge would store it. A refused import stores no picture.
  - Pictures are told JPEG or PNG by their bytes, as Sight does; anything else is skipped. At most 500 per package.
  - One import of a review stores its pictures at a time, so two imports of one package store each picture once. The lock is a lease row (`review_shot_leases`, migration 0016), not a session lock: neither the holder nor a waiting import keeps a database connection while it works or waits, so imports into any number of reviews cannot take the pool. A waiting import tries again after a pause and answers 503 after 30 s; a lease left by a crash expires after 10 minutes. The rows are then merged like `POST …/merge`.
- **CLI.** `coreline review get <type> <id> <field>` (the rows as JSON), `coreline review export <type> <id> <field> [--out file]` and `coreline review import <type> <id> <field> <file.srev>`. An import covers what a merge from the command line would do.


## Amendment (2026-11-30): automatic sync

Moving the pin by hand became routine work. Now:

- **Imports follow.** `sync-sight.mjs` copies the modules a copied script imports by a relative path, at the same place under `apps/web/src/vendor/sight/`. So a new module in Sight comes along without editing `FILES`. VERSION records the whole set.
- **`--check` checks imports too.** It also fails when a vendored script imports a module that is not vendored, or when a vendored script is not in VERSION.
- **A test loads the copy.** `apps/web/src/vendor-sight.test.js` loads every vendored module and checks that each name Coreline imports from them is still exported.
- **A workflow moves the pin.** `.github/workflows/sync-sight.yml` runs when Sight's master changes (a `sight-updated` repository_dispatch sent by Sight's `notify-coreline.yml`, which needs the secret `CORELINE_DISPATCH_TOKEN` in Sight) or on demand; there is no schedule:
  - It syncs to Sight's master.
  - When anything changed, it force-pushes the one bot branch `bot/sync-sight`, rebuilt on main, and opens a pull request for it or reuses the open one.
  - It runs `ci.yml` on that branch, called as a reusable workflow with read-only permissions, because a pull request opened with the workflow token starts no workflows.
  - It squash-merges the tested commit when CI is green.
  - A red CI leaves the pull request open, and the next Sight change or a manual run tries again on a fresh main.
- **Repository settings.**
  - "Allow GitHub Actions to create and approve pull requests" must be on.
  - If main gets branch protection with required status checks, it must let this workflow merge. The reusable CI's check runs attach to the workflow run's commit, not to the pull request's head.
- **Still pinned.** The pin still moves only through a green CI, so a Sight change that breaks Coreline stays out of main. A shared package that both apps depend on, instead of a copy, is planned in Sight's docs/PLAN-coreline.md for when the shared part's boundary settles.

## Consequences

- Sight, its HTML page, its phone app and Coreline read and write one format, and merge by one implementation. A merge rule changes in Sight, with its parity test; Coreline moves the pin and re-runs the same cases.
- **Moving the pin is a deliberate step.** When review-core.js changes in Sight, Coreline keeps the old copy until someone re-syncs. `--check` only proves the copy is unedited, not that it is current.
- The server depends on a browser-oriented script. Its drawing code touches `document` only when called, never on load. A Sight change that touches the DOM on load would break the server import; the test that loads it would catch that.
- Review rows are outside the filter language and saved views. Queries over notes (open notes per Version, notes per person) wait for the `note` mirror (plan R5) or a review summary.
- The R2 review screen, Sight's Coreline adapter (plan R4) and the phone app use this API.
- To measure in R2, with real use: journal growth per review, and the time of a merge on a review with thousands of rows (a merge reads the whole review).
