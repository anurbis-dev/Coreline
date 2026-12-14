# ADR-0062: Project overview, related records, and inbox filters

- Status: accepted
- Date: 2026-12-08

## Context

Stages 7 to 9 of `docs/plans/shotgrid-parity.md` need these from the server:

- **Project overview (B1, stage 7).** It is a fixed page whose widgets are switched on and ordered as data: progress by step, shots and assets by status, overdue and due-this-week tasks, the latest versions, open notes, activity, and the team. Each widget is a saved view plus a display, and it opens the grid with its filter on click. The data already has endpoints: `/api/aggregate`, `/api/group-counts`, `/api/query`, `/api/activity`, and the project members. What is missing:
  - the widget list as data;
  - a way to load seven widgets without seven round trips. On a phone over a slow link, round trips dominate the load time.
- **Record page (A3, stage 8).** A shot's activity should also show the events of its tasks, versions and notes. A note about a version should also show on the version's shot and task. Today `/api/activity?type=&id=` returns only the record's own events, and nothing finds the records that link to a record.
- **My Tasks and Inbox (A4, stage 9).**
  - My Tasks needs nothing new. Its groups are relative-date filters, the entity's thumbnail is a column (ADR-0028), and time logs came with ADR-0059.
  - The Inbox filters Mentions / To me / Following / All. Notifications carry `reasons` (rule keys or `follow`), but the list cannot be filtered by them.
  - Note bodies and projects are already in a notification. Thumbnails come from `/api/columns`.

## Options considered

1. **One endpoint per widget kind** (`/api/overview/progress`, ...). These duplicate the existing reads and fix the widget kinds in code.
2. **A generic multi-read**: `POST /api/read-many` runs up to 20 existing reads in one request, each with the same validation and permissions as its own route. The widget list is a setting whose widgets name a read and a display. New widget kinds need no server change.
3. For related records:
   - **(a) A new filter value** "links to a record, transitively" in the filter language. This needs the shared JS and SQL implementations and test cases (rule 4), and it is hard to bound.
   - **(b) A related-records read** that walks the links into a record, under the reader's permissions and with a cap. Activity can include the events of those records. The notes roll-up is then a normal `/api/query` with `in` over the related records.

## Decision

Option 2 for the overview, and 3(b) for related records.

### `POST /api/read-many`

`{ "project"?: 7, "timeZone"?: "Europe/Berlin", "requests": [{ "key": "steps", "read": "aggregate", "body": { ... } }, ...] }`:

- At most 20 requests, with unique keys.
- `read` is one of `query`, `count`, `aggregate`, `group-counts`, `columns`, `activity`, `members`.
  - `activity` takes its query parameters as the body: `project`, `type`, `id`, `related`, `before`, `limit`.
  - `members` takes `{ project }`.
- Every request runs through the existing route in the same process, as the same user: same validation, permissions, limits and errors. The answer is `{ "results": { "<key>": { "status": 200, "body": ... } } }`.
- One failing request does not fail the others. Requests run in parallel, at most 4 at a time.
- With `project`, the server limits each read to that project:
  - activity and members get it as their parameter;
  - a read on a project-scoped type gets `project is <id>` added to its filter with `and`;
  - studio-wide types and `columns` stay as they are.
- With `timeZone`, reads that count relative dates use that zone unless their body names one.
- Clients and the CLI do not repeat this logic.

### The overview as data: `ui.overview`

A public setting (ADR-0015), edited by administrators:

```json
{ "widgets": [ { "key": "steps", "title": "Progress by step", "display": "progress", "type": "task",
                  "filter": null, "read": "aggregate", "body": { "groupBy": [{ "field": "step" }], "aggregates": [{ "field": "status", "op": "breakdown" }] } } ],
  "projects": { "<project id>": { "widgets": [ ... ] } } }
```

