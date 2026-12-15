# ADR-0066: Review and screening: status, compare default, dailies notes, session summary

- Status: accepted
- Date: 2026-12-15

## Context

Stage 12, A6 of `docs/plans/shotgrid-parity.md`. The review screen (ADR-0038) and screening (ADR-0043) play Sight's viewer and annotator, vendored unchanged. Four gaps remain:

- the version status cannot be changed from the player;
- compare does not reliably open on the previous version;
- there is no dailies mode, with a note per item while a playlist plays;
- there is no notes summary of a session to send out.

Constraints:
- Sight's files (`apps/web/src/vendor/sight/`) are not changed here. A hook Sight needs is agreed with its repository first.
- Every write goes through the existing server paths (`/api/batch`, notes), so permissions and the journal (rules 2 and 3) need nothing new.
- Desktop first; the phone layout must not break.

## Options considered

For the status:
1. A status control of Sight's own (a hook in the annotator's bar). It would need a Sight change for something that is Coreline's data.
2. The field registry's status chip (`ui/fields.js`) in Coreline's part of the review bar, saving through `saveField` (`lib/save.js`). Chosen.

## Decision

### Status from the player (PR 1)

The review bar shows the reviewed record's status: the first status field of its type that is in use in the record's project (`lib/review-status.js`). It is drawn by the field registry, so it looks and behaves like the grid's chip:
- a menu of the status list (hidden values left out unless current);
- read-only when the reader's roles in that project do not let them edit the field (`editable` in the project's schema);
- saved with the record's version, so a change by someone else meanwhile is a conflict, not an overwrite;
- the toast offers Undo;
- the server checks the write and journals it as usual.

The chip follows changes made elsewhere through a realtime subscription to the record (rule 5); a reconnect reads the record again. On a screening, each item shows its own status, and the subscription moves with the item.

A type without a status field (or with it switched off in the project) shows no chip. Choice fields are not offered: approving is what a status is for.

### Compare default (PR 2)

Compare already opened on a take made before the reviewed one (ADR-0043): the other takes are the records of the type that share its first filled link that is not to a person (a version's task, else its shot or asset), and the newest one created before it that has a picture or a video is the partner. Then come the newest other takes, then the screening's neighbours.

It only looked three takes back, though. With three or more newer takes without a file in between, it skipped the real previous take and opened a newer one instead. Now the query asks only for earlier takes with a file in the reviewed field (`is_not_null`, which file fields take although they are never "filterable": that flag is about indexes). The first of those with a picture or a video is the partner (`olderQuery` in `lib/review-compare.js`).

The first take of a thing has no previous take and opens beside the newest other take.

### Dailies mode (PR 3)

A "Dailies" button in the screening bar shows a note box under the player. The choice is one personal value (`coreline-screen-dailies`).

The note is an ordinary note record (ADR-0027), so the notes pages, the inbox and permissions treat it like any other:
- it links to the item through `about`, to the playlist through the note type's other link to the list's type (`noteAnchor`: `note.playlist` in the starter), and to the author (the user's person);
- its subject is "Dailies · <list> · <date>", where the date is the session's local date when the screening opened;
- it goes in the list's project, or the item's project when the list is studio-wide.

One note per author, item and session:
- The note is found again by its links and the day it was made (`created_at` within the session's local day), not by its subject. The subject is text in the reader's language and names the list as it was called then (`lib/dailies.js`). Without a link to the list, the subject is matched too, since it is the only thing that tells two lists apart.
- Before the first save the note is looked for again, so a note made meanwhile in another tab (or by a save whose answer was lost) is used, not doubled.

Saving:
- The text is saved 0.8 s after typing stops, when the box loses focus, when the tab is hidden, before the screening moves to another item, and when the box is hidden.
- The first save creates the note (status open); later ones update its body with the version held.
- Text that could not be saved is never dropped. Moving on keeps it with its item, and it comes back marked "Not saved" with "Try again". Hiding the box keeps it open until everything is saved. Closing the screening with unsaved text says so.
- The box follows its note live (rule 5). A change made elsewhere shows when nothing was typed here. If something was typed, the box says the note changed elsewhere and writes only when the author chooses "Keep mine". A deleted note makes the next save create a new one.

The box says why it cannot work when the note type has no link to the item's type, notes have no author field in the project, or the user has no person record. It is not Sight's annotator: drawings and frame notes stay on the review's own notes panel.

### Session summary (PR 4)

"Notes summary" in the screening bar opens `/screen/:type/:id/:list/summary?date=YYYY-MM-DD` (today by default), the session's notes summary (`components/ct-screen-summary.js`, `lib/screen-summary.js`). It lists each item of the list in order with:
- its status now;
- its status changes during that local day, from the item's activity (who, when, from → to);
- the notes made on it that day: topics whose `about` is the item, with author, time and text. This includes the dailies notes and any other note, such as notes mirrored from the review panel.

It is built from reads the reader already has (`/api/query`, `/api/activity`), so it shows only what they may see:
- an item they may not see is named by its id, and a deleted one is marked deleted;
- authors are read by name, and one they may not see is "Unknown author".

Activity is read 200 events a page, back to the day's start. When it cannot be read, or the cap (50 pages) stops before the day's start, the item says its status changes are incomplete, on screen and in the copied text. The date can be changed to read an earlier session. Opening the summary from the screening first saves the dailies note being typed.

"Copy as text" puts the summary on the clipboard as Markdown-friendly text. "Download" saves the same text as a `.md` file. Nothing is sent by email yet; sending it out is a later step on top of the same text.

## Consequences

- No server change for the status: the batch already checks permissions per field and journals.
- The review bar is a little wider. Long titles still shrink first (`.ct-review__title`).
- Sight stays untouched. If dailies notes need the annotator's frame or time, that is a Sight hook to agree first.
