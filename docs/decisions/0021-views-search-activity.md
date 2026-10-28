# ADR-0021: Saved views, global search, and the activity feed

- Status: accepted
- Date: 2026-10-28

## Context

The frontend needs three read-side features from its first screens:

- **saved grid settings**: filter, sort, fields, linked columns, grouping;
- **a search box over everything**;
- **a feed of who changed what.**

The owner also asked that administrators can exclude entity types from global search, so people find only what they work with.

## Decision

### Saved views

- **Storage.** A `saved_views` table holds:
  - entity type;
  - project (null: every project);
  - owner and `shared` flag;
  - name, version;
  - `definition`: `{ filter, sort, fields, columns, groupBy }`.
- **Checking.** The definition is checked against what its author may see when it is saved: filter, sort and field keys, linked column specs (ADR-0020), and the group field. A reader who sees less gets the usual errors when using it, never data beyond their permissions, because the view is just stored query settings.
- **Who sees and edits.**
  - Personal views are visible to their owner only.
  - Shared views are visible to everyone who can see the entity type.
  - Only the owner or an administrator may change or delete a view.
  - `version` guards against overwriting a newer edit.
- **Journal.** Changes are journaled as `_view` events. The delete event keeps the definition, so a deleted view can be recovered from the journal.
- **API:** `GET /api/views?type&project`, `GET/PATCH/DELETE /api/views/:id`, `POST /api/views`. CLI: `cuetrack views`.

### Global search

- `GET /api/search?q&project&types&limit` searches every type that is:
  - visible to the reader;
  - `searchable` (ADR-0019; an admin setting per type);
  - with a display field.
- Every word of `q` must appear in the record's display field, case-insensitively, in any order. Types are queried in parallel, each sorted by its display field.
- Only the display field is searched. That keeps global search fast: a filterable display field has a trigram index. The search filter on a type's own page (the `search` node, ADR-0006 amendment) covers all of the type's text fields.
- CLI: `cuetrack search`.

### Activity feed

- `GET /api/activity?project&type&id&before&limit` returns journal events newest first. Each event carries its actor, its transaction (for undo, ADR-0017), and the record's display value. CLI: `cuetrack activity`.
- **Permissions:**
  - events of types the reader cannot see, or of records they may not see now, are left out;
  - changes are stripped to visible fields;
  - an update that touched only hidden fields is left out entirely.
- System events (`_schema`, `_settings`, `_pipeline`, `_view`) are not part of this feed.
- **Paging.** Events are scanned in batches of 200, up to 10 batches per call. `nextBefore` continues after the last event looked at, so a long run of hidden events cannot stall paging.
- A new index `events (project_id, seq DESC)` serves project feeds.

## Consequences

- Grid state is shareable without copying filters by hand. Shared views stay safe, because they never widen what a reader sees.
- A search over 10 searchable types costs 10 small indexed queries in parallel. Types whose display field is not filterable fall back to a scan; the admin panel should suggest making display fields filterable.
- The feed checks visibility against the records' current state. A record the reader can no longer see takes its history with it, which is the safer choice.
