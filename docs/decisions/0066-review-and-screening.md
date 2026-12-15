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

Planned: compare opens on the previous version of the same entity (the newest one created before this one, with a picture or a video), and screening neighbours are only a fallback.

### Dailies mode (PR 3)

A "Dailies" button in the screening bar shows a note box under the player. The choice is one personal value (`coreline-screen-dailies`).

The note is an ordinary note record (ADR-0027), so the notes pages, the inbox and permissions treat it like any other:
- linked to the item through `about`, to the playlist through the note type's other link to the list's type (`noteAnchor`: `note.playlist` in the starter), and to the author (the user's person);
- its subject is "Dailies · <list> · <date>", the session's local date when the screening opened;
- there is one note per author, item and session: opening the same list again that day finds the note by those links and the subject (`lib/dailies.js`) and goes on editing it.

Saving:
- the text is saved 0.8 s after typing stops, when the box loses focus, before the screening moves to another item, and when the box is hidden;
- the first save creates the note (status open), later ones update its body with the version held;
- a version conflict (the same note edited in another tab) reads the newest version and writes the text over it, since the note is the author's own;
- a failed save says "Not saved" with "Try again" (docs/ui-states.md).

The box says why it cannot work when the note type has no link to the item's type, or the user has no person record. It is not Sight's annotator: drawings and frame notes stay on the review's own notes panel.

### Session summary (PR 4)

Planned: after a screening, a page lists each item with its notes and status changes since the session started. It can be copied as text and downloaded. Nothing is sent by email yet.

## Consequences

- No server change for the status: the batch already checks permissions per field and journals.
- The review bar is a little wider. Long titles still shrink first (`.ct-review__title`).
- Sight stays untouched. If dailies notes need the annotator's frame or time, that is a Sight hook to agree first.
