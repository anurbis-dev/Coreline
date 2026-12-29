# ADR-0123: A frame and frame range on notes

- Status: accepted
- Date: 2026-12-29

## Context

Review notes are written on a version's media in three places: the review screen, the screening (with its dailies note box, ADR-0066, ADR-0113) and the version compare (ADR-0111). What exists today:

- **Notes written in Sight's annotator** (review screen, screening, compare) are review rows. Each one carries the time it was written on (`ctx.t`, seconds), and Sight already draws a mark per note on its timeline, seeks on a click and shows the note's first words on hover. Drawings carry their time and hold too.
- **Their note records** (the mirror, ADR-0042) carry none of that. So a frame cannot be filtered, sorted, exported to CSV, or read by the Python client and the CLI.
- **Dailies notes** are note records written directly. ADR-0113 put the frame into the text (`f123`, "Insert frame"), because notes had no frame field, and left a frame field to a later ADR.

ShotGrid ties annotations to a frame, Frame.io and SyncSketch tie a comment to a frame or a range and show the timecode, and all three put comment marks on the player's timeline. A range ("the flicker from 1012 to 1030") is common in dailies.

Constraints:
- Rule 1: the note type and its fields are data; code may not invent keys for a business entity.
- Rule 2: every write goes through the journal in its transaction. Rule 3: permissions on the server.
- Sight's files are vendored and never edited (ADR-0037).

## Options considered

How the frame is stored:

1. **A built-in column on every record** (like `created_at`). Wrong scope: only notes need it, and built-ins are not data a studio can rename, hide per role or switch off per project.
2. **A new field kind, `frame_range`** (one value `{ in, out }`). One field instead of two, but every generic path learns a new kind: the filter language (in both implementations), SQL compile, CSV, import, grid editors, the formula language, the Python client. "Notes on frames 1001–1050" would need new operators.
3. **Two ordinary whole-number fields of the note type**, `frame` and `frame_end`, named by role in configuration. Chosen. Number fields already work everywhere: filters (`frame >= 1012`), sorting, grouping, CSV, import, bulk edit, the Python client, the CLI, field permissions, per-project switches. A studio can rename them, hide them, or leave them out. A range is `frame`..`frame_end`; a single frame leaves `frame_end` empty.

Which number is stored:

1. **Sight's media frame, from 0** (`round(t × fps)`). Independent of record data, but not the number artists use in a compositing package, so a filter for frame 1012 finds nothing.
2. **The source frame: the reviewed record's start frame plus the media frame.** Chosen. It is the number on the version's frame counter (1001-based in the starter: `version.first_frame`), and the number people type in a filter. With no start frame known it equals Sight's number (start 0), the same as ADR-0113's `f123`.

## Decision

### Schema and configuration

- **The starter template** gets `note.frame` ("Frame") and `note.frame_end` ("Frame end"): number fields, whole numbers, filterable. As with ADR-0067's `note.links`, servers already set up keep their schema; an administrator adds the two fields in the admin panel or imports the template again (`coreline schema import templates/production-schema.json`, which only adds what is missing), and until then nothing changes.
- **`review.noteMirror` names them**, beside the other note roles (ADR-0042):
  - `fields.frame` and `fields.frameEnd` (default `frame` and `frame_end`);
  - `startFrame`: reviewed record type → its number field holding the first frame (default `{ "version": "first_frame" }`).

  A key left out takes its default; `null` turns the role off. A role whose field is missing, or is not a number field, is off: it never makes the mirror inactive, so an existing server without the fields keeps working. `GET /api/review/note-mirror` (`coreline review mirror-config`) reports the resolved roles (`frames`), so the web client never names the keys.
- **Timecode** is shown, never stored: the source frame at the media's frame rate (`file.fps`, measured by the media worker), as `HH:MM:SS:FF`, with the frame. No timecode field kind is used, because the rate belongs to each version's media, not to the note field.

### Writing frames

- **Mirrored notes:** the mirror writes `frame` = start + `round(ctx.t × fps)` when it creates the record and whenever the note's text, author or time changes in the review, in the same transaction and with the same events as the rest of the mirror. `fps` is the reviewed file's; with no rate or no time the frame is empty. Sight's notes have one frame, so `frame_end` stays empty. Like the body, the frame is owned by the review: changing it on a mirrored note is refused (400); move the note in the review.
- **Dailies notes:** the dailies box shows a frame control: the frame (and end) the note is on, with "Set to current frame", "Set end here" and clear. A note started while the player is paused takes the frame on screen; while playing it takes none (a note typed while playing is usually about the shot as a whole). The author can change or clear it any time, and it is saved with the text in the same batch. A frame range must not end before it starts: the box swaps the two.
- **Other notes** (the note composer, the grid, the API, the CLI, the Python client) write the fields like any number fields.

