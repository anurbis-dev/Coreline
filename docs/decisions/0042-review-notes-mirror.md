# ADR-0042: Review notes mirrored into note records

- Status: accepted
- Date: 2026-12-01

## Context

Stage R5 of Sight's `docs/PLAN-coreline.md`: "Mirror review notes into Coreline `note` records (inbox, notifications; status mapping incl. `closed`)".

Review notes live in review rows (ADR-0037), outside the data core. So they are not in the inbox, notifications, the notes list, a record's activity, saved views or the filter language. A supervisor's note on a Version reaches the artist only if the artist opens the review screen.

What exists:

- A Sight note is a `kind: "note"` row. Its `data` holds:
  - `text`, `author` (a display name) and `created`;
  - `status`: `open`, `progress` or `done`; missing means open; Sight has no `closed`;
  - `status_at`;
  - `replies`. A reply is `{ id, text, author, created, edited?, deleted? }`. A state event is `{ id, event: <state>, author, created }`.
- The merge (`mergeRows`) takes the content by `edited_at`, the state by `status_at`, and joins replies by id.
- The starter schema's `note` type has `subject`, `body`, `status` (`note_status`: open, in_progress, done, closed), `author`, `about`, `to`, `cc` and `reply_to`. A reply is a note with `reply_to`.
- Notifications are rules over the journal (ADR-0023). `note_to`, `note_cc` and `note_mention` already exist.
- Review capabilities (ADR-0039) decide who may write notes and who may change their state. Note records have their own role rules.

Questions to decide:

- the direction of the mirror;
- the status mapping;
- who is notified;
- deletes and `.srev` merges;
- loops and duplicate events;
- where the link between a review note and its record lives.

## Options considered

### Direction

1. **One-way, review → note.** Simple, and it cannot loop. But the inbox's main action, "mark done", and replying would do nothing in the review, or would have to be refused. Users would then see two disagreeing states.
2. **Fully two-way.** Every note field could be edited in Coreline and sent back. Body edits from two places would need their own merge, and Coreline's record versions are not Sight's stamps.
3. **The review owns the content; state and replies go both ways.** Text, author and anchor are written only from the review. A Coreline user may change the note's status and reply to it. Both turn into review merges with the same stamps the annotator writes.

### Where the link lives

1. **In the review row** (`data.coreline = { type, id }`, like `data.sg` for ShotGrid). This changes FORMAT.md, and adds a merge rule in Sight's `Library.import_annotations` and `review-core.js`. It also breaks for a `.srev` imported into another record, because the link would point at the first record's note.
2. **A server-side table** keyed by (review, row id, reply id). This needs no change in Sight, and the link is per review by construction.

### When the mirror runs

1. **A journal follower**, like the notifier, in its own transactions. Notes would show up slightly later. It would need its own cursor, and a refused note → review change could no longer be refused with the note change itself.
2. **Inside the same transaction** as the review write, and as the note write for the other direction. This follows rule 2 literally: one transaction holds the review rows, the notes and all their events.

## Decision

- **Direction:** option 3. The review owns the note's content; state and replies go both ways.
- **The link:** a server-side mapping table (option 2). No FORMAT.md change, and nothing for Sight to do.
- **When:** in the same transaction (option 1 of the last group).

### Configuration: data, not code (rule 1)

- **One setting, `review.noteMirror`**, in the settings table (ADR-0015). An administrator sets it with `coreline settings set review.noteMirror='{...}'`. It is checked against the schema when saved. The default suits the starter schema:

  ```json
  {
    "enabled": true,
    "type": "note",
    "fields": { "body": "body", "subject": "subject", "status": "status", "author": "author", "replyTo": "reply_to", "to": "to" },
    "anchors": ["about"],
    "states": { "open": "open", "progress": "in_progress", "done": "done" },
    "extraStates": { "closed": "done" },
    "notify": { "version": ["artist"], "task": ["assignees"] },
    "set": {}
  }
  ```

  - `fields` names the note type's fields. `body` and `replyTo` are required, and the others may be null.
  - **The anchor** is the link that hangs the note on the reviewed record. It is the first of `anchors` that can point at the record's type. Otherwise it is the one other single link of the note type that can; this is the web client's `noteAnchor` rule (ADR-0036). With no anchor, notes of that review are not mirrored.
  - `set` holds constant values for new mirrored notes, for example `{ "note_type": "internal" }`, so roles can tell mirrored notes apart.
- **The mirror is inactive** when the setting is off, or the schema lacks the type or its required fields. `coreline review mirror-config` reports why.
- **Per project:** a project that switches the note type off (ADR-0031) gets no mirror, and fields it switches off are not written. The mirror itself has no per-project setting. Recipients come from the reviewed record's own fields, which is where a project's people already are.