- A widget may have a `titleKey` instead of a `title`: a key of the client's string table (rule 7). The starter's widgets use `overview.widget.<key>`.
- A widget has a `key` and a `display`: `progress`, `breakdown`, `list`, `strip`, `activity`, `team`, or a key the client may add later, which the client skips when it does not know it. It also has the `read` and `body` it loads, an optional `type` and `filter` (what a click opens in the grid), and an optional `title`, shown untranslated: an administrator's text, like a view name.
- The client loads a project's widgets with one `read-many` that carries `project` and the viewer's `timeZone`.
- `projects` overrides the list for one project. Without an override a project uses `widgets`.
- At most 20 widgets per list. The shape is checked when saved, and type keys are not checked against the schema, like `ui.projectNav`.
- A reader gets only the widgets whose types and field paths they may see: filters, sorts, groupings, aggregates and column specs, each walked by its known shape. A body key the server does not know hides the widget. A reader also gets only the overrides of projects they may see. A hidden type, field or project is never named (rule 3).
- The starter setup fills a default list for the starter schema: progress by step, shots by status, assets by status, overdue tasks, tasks due this week, latest versions, open notes, activity, and the team. An existing server sets it with `coreline settings set`.

### Related records: `POST /api/related`

`{ type, id, depth?: 1 | 2, types?: [type keys] }` → `{ records: [{ type, id }], truncated }`.

- These are the records that link to the record through any `entity` or `multi_entity` field (depth 1), and the records that link to those (depth 2, the default). For a shot: its tasks and versions, and the notes about them.
- The built-in project link is not followed, and neither are links between records of one type (task dependencies, note replies). Otherwise a shot would reach other shots' tasks through dependencies, and a project would reach everything.
- Only records the reader may see, through fields they may see; the walk does not pass through hidden records. Only ids are read, one query per link field and level.
- `types` limits the answer, but not the walk.
- At most 2,000 records. `truncated` says when the cap was reached.

`GET /api/activity?type=&id=&related=true` returns the record's own events and the events of its related records, newest first. It uses the same walk and the same permissions, and deleted records count, so a deleted version's history and a deleted shot's own page stay readable. The cap applies to the walk, and the feed says `truncated` when it was reached. The events are read with a join on the listed records, so the journal's (type, id, seq) index is used.

The notes roll-up is client-side: related records with `types: ["note"]`, or a `/api/query` on notes with `in` over the related records' links. No copy is stored (as with thumbnails, ADR-0028).

### Project-scoped change notices

A subscription's `aggregates` (ADR-0048) may name a project: `{ "paths"?: [...], "project": 7 }`. Then `aggregates_stale` is sent only for changes of records in that project, of records moved out of it (an update's old project), or of records of no project (studio-wide types such as steps, whose names a widget shows). The overview watches its types with it, and so does the record page for the types that link to the record, so work in other projects refreshes neither. The rest of the notice is unchanged: the reader's permissions, at most one per second per view.

### The record page

- From 900 px wide (the element's own width, so the Inbox and My Tasks panes follow), the fields sit in a panel beside the tabs.
- The Activity tab asks `activity?related=true`. Each rolled-up item is headed by the record it is about.
- Notes are a live view whose filter takes in the related records the notes can point at. A note on a version shows on its shot and task.
- A new linking record, such as a version made later, widens the list through the project-scoped notices above.

### Inbox filters

`GET /api/notifications?reason=mention|direct|following`:

- `mention` keeps notifications from `mention` rules.
- `direct` keeps those from `link_added` rules (assigned, addressed, copied).
- `following` keeps `follow` and `watch_field`.
- No `reason`, or an empty one, returns all. A notification with several reasons matches each of them.
- The notifier stores each notification's categories when it writes it (migration 0025, `notifications.categories`, with a partial index per category). Changing or deleting a rule later does not move old notifications between filters. The migration fills older notifications from the rules as they are then.
- The rule key `follow` is reserved, because it is the reason of followed records.

### CLI (ADR-0012)

- `coreline read-many FILE|-`.
- `coreline overview PROJECT`: the project's widgets with their loaded data.
- `coreline related TYPE ID [--depth 1|2] [--types a,b]`.
- `coreline activity ... --related`.
- `coreline notifications --reason mention|direct|following`.

## Consequences

- The overview loads in one round trip, and new widget displays need no server change.
- The multi-read reuses every route's checks, so it adds no permission path of its own.
- Related records cost one query per link field per level. The cap bounds the walk for a record with very many links. A shot with thousands of versions shows the first 2,000 related records.
- Project-level overview overrides live in a studio setting, not on the project record. Rule 1 is kept: the widget list is data, and no entity type is named in code.
