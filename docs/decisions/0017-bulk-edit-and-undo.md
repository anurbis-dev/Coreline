# ADR-0017: Bulk edits and undo

- Status: accepted
- Date: 2026-10-28

## Context

The owner wants mass changes: select dozens of shots and change several fields for all of them at once (first frame, duration, status, ...). The UI will be designed with the frontend. The server must handle it safely and quickly.

A mass edit made by mistake is expensive. ShotGrid has no real undo for it, so the studio needs a way back.

## Options considered

1. **Client sends a batch of per-record updates with versions.**
   - Already possible with `/api/batch`.
   - The client must first read every record. One record changed by someone else in the meantime fails the whole edit.
   - Values that depend on the current value (shift by +8) are computed on stale data.
2. **A server-side bulk edit.**
   - Field values to set, plus changes computed inside the transaction from each record's current value.
   - Selection by ids or by filter.
   - All or nothing.
3. **Set-based SQL `UPDATE ... WHERE`.**
   - Fastest.
   - It would bypass per-record validation, permission row checks, and journal events (rules 2 and 3).

## Decision

### Bulk edit

Option 2, built on the single write path, so validation, permissions, the journal, and realtime need no new code.

**The write path gains:**

- `update` without `version`: applied to the current record, field by field, last write wins. This is what a bulk edit means. `/api/batch` still requires versions.
- `compute` on updates, evaluated on the locked row inside the transaction:
  - `{ add: n }` on number, percent, and duration fields (shift frames), and on date fields (days);
  - `{ append: [...] }` and `{ remove: [...] }` on multi links and tags (add an asset to 40 shots).
  
  Empty values stay empty. A field is either set or computed, not both.

**`POST /api/bulk/update { type, ids | filter, set?, compute?, expectedCount? }`:**

- At most 5,000 records, in one transaction and one journal transaction.
- With `filter`, the records are those the user can see.
- `expectedCount` is what the UI showed ("40 shots will change"). If the selection now holds another number, the edit is refused (409).
- Every record goes through the user's row and field permissions. One record the user may not edit stops the whole edit.
- Returns `{ tx, matched, changed }`. Records whose values do not change write no event.

### Undo

**`POST /api/undo { tx, partial? }`** reverts a journal transaction (a bulk edit, any batch, or an earlier undo, which makes it a redo):

- Updates go back to their earlier values, created records are deleted, deleted records restored.
- A field changed again since then is a conflict, reported per record and field.
  - By default nothing is undone.
  - With `partial: true` everything else is, and the newer values stay.
- Only the author or an administrator may undo. The undo runs with the current user's permissions and is itself journaled.
- Schema, settings, and pipeline transactions are not undone through this route.

### Speed

2,000 records with permission checks take 1.8 s on the test machine (about 0.9 ms per record). The interactive case is tens to hundreds of records. If studios need bulk edits of tens of thousands of records, a set-based path can be added behind the same API. It would have to keep the journal and permission guarantees.

## Consequences

- The UI shows "N records will change", sends `expectedCount`, and offers "Undo" with the returned `tx`.
- `cuetrack bulk` and `cuetrack undo` give scripts and agents the same powers.
- Undo works only as far back as fields were not changed again. That is intended: it never overwrites someone else's newer work silently.
