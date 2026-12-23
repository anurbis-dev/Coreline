# ADR-0077: The Trash screen and "Move to Trash"

- Status: accepted
- Date: 2026-12-22

## Context

ADR-0076 decided the Trash (soft delete, restore, permanent delete) and built its server side in PR 1 (#238): `GET /api/trash`, `POST /api/bulk/delete` and `/api/bulk/restore`, cascade of tasks, undo. PR 2 adds the screens. Three questions were left to it: when the person learns how many records go to the Trash along with the ones they chose (a shot's tasks), how a client knows whether to offer "Move to Trash" at all, and whether the Trash list is live.

## Options considered

### The cascade count

1. **Before, in a confirm dialog** ("Move SH010 and its 12 tasks to the Trash?"). Needs a dry run on the server (no such route; the cascade is planned inside the write transaction, under locks) and adds a click to every delete, though nothing is lost: the Trash and Undo bring everything back.
2. **After, in the Undo toast** ("Moved 3 shots and 12 linked records to the Trash · Undo"). The bulk route already answers `matched` (chosen) and `changed` (every record trashed, those that went along included), so the difference is the count. One click to delete, one to take it back.

### Offering the action

1. Offer it everywhere and let the server refuse. Readers without the right would see an action that always fails.
2. **Say it in the schema**, as `creatable` does for "New" (ADR-0069): `deletable` per type, the role's delete grant. The row condition is still checked on the write (a refusal names the reason).

### A live Trash list

1. A new kind of realtime view over trashed rows. More server machinery for a screen visited rarely.
2. **Load on open, after the screen's own actions, and with a Refresh button.** Rule 5 is about views of live records, which do update by delta when records leave and come back; the Trash lists what left them.

## Decision

- **No confirm for Move to Trash; the count is told after**, in the toast with Undo: "Moved N <type> to the Trash" and, when records went along, "and M linked records". A single record from its page says its name. Permanent delete (PR 3) keeps its confirm dialog with the count, because it cannot be undone.
- **`deletable`** on each entity type in `GET /api/schema` (with the reader's access): whether the reader holds a delete grant on the type. "Move to Trash" appears in the grid's row menu, the batch bar and the record page's menu only then.
- One request moves the whole selection (`POST /api/bulk/delete` with `expectedCount`); at most `MAX_BULK` (5,000), said before anyone tries, as for bulk edits.
- **The record page of a trashed record** (reached through a link, a notification or Back) says "In the Trash" and offers Restore when the reader may (the single-record read returns `deleted: true`, ADR-0076). Restoring brings the record back by delta; the page redraws without a reload.
- **The Trash screen**: `/trash` (studio-wide, from the user menu and as a section of Administration) and `/projects/:id/trash` (from the project bar's settings menu, which every member now sees: the Trash for all, Project settings for administrators). Columns: type, name (with "and N linked records"), project, deleted by, when. Filters by type and project kept in the address. Rows are selected with checkboxes, Shift for a range, "select all loaded"; a row the reader may not restore cannot be selected and says why. "Show more" pages by the cursor.
- **Restore from the Trash screen** sends one `bulk/restore` per type selected (the route takes one type), in order. Undo in the toast takes back every transaction that succeeded, newest first. When one type is refused (a unique value taken since, a parent still in the Trash), the others stay restored and the screen says both: what was restored and what was refused, with the server's reason, the refused rows still selected so the person can act on them.
- States, per `docs/ui-states.md`: "Loading…" while the first page comes (not "empty"), an empty Trash and an empty filter result told apart, a failed load with Retry, "Restoring…" on the button while it runs, partial refusal as above. A list already shown stays while it is refreshed.
- The list is not live (option 2 above); it loads on open, after Restore and Undo, and with Refresh.
- The studio-wide Trash's project filter lists the projects the reader may see (up to 500, by name), not only their memberships: an administrator sees every project's Trash. A type in the address that the screen does not offer is dropped from the filter (and the address).
- `/projects/:id/trash` sits where a type's key sits in `/projects/:id/:type`, so the words the client uses there (`notes`, `workload`, `trash`, `dashboards`) are refused as new entity type keys (`RESERVED_TYPE_KEYS`). Existing types are not touched (none of the starter schema's keys is one of them).

## Consequences

- Deleting is one click and recoverable twice (Undo, then the Trash); the count of what went along is always told.
- A new client of the schema can hide the action the same way; old clients ignore the new key.
- Someone else's Move to Trash shows in an open Trash screen only after Refresh. If studios keep the screen open as a monitor, a trash view on the realtime hub can be added.
- Restoring across several types is not one transaction: a refusal of one type leaves the others restored, and the screen says so. Undo still takes back all of them.
- Measured (local PostgreSQL 16, headless Chromium, 2,000 shots and 30 other records in the Trash): the Trash screen's first page drawn 105 ms median from navigation (7 runs, 77–144 ms), `GET /api/trash?limit=50` 22 ms median over HTTP (10 runs). The grid's first render is unchanged: Move to Trash adds one menu item and one batch-bar button, no request. The three new modules add 9.1 KB gzip (with comments) to the client's JavaScript.
