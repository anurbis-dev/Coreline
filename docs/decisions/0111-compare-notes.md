# ADR-0111: Notes and drawings in the version compare

- Status: accepted
- Date: 2026-12-28

## Context

The version compare (ADR-0043 part 3) shows takes side by side, stacked with a wipe, or as A / B, on one clock. It
was view-only: a reviewer who saw the difference had to leave the compare, open one take on the review screen and
write the note there, losing the look they had just set up. `docs/STATUS.md` listed "annotating inside the compare
(Sight's second annotator, notes with a FORMAT.md `compare` session)" and the bar hint "Hit ? for detailed controls…"
shown although Coreline gives the compare no `?` button.

What the pinned Sight (c456f24, 0.160.1) already has, with no change needed:

- `compare.js` takes the hooks a second annotator needs: `onOpen(el)` (mount on the overlay), `onView(view)` (the
  selected layer's surface, media and geometry), `onPlaced`, `onTime`, `onAnnotButton` (shows ✎), `annotating`,
  `drawList` / `setMarks` / `setDraws` (the other layers paint their drawings, the timeline shows every layer's marks),
  `session()` (the comparison to store with a note), `seekLayer`, `ready()`.
- `annotate.js` takes `noteExtra()` (written into a new note's `data`), `pauseVideo` / `seekVideo` / `videoTime` (a host
  clock), `captureView` (the note's picture is the comparison as shown), `notesBtn` / `eyeBtn` (the compare bar's), and
  `openCompareSession(session, note)` (shows "⧉ Compare · N files" on a note that stores a comparison).
- FORMAT.md v1 defines the note's `compare: { ids, sel, ref?, layout, blend, dir, starts }` (0.68+). Other clients keep
  it untouched; it plays no part in merges.
- The hint: since 0.160.1 `compare.js` shows "Hit ? …" only when the host gives `showHelp`.

Sight's own page wires exactly this (`index.html` `cmpAnnot`), so the decision is about Coreline's side.

## Options considered

### Where a compare note lives

1. **On the selected layer's review**, as Sight does: the note is a FORMAT.md row of that take's file, with `compare`
   naming every file. It mirrors to a note record on that take (ADR-0042) like any review note, and Sight, the phone app
   and `.srev` all read it.
2. **A note on each compared take.** Duplicates the text, splits replies and states, and FORMAT.md has no such thing.
3. **A note record only (no review row).** Leaves Sight's format, loses drawings, frame and `.srev`.

### How "Open in review" gets back into the compare

1. **The review screen reads the note's row** (it has the file's rows already): a note or reply with `compare` opens
   that comparison on its frame, the notes panel on the note. No new address parameter, works for every link that ends
   in `?note=`.
2. **A `compare=` parameter carrying the session.** Long addresses, and the session would be read from the address
   instead of the stored row.

### What the note screen shows

1. **The server tells**: `GET /api/review-notes/:type/:id` adds the takes and frame, filtered to what the reader may
   see. The screen names them and labels its button "Open in compare".
2. **Write the takes into the mirrored body.** The mirror owns the body, so it would need display names at write time
   (stale after a rename) and a body that differs from the review's text.

## Decision

- **Option 1 for storage.** Coreline mounts Sight's second annotator on the compare overlay, on the selected layer.
  Rows go through the same store and write queue as the review screen's, so the server merges, checks capabilities
  (ADR-0039) and mirrors (ADR-0042) exactly as for any review write: the note record is anchored on the selected take.
  `compare.ids` are Coreline asset ids (`type/id/field`), as the store names files for Sight.
- **One annotator per page**, made with the first one in `sharedFor` (each adds page listeners of its own), mounted on
  each compare's overlay and unmounted when it closes. The compare-specific hooks are in `lib/review-compare.js`
  (`compareAnnotatorHooks`, `compareAnnotating`), tested without a browser.
- **The open review stays the one shots go to.** `compare.js` reads every layer's rows for its timeline marks through
  the store's `loadRows`, which made that layer the store's open review; a note's picture could then be stored with
  another take's review. The compare now gets the store with `peekRows` (a read that does not move it); the second
  annotator's own `setAsset` moves it to the selected layer, and closing the compare moves it back.
- **Capabilities per take.** The second annotator's `can` answers for the selected layer's review, so a take the user
  may only view offers no drawing even when the file on screen allows it.
- **Live.** The selected layer's review is watched while it is selected (rule 5); rows written elsewhere reach the
  annotator by id. Notes written in the compare on the file on screen are read again by the review screen's annotator
  when the compare closes.
- **Back into the compare:** option 1. The review screen's notes panel shows Sight's "⧉ Compare" on such notes
  (`openCompareSession`). A stored comparison is checked before it opens (`sessionOf`: Coreline asset ids, each once, at
  most 25, Sight's layouts only, whole-frame offsets); files the reader can no longer read are left out, and with
  fewer than two left the screen says so and stays on the review.
- **The note screen:** option 1. `compare: { takes, at }` in `GET /api/review-notes/:type/:id` (and so in
  `coreline review note TYPE ID`), only takes whose review the reader may see; the screen says "Written in compare:
  v002 · v001" and its button reads "Open in compare".
- **Keys while the compare is open:** the annotator's help owns the keyboard; while drawing, its keys come first; A
  toggles drawing, C the notes panel, Shift+H the drawings; then the compare's own keys. Text boxes keep their keys.
- **Phone:** the docked toolbars of the ADR-0042 amendment apply to the compare's annotator too (under the compare's
  bar), so they never cover ✎, the notes button or close.
- **The "?" hint:** nothing to do in Coreline. The host gives no `showHelp`, so the pinned `compare.js` shows neither
  the button nor the hint. The annotator's own `?` (its key sheet) stays: that one exists.

No migration, no new table, no new endpoint.

## Consequences

- A compare note is an ordinary review note of one take: inbox, notifications, notes lists, `.srev`, Sight and the
  phone app all handle it. Replies and states live on that note.
- `compare.ids` in a row name other records by id. Anyone who can read the note's review sees those ids, as they would
  see ids typed into a note; names and files of takes they cannot see are never sent (the note screen filters, and
  the review screen cannot read those reviews).
- Sight's annotator wires one window `resize` listener per host element it is mounted on; the compare makes a new
  overlay each time it opens, so each open leaves one inert listener (it checks `isConnected`). Sight's own page does the
  same. If it matters, Sight would reuse one overlay or drop the listener in `unmount`.
- On a phone the compare's stage is short while the notes panel is open (Sight's layout; listed in STATUS).