### Reading frames

- **Seek on click.** The frame shown in the dailies box seeks the player there. In the review screen and the compare, Sight's own notes panel already seeks on a click.
- **Timeline marks.** On the review screen and the screening, note records about the item with a frame get a mark on the player's timeline (a band for a range), beside Sight's marks: a click or tap seeks there; hover or focus shows the note's frame, timecode and first words, and a tap shows them for a few seconds. Notes Sight already marks (mirrored notes, on the same frame) are not marked twice. The marks are a live view of the item's notes (deltas, rule 5), read through `/api/query`, so only notes the reader may see are marked.
- **Touch.** Each mark is a press target the full height of the track (44 px on touch screens) and 32 px wide on a coarse pointer. Marks closer than a target's width (on a phone a 10 s clip puts a second of notes 15 px apart) are drawn as one target with a count; each press goes to its next note and the preview says which ("1 of 2 · …"). Ranges keep their own target.
- **Where the marks live.** The video bar is Coreline's own element (`videoBarElement`, `ui/sight-player.js`); Coreline adds its marks to the bar's track beside Sight's `.an-marks` box. Sight's files are not edited. Skipping Sight's frames reads Sight's mark elements (`.an-mk[data-t]`, seconds), guarded by a test in `vendor-sight.test.js`.
- **Compare:** Sight's compare has one shared timeline and draws its annotator's marks there itself; marks for note records in the compare are a follow-up for Sight (a hook for host marks on the shared timeline). Clicking a note in the compare's notes panel already seeks (Sight).

### Permissions and journal

Unchanged. The frame fields are note fields under the note type's role rules (a role that may not see `frame` never gets it on any path). The mirror reads the reviewed record's start frame on the server, inside the review write; the derived frame is a note value like the body derived from the review text.

## Consequences

- Filters, saved views, CSV, the Python client and the CLI see note frames with no new code: they are number fields. `coreline query note --filter '{"field":"frame","op":"gte","value":1012}'` works as for any field.
- A version whose start frame changes later keeps its notes' stored frames; marks then sit where the old numbering put them. Re-mirroring a review (`coreline review mirror`) rewrites mirrored notes' frames; dailies notes keep theirs.
- Existing servers need two fields added by an administrator before notes get frames.
- Frame ranges on Sight's own notes, and note-record marks on the compare's timeline, need Sight changes; both are listed for Sight.

## Amendment (2026-12-29): marks in the version compare (Sight 0.196.0)

Sight 0.196.0 added host marks to the compare's shared timeline: `compare.setHostMarks([{ id, t, tEnd?, label?, lane?, color? }])` (any time, replaces the list) and `host.onHostMark(marks)` after a press has sought there. Marks sit in a band of their own above the track, each a 44 px target, and close ones merge into one button with a count. So the follow-up listed above is done on Coreline's side:

- **One lane per take.** Each layer of the compare (a review asset id, `type/id/field`) gets the same live view of its record's notes with frames as the review screen (`lib/frame-notes.js`, extracted from `components/note-marks.js` so both use one implementation: `/api/query` for the view's ids, deltas through the realtime view, permissions unchanged). `lib/compare-note-marks.js` turns them into host marks on that layer's lane: clip seconds = (frame − the record's first frame) / the file's frame rate, a range as `t`..`tEnd`. The reviewed record's first frame is known; another take's record is read once (one query per type) for it.
- **Following the layers.** compare.js has no "layer added" hook (the "+ Add" menu adds a layer itself), so the set is compared with `session().ids` when the selected layer or the layout changes (`onView`, `onPlaced`: adding a layer re-lays the compare out) and after `onRemove`. A removed layer's view ends; closing the compare ends them all and clears the marks.
- **Not marked twice.** As on the review screen, a single-frame note on a frame where Sight has one of its own notes (its mirrored record) is left out; Sight's frames come from the layer's review rows as last read (`store.rowsNow`), and are re-checked when the selected layer's Sight marks change.
- **A press.** Sight seeks there (paused). Then, for a note on the selected take that mirrors a review note (`GET /api/review-notes/:type/:id`), Coreline opens it in the compare's notes panel (`focusNote`); any other note (a dailies note, or one on another take) shows its frame, timecode and first words in a toast, which also serves touch screens that have no hover title.
