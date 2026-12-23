# ADR-0079: Activity feed rules per entity type

- Status: accepted
- Date: 2026-12-22

## Context

A record page's activity tab (ADR-0021, ADR-0062) shows every journal event of the record and of the records under it,
plus its notes. On a shot that is every task edit, every date nudge a Gantt move caused in waiting tasks, every
thumbnail replaced, every `updated_at`. The events that matter (a new version, a status change, a reassignment) drown.

The owner asked for feed settings per entity type, like Jira's and Linear's activity settings, in two layers:

1. **Administrator rules per entity type**, a studio default with an optional per-project override (as ADR-0031):
   which event kinds show (notes, record created, status changes, field changes of chosen fields) and which events of
   related records show, per related type. Noise is hidden by default.
2. **A personal quick filter** in the feed header: a "Show" menu with checkboxes, remembered per person.

Constraints: filtering happens on the server, in the query, so a page of 40 holds 40 relevant events and paging
works; permissions stay as they are (a hidden field never leaks); hidden events stay in the journal, so the admin
Journal (ADR-0017 audit) and undo are unaffected; rule changes are journaled in the same transaction (rule 2).

## Options considered

1. **Filter on the client.** Simple, but a page of 40 might hold 3 relevant events, paging breaks, and the client
   would receive events it then hides. Rejected (the owner's constraint).
2. **A new metadata table for rules.** Fits "schema is data", but rules are small, studio-wide configuration edited
   as a whole, exactly what the settings store (ADR-0015) already holds with journaling, defaults, and per-project
   overrides (`ui.overview.projects`, ADR-0063). A table would duplicate that.
3. **A setting `activity.feeds` with per-project entries, applied in the feed's SQL.** Chosen.

To recognise noise that is not a field (Gantt dependents shifted by a move):

1. **Guess from the shape of a transaction** (many updates touching only dates). Fragile: a bulk date edit by hand
   looks the same.
2. **A `source` column on events**, written by the code path that knows why it writes. Chosen. `ALTER TABLE ... ADD
   COLUMN` without a default does not rewrite the table, and old events keep `NULL` (a plain change).

## Decision

### Data model

**Setting `activity.feeds`** (ADR-0015 settings, journaled as `_settings`, administrators edit):

```json
{
  "types": { "<type>": FeedRule },
  "projects": { "<project id>": { "<type>": FeedRule } }
}
```

A project entry replaces the studio rule of that type in that project, whole (no merging of halves, so what an
administrator sees in the editor is what applies). A type without a rule gets the **built-in default rule**.

```json
FeedRule = {
  "notes": true,            // the record's notes, and events of note records about it
  "lifecycle": true,        // the record was created, deleted, restored, purged
  "statuses": true,         // changes of its status fields
  "fields": "all" | ["assignees", "start", "due"],   // other field changes shown
  "cascades": false,        // changes another change caused (a Gantt move shifting waiting tasks)
  "related": {              // events of records linking to it (ADR-0062), per type
    "<type>": { "lifecycle": bool, "statuses": bool, "fields": "all" | [keys], "cascades": bool },
    "*": { ... }            // every related type not listed; without "*", unlisted types are hidden
  }
}
```

- **Built-in default rule**: notes, lifecycle, statuses, `fields: "all"`, no cascades, and
  `related: { "*": { lifecycle, statuses } }`: a new version or a task's status change shows on a shot, a task edit
  does not.
- **Noise is never "all"**: `fields: "all"` means every field except built-in ones (`id`, `created_at`, `updated_at`,
  `project`), computed fields, and fields the type's thumbnail comes from (ADR-0028). A listed field shows even when
  it is a thumbnail field; built-in and computed fields cannot be listed. Status fields (type `status`) belong to
  `statuses`, never to `fields`.
- **The notes type** is the studio's note type (`review.noteMirror.type`, ADR-0042, `note` by default). `notes`
  governs its events in a feed, and the client's notes list. The notes type cannot be a `related` key.
- **Thumbnail and preview regeneration** write no record events (only `_file_job` system events, never in feeds);
  a replaced thumbnail is a thumbnail-field change and falls under the noise rule above.
- **Unknown keys** (a type or field deleted since) are ignored when the rule is read; a rule is checked against the
  schema when it is saved.

**Events get `source text NULL`** (migration 0033). The batch write path sets `cascade` on the events of the
operations a plan added (`applyBatch` `plan`, ADR-0071: the tasks a Gantt move shifts). The moved task's own change
keeps `NULL`, so the person who dragged a bar is seen; the dozens of dependents that followed are noise by default
(`cascades: false`). Other sources can be added the same way (an import, a template application); readers treat an
unknown source as a plain change.

### API

- `GET /api/activity` gains:
  - `feed=true`: apply the feed rules. Without it the endpoint answers as before (ADR-0068 field history, the CLI's
    journal reading), so nothing that reads history loses events.
  - `show=notes,statuses,changes`: the reader's quick filter, a subset; default all three. `changes` is lifecycle
    and other field changes. Applies only with `feed=true`.
  - The answer carries `notes: boolean` with `feed=true`: whether the notes list shows (rule and `show` together), so
    the client hides it without knowing the rules.
- Which rule applies: for a record feed (`type` and `id`), the record's type and project; its own events use the
  rule's own part, related events `related[type]` (or `"*"`). For a project or type feed (overview widgets), each
  event's own type's rule, own part, in that project.
- Filtering is SQL: per (type, own or related) the rule becomes `op IN (lifecycle ops) OR (op = 'update' AND changes
  ?| shown keys)`, and `source IS DISTINCT FROM 'cascade'` unless cascades show. The returned changes are cut to the
  shown keys after the visibility cut (rule 3 unchanged: an event is matched on its keys but a key the reader may not
  see is removed, and an update left without keys is dropped).
- **Bounded scans** (amends ADR-0021's paging):
  - A record feed reads each listed record's newest events backwards through the `(entity_type, entity_id, seq)`
    index, a batch (200) per record, with the rule condition in that scan, then merges them. A record with a long
    history costs a batch, not its whole history, and a rule that matches rarely costs one pass.
  - A project or type feed looks, per batch, at a window of at most 2000 journal rows and returns up to 200 matches;
    `nextBefore` continues after the window. With 10 batches a call looks at most at 20,000 events, so a rule that
    matches rarely answers quickly with fewer events and a cursor, never a long scan.
- `GET /api/activity/feeds` (administrators): the setting, the built-in default rule, and the noise fields per type.
  `PUT /api/activity/feeds/:type` with `{ rule: FeedRule | null, project?: id }`: sets or removes one entry under the
  settings lock (as `setProjectOverview`), so two administrators editing two types both keep their changes. Journaled
  as a `_settings` event in the same transaction. `PATCH /api/settings` also accepts `activity.feeds`, checked against
  the schema the same way.
- The overview's `activity` read (ADR-0062) passes `feed=true`.
- **CLI** (ADR-0012): `coreline feeds show [--type T] [--project ID]`, `coreline feeds set T --rule JSON|FILE
  [--project ID]`, `coreline feeds reset T [--project ID]`; `coreline activity --feed [--show ...]`.

### Personal quick filter

The feed header gets a "Show" menu with three checkboxes: Notes, Status changes, Other changes. All on by default;
the choice is kept per person in personal storage (ADR-0034), one choice for every feed, so the feed looks the same
on every record. The owner's request listed "Notes only / Statuses / All changes"; three independent checkboxes cover
those and their combinations (statuses and notes, without edits) with the same menu. No chips (owner rule).

### Starter setup

The starter (ADR-0044) writes rules for its production types: a shot, asset, sequence and episode show their own
changes, their tasks' lifecycle, status and assignee changes, versions' and published files' lifecycle and status,
and nothing else from below; a task shows its versions' and time logs' lifecycle and status.

## Consequences

- Feeds show the events that matter; an administrator tunes them per type and per project, a person narrows further.
- Hidden events stay in the journal: the admin Journal, undo, field history and realtime are untouched.
- A page may hold fewer than `limit` events when rules match rarely; the cursor continues and the client loads more.
- The migration adds a nullable column to `events` (no rewrite); no new index is needed. Measured on a 1M-event
  journal (`docs/benchmarks/2026-12-22-activity-feed-rules.md`): a record page with 100,000 events under it went from
  156 ms p50 on main to 8.5 ms (the per-record batch above), 13 ms with the starter rule; a project feed stays under
  8 ms p95 with rules.
- A new write path that causes changes as a side effect should tag them (`source`), or they show as plain changes.