### Mapping

| Review note | Note record |
|---|---|
| `data.text` (else the picture captions, else `…`) | `body`; with no author person, the name is put first (`Ann: text`) |
| first line of the text, 120 characters at most | `subject` |
| `data.author` | `author`: the person of the signed-in user, when the row's author is that user's own name. Other names (Sight, a `.srev`) are free text: they never become a person link, since anyone with `write` could otherwise make a note look written by somebody else; the body then starts with the name. |
| `data.status` (missing = `open`) | `status` through `states` |
| the reviewed record | the anchor field, and the note's project |
| a reply without `event` | a reply note: `reply_to` the mirrored note, `body` its text, `subject` `Re: <subject>` |
| a state event (reply with `event`) | not mirrored; it is the status change itself |

### Status mapping, `closed` included

- **Review → note.** Sight's state maps through `states`. A status in `extraStates` is kept while the review's state is the one it stands for: a note `closed` in Coreline stays `closed` while the review says `done`. So `closed` never flips back to `done`.
- **Note → review.** A Coreline status maps to the Sight state that `states` maps to it, or else to `extraStates[status]`. So `closed` becomes `done`. A Coreline status that maps to nothing (a studio's own `on_hold`) changes nothing in the review.
- **A note record's status is rewritten only when the review's state changed**, or when the note is created or restored. A content edit in the review does not reset a status set in Coreline.

### Who is notified

- **New mirrored notes get `to`.** It holds the people in the reviewed record's link fields listed in `notify` for its type: a Version's `artist`, a Task's `assignees`. The existing `note_to` rule then notifies them. `@login` in the text notifies through `note_mention`.
- **The usual notifier rules apply:**
  - the writer is never told about their own note, since the note events carry the review writer as actor;
  - only users who can see the note are told;
  - mutes work.
- **Replies get `to`** = the mirrored note's `to` and its author, minus the reply's author.
- **`to` is set only on create.** Coreline users may edit `to` and `cc` afterwards. The mirror never touches fields it does not own.

### Deletes, revivals, `.srev` merges

- **A deleted review note** (a tombstone, or a row turned into something else) deletes its note record, and the reply notes, softly.
- **A revived note** (the merge brings a row back when content is edited after the delete) restores them.
- **A deleted reply** (`deleted` stamp) deletes its reply note.
- **Merges and imports** (`merge`, `import`, a `.srev` drop) mirror exactly the rows the merge changed. Re-importing the same package changes no row and creates no note. Ids are stable (ADR-0037), so the link table finds the existing notes.
- **An import into another record** is another review, so it gets its own notes.
- **Records:** a deleted reviewed record hides its notes through the anchor's link like any note. The mirror does not delete them.

### Note → review

The write path calls the mirror for batches that touch mirrored notes, in the same transaction:

- **A status change of a mirrored note** becomes a review merge with `status`, `status_at = now` and a state event `{ id, event, author, created }`. This is what the annotator writes. It needs `noteState` on the review (ADR-0039).
- **A new note with `reply_to` pointing at a mirrored note or reply note** becomes a reply in the review row: `{ id: new hex id, text: body, author: the user's name, created: now }`. Its link is recorded first, so the mirror does not create a second note for it. It needs `write`.
- **Changing a field the mirror owns is refused** with 400: `body`, `subject`, `author`, `reply_to`, or the anchor. Deleting or restoring a mirrored note or reply note is also refused, because the review screen is where that happens. Other fields (`to`, `cc`, tags, custom fields) are free.
- **Capabilities.** A user without the capability, or who cannot see the review, gets 403. The whole batch is refused.
- **Bulk edits and undo** go through the same path. Undoing a mirrored note's creation is refused like a delete.

### Loops and duplicate events

- **No loop is possible.** Every mirror write is a diff: it writes only fields whose wanted value differs from what is stored, and only when their source changed.
  - A note → review merge produces a review change. The mirror's pass over that change finds the note already holds the status, so it writes nothing.
  - A reply's link is inserted before the merge, so the mirror finds an existing note and writes nothing.
- **Writes the mirror makes do not trigger the note → review hook.** They go through the internal write function, not `applyBatch`.
- **One lock order: the review, then the note records.** A review write locks the review, then writes notes. A note write first locks the reviews of the mirrored notes it changes (`lockMirroredReviews`, before its operations), so the two cannot deadlock.
- **A state set in Coreline always lands.** Its `status_at` is the later of the server clock and the stored stamp plus one, so a reviewer whose clock ran ahead cannot make the merge drop it.
- **A setting that changes the mirror's type** leaves links made for the old type alone: those rows are not mirrored again, and new review notes get records of the new type.
- **A reply written in Coreline keeps the body its writer typed.** Its link is made by the caller, so the mirror pass does not rewrite it.
- **One transaction holds the review rows, the notes and every event.** The events are written with one `appendEvents` call: the note events, then the `_review` event that caused them (so the review rows carry the write's last seq). Two copies of one change are never journaled apart.

### Storage and journal

- **Migration 0017** creates the link table: `review_note_links (review_id, row_id, reply_id, note_type, note_id)`.
  - The key is `(review_id, row_id, reply_id)`, with `reply_id = ''` for the note itself.
  - `(note_type, note_id)` is unique.
- **New links are journaled** in the `_review` event, as `changes.notes = { "<row>" | "<row>:<reply>": [null, { type, id }] }`. Links are never removed. A deleted note keeps its link, so a revival restores the same record.

### Permissions (rule 3)

- **Note records are governed by the note type's rules**, like any note. Reading a mirrored note needs view on the note, not review `view`.
- **A role can still hide reviews but show notes.** ADR-0039's "a client sees a picture but not the internal notes" holds only if that role also cannot see the mirrored notes. Use `set` (for example `note_type: internal`) and a row condition on the client role. This is called out in docs/API.md. *Superseded by ADR-0110: the server hides the mirrored notes of a review the reader may not view; no role setup is needed.*
- **Writes coming back from notes are checked against review capabilities**, as described above.
- **`GET /api/review-notes/:type/:id`** gives a note's review (type, id, field, row). It needs view on the note and review `view` on the record, and otherwise answers 404. The web client uses it for "Open in review", which opens `/review/:type/:id/:field?note=<row id>` (a reply note: its reply id); the review screen passes that id to the annotator's `focusNote` (Sight 0.152.0).

### API and CLI (ADR-0012)

- `GET /api/review-notes/:type/:id`: the source review of a mirrored note. CLI: `coreline review note TYPE ID`.
- `POST /api/review/:type/:id/:field/mirror`: re-mirrors every note of one review. It creates what is missing and rewrites the owned fields. It is for notes written before the mirror was on, or after the setting changed, and needs review `write`. CLI: `coreline review mirror TYPE ID FIELD`.
- `GET /api/review/note-mirror`: the setting resolved against the schema (active, or why not). CLI: `coreline review mirror-config`.

## Consequences

- **Review notes now work like other notes.** They appear in the inbox, notifications, notes lists, activity, saved views and filters ("open notes per Version", "notes by person"). This answers ADR-0037's consequence about queries over notes.
- **Sight changes nothing.** The link is Coreline's own.
- **A big `.srev` import creates one note per new note**, and notifies the `notify` people once per note. Digests (ADR-0023) would fold these; until then, an import of an old review is loud.
- **Every review write that changes a note costs a few more queries**: the link lookup, plus the note write and its event.
- **Authors other than the writer stay names.** A note from Sight or a `.srev` shows "Name: text" with no author person. A user id in the rows (proposed to Sight in ADR-0037) would let them link.
- **The mirror owns the note's content.** Editing a review note's text in Coreline's note screens is refused; it is done on the review screen.

## Amendment (2026-12-25): drawing toolbars on a phone

A browser check on a phone (iPhone 13, 390 × 844) found that Sight's two drawing toolbars (the tools, then the colour and size of the tool) float over the top of the frame and wrap to four lines there, covering about two-thirds of a 16:9 picture: a first stroke in the middle landed on a toolbar. This held on the studio review screen and on the client review player (ADR-0098, ADR-0099 slice 4b).

Decision: below the annotator's breakpoint (`.an-narrow`, set by Sight on the frame element under its own width, 720 px in both players), Coreline's stylesheet docks the toolbars above the picture, under the frame's bar, as two rows that each scroll sideways, with every control at least 40 px (`max(2.5rem, --ct-touch)`, 44 px on touch). This is the common layout of mobile annotation tools (a docked tool strip that scrolls, outside the content), rather than a floating palette. The picture is never under a toolbar; the stage gives up two rows of height while drawing, and the client's phone frame grows by them so its picture keeps its size. Collapsing the colour row behind a button was not chosen: it needs a control inside Sight's DOM, and the docked rows already leave the whole picture free.

Wider frames, a desktop included, keep Sight's floating toolbars unchanged. Sight's files are not edited (ADR-0037): the rules are in `apps/web/src/styles/app.css` and `client.css`, and lean on Sight's class names (`.an-top`, `.an-bar`, `.an-props`), which a Sight update must keep or the tests in `styles/app-css.test.js` are updated with it. Screenshots: `docs/plans/sight-mobile-toolbars/`.
