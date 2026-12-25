# ADR-0099: Client feedback: decisions and client threads

- Status: accepted
- Date: 2026-12-25

## Context

ADR-0098 decided the outline of slice 4 of the client review site: a client's decision is a field value written with the client's own access, and client notes are note records with an audience marker. Building it raised questions the outline left open:

- which field and which values a decision writes, and what "who decided" means;
- where a client note's author lives (a client account is not a person, so the note's `author` link cannot hold it);
- whether client notes go through the review note mirror (ADR-0042), as the outline said;
- which clients see which notes when one item is shared with several client groups (two companies on the same playlist);
- how the studio sees client feedback live and replies so that the reply, and only that reply, reaches the client.

## Options considered

### Where client notes are written

1. **Review rows through the note mirror** (ADR-0098's outline). The client would merge Sight rows into the review of the item's file field, and the mirror would make note records. But a review's rows also hold the studio's own internal notes and drawings, so every client read of the review would need row-by-row filtering by audience, and every client merge a check that it touches only its own rows, tombstones included. That is a second permission system inside the merge, on the path a client can reach.
2. **Note records written directly, server-composed** (chosen). The server builds the note from the client's text: the anchor is the item, the audience is `client`, the project is the item's. Note records are already the unit of permissions, realtime, the inbox, notifications and the activity feed, so the studio sees client notes everywhere it sees notes, live, with no new path. A client never reads note records directly: its thread is read for it by the client feedback route.

### Who may read a client note

1. **The audience field alone** (any note with `note_type: client` about a shared item). Simple, but two client groups sharing one item would read each other's notes, and a studio user who sets the field in an ordinary form would publish a note without meaning to.
2. **A thread table plus the audience field** (chosen). `client_notes` lists the notes of client threads: the item, the client group whose thread it is (or none: every group the item is shared with), and the account that wrote it. A client reads a note only when it is listed in a thread of one of its groups (or of every group) **and** its audience field still says `client` **and** it is live and still about the item. Anything else is internal: a note the studio turns internal leaves the thread at once, and a note that never went through the client paths is never shown.

### The decision

1. **A fixed status list.** That is ShotGrid's hardcoded "Approved / Changes requested", which ADR-0098 rejected.
2. **A configured enum or status field with two named values** (chosen): `client.sharing.items[type].decision = { field, approve, changes }`. The starter schema gets `version.client_status` (Approved, Changes requested). Studio automation rules (ADR-0087) turn it into whatever the studio wants, for example "client_status becomes approved → status apr".

## Decision

### Setting

`client.sharing` gains two optional parts, checked for shape when saved and against the schema when read (anything that does not resolve is left out and reported by `GET /api/admin/client-sharing` and `coreline clients sharing`):

```json
{
  "items": { "version": { "fields": [...], "decision": { "field": "client_status", "approve": "approved", "changes": "changes_requested" } } },
  "notes": { "type": "note", "anchor": "about", "body": "body", "subject": "subject", "replyTo": "reply_to", "audience": "note_type", "client": "client" }
}
```

- `decision.field` must be a stored `enum` or `status` field of the item type, and both values must be its values.
- `notes.anchor` must be a link of the note type to every item type; `body` a text field; `subject` a text field or null; `replyTo` a link of the note type to itself or null; `audience` an enum field that has the value `client`.

### Decisions

- `PUT /api/client/items/:type/:id/decision { decision: "approve" | "changes", comment? }`. The item must be in a container shared with the client now, else 404 (whether or not it exists).
- The write goes through `applyBatch` with `clientFeedbackAccess` (`clients/access.ts`): the client's own access plus edit of that one field on that one record, and, with a comment, creating one note with the configured fields. The server composes the operations; the body names neither a field nor a value.
- The batch is journaled with the client as actor and `source: "client"`, so automation rules run in the same transaction, and the activity feed, webhooks and field history show the client's change.
- **Who decided** is the latest journal event that changed the field. A client sees the name of a member of its own groups (or "You"), "Studio" for a studio user or a rule, and "another reviewer" for a client of another group. The studio sees every name.
- The latest decision counts and can be changed at any time. The value is one field, so all groups sharing the item see the same decision (ADR-0098: one decision per item; per-reviewer history is the journal).

### Client threads

- **Migration 0043** adds `client_notes (note_type, note_id, item_type, item_id, group_id, author_id, created_at)`. `group_id` has no foreign key on purpose: a deleted group's id never returns, so its thread stays closed to everyone (SET NULL would open it to every group).
- **A client note** (`POST /api/client/items/:type/:id/notes { text, replyTo? }`) is a note record with the anchor, body, subject (first line, 120 characters), audience `client`, project and, for a reply, `reply_to`. It is written with the client's feedback access, and its `client_notes` row in the same transaction, journaled as a `_client_note` event right after the batch's events. A new note joins the thread of the client's lowest-id group that shares the item; a reply joins the replied note's thread, and the replied note must be one the client sees.
- **What a client reads** (`GET /api/client/items/:type/:id/feedback`): `{ decision, notes }`, notes in order with `{ id, text, createdAt, replyTo, author }`, where `author` is `{ name, you }` for a client and `{ studio: true }` for the studio. No person, no studio user name, no internal note.
- **The studio** reads `GET /api/client-feedback/:type/:id` with its own access (a note it may not see is left out; the decision only when it may see the field): the groups the item is shared with, the decision with who and when, and every client thread note with its author (`client: true` for a client) and group. `POST /api/client-feedback/:type/:id/replies { text, replyTo?, group? }` writes a client-visible note with the studio user's own rights: in the replied note's thread, or new for one group the item is shared with, or for every group (`group` null). It is the only studio path into a client thread, so choosing it is choosing "visible to the client"; any other note is internal.
- **Allowlist.** All client routes are under `/api/client/`, which ADR-0098's allowlist already admits; nothing is added. The studio routes are under `/api/client-feedback/` and answer 403 `client_account` to a client session.

### Studio screen

- A "Client feedback" panel on a record's page (`components/client-feedback-panel.js`), shown when the record is shared with a client group or has client feedback: the decision with who and when, the threads with a "From client" chip on client notes, "Reply to the client" per thread and "Write to the client" (for all groups or one). The reply box says "Visible to the client" and points to the ordinary notes for internal ones.
- Live: the record page already watches the record and the notes about it (rule 5). When either changes it tells the panel, which reads the feedback again (one read per burst of changes).

### Client screen

- The player's side panel (`components/client/ct-client-feedback.js`): "Your decision" with the current value, who and when, Approve and Request changes (each opens an optional comment and a confirm button), and Notes with threads, Reply and a new note box. Waiting, a load error with Retry, an empty thread, and send errors that keep the typed text (server error, no connection, no longer shared) follow docs/ui-states.md.
- The client has no live channel yet (ADR-0098 slice 5): it sees studio replies when it opens or reloads the item.

### CLI (ADR-0012)

`coreline client-feedback list TYPE ID` (per item of a shared container: decision and client notes), `show TYPE ID`, `reply TYPE ID --text T [--reply-to NOTE_ID] [--group GROUP_ID]`.

## Not in this decision (next slice)

- **Annotations.** Drawing on the frame with Sight's annotator needs a client review store over `/api/client/...` routes. The plan: the annotator runs over an in-memory store per item; saving a drawn note flattens the frame and drawing into a picture stored as the client note's attachment file (the note type's `attachment` field, configured as `notes.attachment`), read through the same thread rules. The client never reads or merges the item's review rows, which hold the studio's internal notes.
- **3D items** still say they cannot be played on the review site.
- **Realtime for clients** (ADR-0098 slice 5).

## Consequences

- A client note is an ordinary note record to the studio: it is in the inbox, the notes lists, the activity stream (as a note without an author person), notification rules and saved views, and studio roles govern who reads it.
- Turning a note's audience to internal hides it from clients at once; turning an internal note to `client` publishes nothing.
- One `client_notes` query and one note query per feedback read; fine for the size of a client thread.
