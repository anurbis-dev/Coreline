# ADR-0104: Query field drill-down

- Status: accepted
- Date: 2026-12-26

## Context

A query field (ADR-0070) shows a number computed from linked records: "Open notes", "Tasks", "Bid total". In ShotGrid a click on such a number opens a modal list of the records behind it. The owner wants that list, in a better form: in the entity page's right docked pane (the slot the inspector, the Filters panel and the Gantt share, `buildDetailPane` in `ct-grid.js`), not a modal, so the grid stays usable beside it and the list can be switched row by row.

Constraints:
- **Rule 3.** The list must be the records the reader's own value counts: their row conditions apply, and a field or record they may not see must not be revealed, neither in the list nor by the endpoint's answer.
- **Rule 4.** One filter language: the list's filter is a filter in the shared language, which the server compiles and clients evaluate.
- **Rule 5.** The list is live: records entering or leaving the definition appear and disappear by delta.
- **Rule 6.** No new per-row cost in the grid.

## Options considered

1. **The endpoint returns the records.** Simple, but paging, realtime and the reader's view cache would be a second implementation next to the live views every grid uses.
2. **The client builds the filter from `settings.query`.** No server change, but the client would decide on its own which readers may drill down, and a `latest` field's record could not be found exactly as the server finds it (its ordering, nulls last, ties by id).
3. **The endpoint returns the filter (and, for `latest`, the record); the client feeds the filter to its normal live view.** Paging, realtime and caching come for free, and the permission decision stays on the server.

## Decision

Option 3.

### Endpoint

`GET /api/records/:type/:id/query-fields/:field` (`timeZone` in the query string, as for record reads) answers, as the reader:

```json
{ "field": "open_notes", "source": { "type": "shot", "id": 12 }, "op": "count", "value": 3,
  "type": "note", "via": "links",
  "filter": { "and": [ { "field": "links", "op": "contains", "value": { "type": "shot", "id": 12 } }, { "field": "status", "op": "is", "value": "opn" } ] },
  "latest": null }
```

- **`filter`** is the definition's link condition on the source record (`is` for a single link, `contains` for a multi link, the same shapes as `linkFilter` on the web) and the definition's `filter`, unchanged (relative dates and `me` are resolved when the client's view is compiled, for the same reader, as in the value). Compiled under the reader's row condition on the child type, it selects exactly the records the value is computed from, so the list's length equals a count cell.
- **`latest`**, for `op: "latest"` only: the record the value comes from (`{ type, id }` or null), found by the same SQL expression as the value (`querySql` with `latestId`), so ordering, nulls and ties agree.
- **`value`**: the reader's value of the field, as in a record read.
- **404** when the source record is not one the reader may see (or does not exist, or is in the Trash: the list would be of a record they cannot open), when the field is not a field of the type the reader may see (field permissions, finance fields, ADR-0088), or when the value is unknown to the reader (they may not see the child type, the link, the summarized field, or a field of the definition's filter or sort: ADR-0070 gives them null there). Each answer reveals nothing a record read would not.
- **400** when the field is visible but not a query field.

Records are not projected (no project condition is added): the value counts linked records in every project, so the list does too.

### Web

- **Clickable values.** `fieldView` gets an optional `drill(record, field)` in its context. A query field with `op` other than `latest` (count, sum, average, min, max), with a value, renders as a button; the grid's cells (table, cards, board, list), the inspector and the record page pass `drill`. A value that is itself a link (a url or email) stays a link and opens no drill-down. A `latest` field with a field (a status, a code) is a button too, which opens the record (`latest` from the endpoint); a `latest` record link (ADR-0097) is already a link to the record.
- **The pane is a fourth view of the right slot**, beside the inspector, the Filters panel and the Gantt, and the only one not kept in the page config: it is a transient look, and its close button gives back the view that was there (the config was never changed). Clicking another row's value while it is open switches it in place. Opening the inspector, the Filters panel or the Gantt closes it. Same width as the inspector (`inspectorWidth`), same resizer.
- **On a phone** the list opens in the phone sheet, as the inspector does.
- **On the record page** (no docked slot yet) the list docks at the right of the page on a desktop, the sheet on a phone.
- **The list** (`entity/query-records.js`) is a live view (`views.open`) of the returned filter in the reader's time zone (as the value), sorted by id, eager for the first 100 rows like the record page's linked tabs, with "Show more" in pages of 100. Its header names the field, the source record and the count; rows link to the record (the inspector or the record page as usual), and the type's first columns (the record page's `linkedColumns`) are editable in place through `saveField`. "Open in full" goes to the target type's grid with the filter in the address (`?f=`), so it can be saved as a view; inside a project for a project-scoped type, `/data/:type` for a studio-wide one. A project-scoped type has no grid outside a project, so a list opened from a studio-wide record (a person's tasks on `/data/person`) has no such link; and inside a project the grid adds the project's condition, so linked records of other projects (rare) are in the list but not in the full grid.
- **Honest states** (`docs/ui-states.md`): "Loading…" after 300 ms, an empty state that names the type, an error with Retry (a 404 says the value is not available to the reader).

### CLI (ADR-0012)

`coreline query-field records TYPE ID FIELD [--limit N] [--tz ZONE]`: the endpoint's answer, with `count` (`/api/count` of the filter) and the first `records` of `/api/query`, so `count` can be checked against the value.

## Consequences

- One endpoint call per drill-down; the list then costs what any live view costs. No migration, nothing stored, nothing new in the grid's per-row cost.
- The list's membership follows the server's live view, so a record that starts or stops matching appears or disappears by delta; the source grid's count follows through `columns_stale` (ADR-0070). Both are judged under the same reader, so they agree once settled.
- Known limit, as for query fields: a change of the reader's own permissions (a row condition) reaches an open list at the next view resend.

## Amendment: the source row is marked (2026-12-26, p58)

While the list is docked, the grid marks the record whose value it lists, so it is clear which row the list belongs to once the person picks other rows.

- **State.** The mark is derived, not stored: `drillSource(target, typeKey)` (`lib/query-drill.js`) gives `{ id, field }` from the pane's current target, or null when the target's record is not of the page's type (a list switched to a listed record's own query field) or on a phone (the sheet covers the grid). Every row draw reads it by record id, so the mark follows the record through windowed redraws, scrolling, sorting, grouping and deltas, and disappears with the record when it leaves the view; the pane calls `onShow` when it switches value, and closing it redraws.
- **Look.** A frame, not a fill, with the `accentHighlight` token: the table row gets 2 px lines at top and bottom (on the cells, since pinned cells paint over the row) and the clicked cell a dashed 2 px outline over a light tint; a card gets a 2 px ring and its clicked line a dashed outline; a master-detail list row the same top and bottom lines (with the active row's left stripe when both). The selection stays a fill and the inspected row a left stripe, so the three read apart without relying on colour alone, in every preset. Rows and cards carry `aria-current="true"`.
- No new per-row cost beyond one comparison; no server change.
