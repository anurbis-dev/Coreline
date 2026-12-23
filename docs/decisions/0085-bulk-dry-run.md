# ADR-0085: A dry run for bulk writes that lists every refused record

- Status: accepted
- Date: 2026-12-23

## Context

Stage p30 of `docs/plans/shotgrid-parity.md` ("Gap audit 2026-12-22"). A bulk write is all or nothing (ADR-0017):
`POST /api/bulk/update` (the "Edit N records…" dialog) and `POST /api/import` by record id (grid paste, fill and
clear, ADR-0083) stop at the first refused record and name only that one. With 300 selected shots and 40 the person
may not change, they fix one, try again, meet the next, and so on. ShotGrid's bulk edit has the same habit; Airtable
and Jira's bulk change say up front how many records will fail and why.

Constraints: the refusals must be exactly those of the real write (permissions with row conditions before and after
the change, fields switched off in a project, required and unique values, records in the Trash, dependency loops,
converters), no event may be written, the real write stays all or nothing, and 5,000 records (the bulk limit) must
check in about the time of the write itself.

## Options considered

1. **A pure validation pass**, a second code path that predicts refusals without writing. Fast, but a copy of the write
   path's rules: row conditions are checked on the record after the change (needs the change applied), unique values
   between records of the same selection, computed values, cycles. It would drift and lie.
2. **Retry the batch without the refused operation until it passes.** Exact, but one full batch per refusal: 40
   refusals in 5,000 records is 40 runs of the whole batch.
3. **The real write path in a transaction that is rolled back, each chunk of operations in a savepoint; a refused
   chunk runs again one operation at a time.** Exact by construction (the same `applyOpsIn`), operations not refused
   stay applied inside the transaction so a later one sees them (a unique value taken earlier in the selection is
   refused on the second record, as in the real write), and the cost is proportional to the refused chunks.

## Decision

Option 3, as `collect` on `applyBatch` (`data/write.ts` `collectRefusals`):

- After the batch's planning steps (milestones, dependency terms), the operations run in chunks of 100, each in a
  savepoint. A chunk that throws a refusal (`WriteError`, `PermissionError`, `ConflictError`, a unique index violation)
  is rolled back to its savepoint and run again one operation per savepoint; each refused one is recorded. The dependency
  cycle check runs inside each savepoint, so the operation that closes a loop is the one refused and rolled back, and
  every separate loop is listed. Other errors (a stale schema, a database failure) fail the request as before.
  Everything is rolled back; no event is appended and the journal counter is not touched (so a
  dry run does not hold the counter lock that serializes writers).
- A right missing for the whole type or for a written field still refuses the request (403), as the real write
  does: it is the same for every record and not a list.
- Each refusal carries a stable `code` — `invalid`, `required`, `unique`, `deleted`, `not_in_project`, `cycle`,
  `forbidden`, `not_found`, `conflict` — the field when one is named, and the server's English reason without the
  "operation N" prefix. `WriteError` gained the code; clients translate the code and show the reason as a detail.
  A record the reader may see but not edit is `forbidden`, not `not_found` (the write path cannot tell them apart; the
  collector looks again for refused records only).
- **`POST /api/bulk/update { …, dryRun: true }`** → `{ dryRun: true, tx: null, matched, changed, refused, refusedTotal,
  refusedIds }`: `changed` counts the records not refused that would change; `refused` describes the first 500 in
  selection order (`{ id, code, field?, message }`); `refusedIds` lists every refused id so a client can apply to the
  others even past the described ones.
- **`POST /api/import { …, dryRun: true }`** already existed (ADR-0063) but stopped at the first refusal of the batch.
  It now runs the batch with `collect` over the rows whose cells converted, and lists converter and write refusals
  together: `errors` (first 1,000, each with `code`), `errorsTotal`, `refusedRows` (every refused row number). The
  counts `creates` / `updates` / `unchanged` leave refused rows out. The import page shows `errorsTotal`.
- The CLI: `coreline bulk … --dry-run`; `coreline import … --dry-run` (existing flag) lists every refusal (ADR-0012).

**Web.** The request said "run the dry run first" for the dialog and large pastes. The client does the write first and
runs the dry run **only when the write was refused** for a record: the common case (nothing refused) costs one request
instead of two, and the person sees the same thing either way, since the write is all or nothing and wrote nothing.

- The "Edit N records…" dialog (several records) and a paste, fill or clear over several records: a refusal for a
  record starts the dry run ("Checking which of N records would be refused…" after 300 ms), then
  `components/entity/refusal-review.js` opens over the page: "14 of 40 records would be refused", "Nothing has been
  changed yet", the list (name, field, translated reason, the server's detail where it names the value or rule; the
  list scrolls, "And K more records, not listed" past 500), Cancel and "Apply to the other 26 records" (hidden when none
  would go through). Applying sends the same write for the others only (one transaction, one Undo toast); a refusal
  then (something changed since the check) keeps the review open and says nothing was written. While applying, names
  do nothing and the dialog reopens if Escape closes it (a page may refuse only one Escape per user action), so it
  stays until the write ends.
- A record's name is a link to the record page. In the edit dialog it opens in a new tab (the dialog keeps its rows);
  for a paste a plain click closes the review and makes the record's refused cell active, with the refused cells
  outlined for a few seconds (Ctrl/Cmd-click still opens the page).
- Cancel leaves the edit dialog open with "Nothing was changed: 14 of 40 records would be refused."; for a paste a
  notice says the same and the refused cells stay outlined.
- One record, a failed dry run, or a dry run that now refuses nothing: the earlier message naming the first refusal.
- Pure parts in `lib/refusals.js` (tested); strings under `refusals.*`; the dialog follows the phone layout (buttons
  stack, the list scrolls inside, touch-sized links).

## Consequences

- A person meets every refusal at once and can apply to the rest deliberately; nothing is written silently.
- The dry run is exact as long as the write path is the only place that refuses; a new refusal added there is listed
  without more work (with code `invalid` until it is given a code).
- Savepoints are subtransactions: a dry run with many refused chunks uses many of them in one transaction. They are
  released at once and the transaction is short, so this is accepted; it is the reason for chunks rather than one
  savepoint per operation.
- `collect` takes creates and updates only (no delete or restore cascade), and does not run `verify`, `extend`, `plan`
  or the review note mirror; the routes that use it pass none of them.
- Measured on the dev container (`bulk-dry-run.test.ts`, PostgreSQL 16, row-level permission condition on the editor):
  bulk update dry run of 5,000 records with none refused 270–380 ms; with 4,001 refused (every chunk run again)
  1.6–2.1 s; 11 refused spread over 1,010 records 100–120 ms; the real write of 4,999 plus its undo 400–480 ms. Import
  dry run of a 5,000-row paste with 4,001 refused 1.7 s. Chunk sizes compared on the same data: 25 → 620 / 1,890 ms,
  50 → 570 / 2,450 ms, 100 → 320 / 1,620 ms, 250 → 330 / 1,770 ms (none refused / most refused); 100 is kept. No budget in
  `docs/ARCHITECTURE.md` covers bulk writes; the worst case stays within the 2 s order of the existing bulk edit
  (ADR-0017) and shows "Checking…" meanwhile. In the browser the review opened about 120 ms after Apply on 40 records.
