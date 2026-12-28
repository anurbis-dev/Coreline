# ADR-0113: Screening polish: what a dailies note is on, list cells, finding a list

- Status: accepted
- Date: 2026-12-28

## Context

ADR-0043 left three gaps in playlists and screening (docs/STATUS.md, R5):

1. The dailies note box under the screening's player (ADR-0066) names its item by title only. A reviewer stepping through a playlist cannot easily tell which version, of which shot or asset, and at which frame the note goes on. ShotGrid's screening room makes this obvious.
2. A list field on the record page shows the first four links and "+N" as text. The order sheet shows all of them.
3. "Add to a list" offers the 50 lists changed last, with no way to pick an older one.

Constraints:
- Rule 1: nothing may name `version`, `shot` or `playlist`.
- Rule 3: a linked record the reader may not see must not show.
- The note model (ADR-0042, ADR-0066, ADR-0067) has no frame or time field. New fields would need their own ADR and a schema change.

## Options considered

The frame of a note:
1. **A frame field on notes.** Exact and filterable, but a schema change to the starter template and to existing databases, for one screen. ADR-0066 also kept frame notes on Sight's annotator panel.
2. **The frame quoted in the text.** Chosen. "Insert frame" puts `f123` at the caret, numbered as Sight numbers frames (from 0, `round(t * fps)`), the same label the review's own frame notes and client drawings use. Nothing new is stored. People can read it, and it stays in the copied session summary.

The take ("version number"):
1. **A field named `version_number`.** That hardcodes a key (rule 1).
2. **A count.** Chosen. The take is the number of records of the item's type under the same parent with a lower id, plus one. The parent is the link compare already uses for "other takes" (`siblingLink` in `lib/review-compare.js`). It uses ids, not creation times, because records made in one batch share their creation time. The count is one `/api/count` per item shown, so it only counts records the reader may see.

Finding a list:
1. **A new search endpoint.** Not needed.
2. **The filter language's `search` node on `/api/query`.** Chosen. It is the grid search box's query, compiled and permission-checked on the server.

## Decision

- **Dailies note head** (`components/dailies-note.js`, `lib/screen-context.js`). It shows:
  - the item's picture and name, with a link to the item;
  - its type, its parents with their field labels (the first two filled single links to other types, not to people or the project, in field order, such as a version's task and shot or asset), its take, and its place in the list;
  - for a video, the frame on screen, updated on `timeupdate`, `seeked` and `pause`, with "Insert frame".

  The context is kept per item and drawn only for the item the text goes on. A late answer for an item the box has left, such as its record read, its take count or a `timeupdate` of its video, never shows on another item. This adds to ADR-0066's rule that the leaving item's text is saved, with the box locked, before the next item's note loads. A parent the reader may not see is not named.
- **List cell on the record page** (`record-view.js` `listCell`): the first 12 links the reader may see, wrapping, in a box that scrolls past a few lines, and "+N more" outside that box, which opens the order sheet.
  - Which records the reader may not see comes from the server. `lib/links.js` now records the ids its permission-checked name query did not return, and a whole type the server does not know for this reader (`links.isHidden`). A record with an empty name, or a failed request, still shows as `#id` and is not taken as hidden.
  - Names are asked for only up to the 12th link shown. N is one `/api/count` per linked type over the remaining ids. Until that answer arrives the button says "More…" without a number, so links the reader may not see are never counted on screen.
  - Grids keep their one-line cell.
- **Add to a list** (`add-to-list.js`, `listChoicesQuery` in `lib/playlists.js`): a "Find a list" box above the picker. Empty, the picker offers the 50 lists changed last, as before. With text (250 ms after typing stops, or Enter at once), it offers the 50 newest changed lists matching `{ search }`. A list already picked stays picked when it is among the results; otherwise the newest changed match is picked. Changing the list type starts from that type's own lists. The status line says "Searching…", the number of matches, "No … match" or that the lists could not be read (rule 10). "New …" is always first. From the first key typed until the search answers, Add asks the user to wait for it, so records never go into a list the search was about to replace.

## Consequences

- No server change, migration or CLI command. Every read is an existing permission-checked endpoint.
- A note's frame is text: it cannot be filtered or sorted. If studios need frame-anchored dailies notes, a frame field on notes is a separate ADR, and the head already knows the frame.
- The take counts records the reader may see. Someone who sees fewer takes sees a lower number. The record's own name usually carries the studio's version number anyway.
- The order sheet still lists every link of the list. It needs them all to compute moves. A hidden record there shows as its id, as before.
