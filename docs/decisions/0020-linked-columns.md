# ADR-0020: Columns from linked records

- Status: accepted
- Date: 2026-10-28

## Context

Grids must show fields of other records, as ShotGrid does:

- **up the links** ("linked fields"): a task row shows its shot's sequence's episode code;
- **down the links** ("query fields" and summaries): a shot row shows how many tasks it has, their status breakdown, the sum of bids, or the latest version;
- **pivots**: a shot row has a column for the animation task's status.

In ShotGrid, query fields are slow on big pages, and pivots are a separate concept. Every value must respect permissions (rule 3) and stay current in realtime (rule 5).

## Options considered

1. **Stored computed fields**, kept current by triggers. Fast reads, but every link and child change cascades writes, and the values ignore the reader's permissions: a count includes records the reader may not see.
2. **Columns computed at read time for the page being shown.** One query per path hop and one per summary for the whole page. They are permission-aware by construction, cost nothing on writes, and the grid only needs the visible rows.

## Decision

Option 2. Stored computed fields can be added later where a value must be filterable or sortable.

### Column specs on queries

`POST /api/query` takes `columns`, and each record comes back with `columns: { key: value }`. At most 20 columns per query.

**Path columns:** `{ "path": "sequence.episode.code" }`.

- The same path syntax as filters, including type hints (`entity:shot.code`); single links only.
- The value is that field on the record reached; it is null when a hop is empty or the reader may not see a record on the way.
- The path must be visible to the reader, otherwise the spec is invalid (400).

**Summary columns:** `{ "summary": { type, via, op, field?, filter?, sort? } }`. They summarize the records of `type` whose link `via` (single or multi) points at the row.

- `count`, `count_distinct`;
- `sum`, `avg` for number fields;
- `min`, `max` for numbers, dates, and text;
- `breakdown` gives `{ value: count }` (for example statuses);
- `list` gives distinct values, at most 100;
- `latest` gives `{ id, value }` of the first child by `sort` (default: newest first).

`filter` is any filter, including relative dates and search, so a **pivot** is just a filter: `latest` of task `status` with `{ "field": "step.code", "op": "is", "value": "anim" }`.

**Keys** default to the path or to `type.via:op:field`; give `key` to name a column.

**Permissions.** Child records are read with the same WHERE a query of that type would use: the reader's row conditions, field visibility, and path guards. Counts therefore never include records the reader cannot see.

### Refreshing and realtime

- `POST /api/columns { type, ids, columns }` recomputes columns for some rows, at most 1,000.
- A realtime view subscribed with `columns` receives `{ t: "columns_stale", sub, types?, ids? }` after the delta whenever:
  - a record of a type the columns depend on changes (`types`: the client refreshes its visible rows);
  - or rows of the view itself change (`ids`).
  
  The client then calls `/api/columns` for the rows it shows. Values are not pushed, because they depend on what each reader may see, and a grid shows only a page.

## Consequences

- A page of 100 shots with five summary columns costs about six queries, independent of the number of tasks.
- Columns cannot be used in filters or sorts. Filters already reach up the links through paths. Filtering on a summary needs a stored computed field (later).
- The realtime notice is coarse: a change to any task marks task summaries stale for every view that has them. Clients refresh only visible rows, which keeps this cheap.
