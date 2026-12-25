# ADR-0103: Custom pages: linked widgets, context, and the roadmap

- Status: accepted
- Date: 2026-12-25

## Context

The owner asked how Coreline's custom pages compare with ShotGrid's Page Designer, and to improve them where they
are weak. Today there are dashboards (ADR-0074: a 12-column grid of charts, KPI, pivot, burn charts, a saved view's
grid, the workload heatmap and notes) and record page layouts (ADR-0069: header, sections, tabs of linking records).
Against ShotGrid the gaps are, in priority order:

1. **Linked widgets and page context.** In ShotGrid a widget can follow another: choose a shot in a list and a tasks
   list, a chart and a notes list on the same page narrow to that shot (master–detail). A widget on a record's page
   can read "relative to the current record" (on a shot page, this shot's tasks by status).
2. **A grid widget configured in place**: its own type, filter, columns, sort and grouping without saving a view
   first; paging; inline edits as the reader may edit.
3. **Page structure**: tabs inside a dashboard; a dashboard placed in the project bar or the top bar; a default
   dashboard per role.
4. **More widgets**: a web page (an iframe whose URL takes tokens from the context), an activity feed with a filter,
   the fields of a record, a strip of media / versions.

How ShotGrid does slice 1, and what is taken from it:

- *Taken*: a list or chart widget is a master; a detail widget names the master and the link field it is narrowed
  through; a detail page's widgets filter by "the current record". These are the parts studios use daily.
- *Skipped*: the selection is lost on reload and cannot be shared as a link; a detail page is a separate design mode
  per entity type whose pages replace the record page instead of adding to it; a broken link (a master removed or
  hidden) shows a silent empty widget. Here the selection lives in the address, a record dashboard is one more tab of
  the ordinary record page (ADR-0069 orders it like any tab), and every state is said on the card.

Rules that shape this: rule 1 (pages are data, no type is named in code), rule 3 (a follower never shows what its
reader may not see), rule 4 (the narrowing is a filter in the one language), rule 5 (live deltas as today), rule 8
(reading works on a phone), rule 10 (no selection yet is a state with words, not an empty card).

## Options considered

### Where the follower's filter is composed

1. **On the server**: `read-many` (or a new dashboard read) receives the dashboard id and the selection and builds each
   follower's filter from the stored definition.
   - Pros: the client cannot send a different narrowing.
   - Cons: `read-many` is generic today (any read, any body, each through its own route); it would learn dashboards,
     their definitions, reader cuts and the selection format. The widget editor's preview (unsaved widgets) could not
     use it. Nothing is gained for rule 3: a client can already send any filter to `/api/aggregate`.
2. **On the client, in shared code**: a pure function in `packages/shared` (beside `widgetReadBody`) turns a widget, the
   page's selection and the record context into the read body; the web client and the CLI both call it. Chosen.
   - Rule 3 still holds on the server: every read runs through its own route as the reader, so the filter is validated
     against the reader's schema (a path through a hidden field is refused, 400/403) and rows are limited by the
     reader's row rules. A selected id the reader cannot see only narrows: the follower lists records the reader may
     see anyway, and their link value is visible on them already. On top of that, the dashboard a reader receives
     leaves out a follower whose path names a field hidden from them, or whose source was left out, so a shared page
     never shows a card that can only fail.

### How a record page shows a dashboard

1. **A dashboard scope `record`** for a type, placed by its own rules.
   - Cons: a new scope in the table's check constraint (a migration), and a second placement mechanism beside the
     record layouts that already order tabs per project and role.
2. **A record page tab `dashboard:<id>`** in ADR-0069's tab list, with the dashboard declaring the record type it is
   about in its definition (`definition.context`). Chosen.
   - Like the tabs of linking types, a visible dashboard about the type appears as a tab by itself (at the end of the
     default layout); a shared layout (ADR-0069) or the person's own layout orders, keeps or drops it with the key
     `dashboard:<id>`. No migration (the definition is jsonb), no new placement rules, and the dashboard keeps its
     scope (one project, every project, or the studio for studio-wide types), owner, sharing and journal.

## Decision

### Linked widgets (slice 1)

A widget may carry `follow`:

```json
{ "key": "shot_tasks", "display": "bar", "type": "task", "read": "aggregate", "body": { "type": "task", "groupBy": [{ "field": "status" }], "aggregates": [{ "op": "count" }] },
  "follow": { "source": "shots", "path": "entity:shot" } }
```

- **Sources.** A widget is a source when another follows it; nothing else is declared (one flag fewer to keep in step).
  A source is a saved view's grid (`display: "grid"`: a row is selected) or a bar or pie chart with one grouping (a
  segment is selected). One selection per source; choosing it again clears it.
- **`path`**: link fields from the follower's type to the source's type, joined by dots, as in filters (a link that
  may point at several types takes `field:type`), or `""` when both are the same type. Every step but the last is a
  single link; the last may be a multi-link only when the source is a grid (a row is one record).
- **The follower's condition** (`followCondition` in `packages/shared/src/widgets.ts`), and-ed into its read:
  - a row of a grid: `path in [{ type, id }]` (a multi-link: `contains_any`); with `path ""`, `id in [id]`;
  - a segment of a chart: the segment's own condition on the source's type (as a click into the grid builds it: `is`,
    `contains` for lists, `is_null` for "no value", `gte`/`lt` for a date bucket), each field prefixed with `path.`;
    when the source itself follows another widget, the source's own follow condition is and-ed in, prefixed the same
    way, so a chain narrows all the way down. A chart's own filter is not carried over: it is the chart's scope, and
    the follower keeps its own.
  - Which reads take it: `aggregate`, `query`, `count`, `group-counts` (into `body.filter`) and `view` (a new optional
    `filter` of `POST /api/view`, and-ed with the view's own and checked as the reader against the view's type).
- **The selection in the address**: `?sel=<widget key>:<JSON value>` per source (`sel=shots:42`,
  `sel=by_status:"ip"`), kept with `history.replaceState`, so a copied link reopens the same selection. Changing a
  selection clears the selections of the widgets that follow it (directly or down a chain).
- **States on a follower card** (docs/ui-states.md): no selection yet says "Choose a shot in Shots." and reads nothing;
  with a selection the card names it ("Shot: SH010", with a button that clears it) and reads as usual; it keeps live
  refreshes by `aggregates_stale` and grid rows by key, as every widget does.
- **Checked on save** (`checkDefinition` with the saver's access): the source is another widget of the dashboard; the
  source is a grid or a one-grouping bar or pie; the follows form no cycle; the follower has a type and a read that
  takes a filter; the path walks visible link fields of the saver from the follower's type to the source's type;
  otherwise 400. The built-in overview (`ui.overview`) takes no `follow` (it is a setting written by many paths;
  "Copy to a new dashboard" makes it a dashboard).
- **Cut per reader** (`readerDefinition`): a follower whose path the reader cannot see, or whose source is left out
  for them, is left out too (to a fixed point, so chains drop together).

### Record context

- A dashboard may declare `"context": { "type": "shot" }` in its definition: it is a page about one record of that type.
- A widget's `filter` and its read's `body.filter` may hold the value `{ "context": "record" }` (alone, or in a list),
  resolved to the current record: `{ type, id }` on a link field, the id on the built-in `id` field. Resolved on the
  client by the same shared code (`resolveContext`); checked on save with a stand-in record of the context type, so a
  placeholder on a field that cannot link to that type is refused, and a placeholder in a dashboard without a
  context is refused.
- **Where it shows**: on the record page of that type, as the tab `dashboard:<id>` (see above). The dashboards about a
  type that a reader may see come from `GET /api/dashboards?scope=…&context=TYPE` (the record's project, or the
  studio for a studio-wide type). Lists without `context` leave these dashboards out of the project and studio tab
  rows, where they would have no record (the one opened by its address is still drawn, so its owner can lay it out):
  widgets without a placeholder draw as usual, those with one say "Shown on a shot's page."
- Shared layouts accept `dashboard:<id>` tabs by shape; the page drops a tab whose dashboard the reader does not get,
  as it drops a link tab whose type is hidden.

### Editor and CLI

- `widget-editor.js` gains, for a widget with a type: **Follows** (none, or a source widget of the page; cycles and
  unfit displays are not offered) **through** (the link paths from the widget's type to the source's type, up to two
  steps, found from the schema), and, on a dashboard with a context, **This record through** (a link path to the
  context type, written as a top-level `path is { context: record }` condition of the filter and read back from it).
  The dashboard settings dialog gains "Shown on the page of" (none, or a type).
- CLI (ADR-0012): `coreline dashboards show ID --data [--sel KEY:VALUE]... [--record TYPE:ID]` reads with the same
  shared composition; `dashboards list … --context TYPE`.

### The roadmap (slices 2–4, decided briefly)

2. **Grid widget in place**: a widget read `query` with its own `type`, `filter`, `columns` (≤ 12 paths), `sort` and
   one grouping level, edited in the widget editor without a saved view; paging by cursor inside the card; inline
   edits through the record page's cell editors and `/api/batch` with versions, offered only for fields the reader may
   edit (the schema's `editable`). The saved-view grid stays for views shared on purpose.
3. **Page structure**: tabs inside a dashboard as `definition.tabs: [{ key, title, widgets: [keys] }]` (the grid places
   stay per widget); a dashboard pinned to the project bar or the top bar through the existing navigation order
   setting (ADR-0063's project bar, the top bar's list) with the key `dashboard:<id>`; a default dashboard per role as
   a `view_defaults`-like slot table (project, role → dashboard), resolved like ADR-0065. Needs a migration.
4. **More widgets**: `web` (an iframe with `sandbox="allow-scripts allow-same-origin"` only when the host is in the
   studio's allow-list setting `ui.embedHosts`, URL tokens `{record.id}`, `{record.<field>}`, `{project.id}` filled
   from the context and URL-encoded; anything else is not drawn); `activity` with a filter (the feed rules' kinds and
   a type); `fields` (a record's fields as the record page's sections draw them, on record dashboards); `versions` (a
   strip of the latest media of the records a filter matches, through the existing thumbnail columns).

## Consequences

- Master–detail pages and record pages with charts are data: no type is named in code, no migration.
- The narrowing is visible and shareable: it is a filter in the one language, sent by the client, validated by each
  read's route as the reader; a link reopens the selection.
- `read-many` stays generic; the composition is one tested function used by the web client and the CLI.
- A follower adds no request until its source has a selection; a selection change re-reads only the followers.
- Removing or hiding a source drops its followers for that reader instead of showing them unnarrowed.
- A chart segment narrows by its value, not by the chart's own filter; a chart whose filter matters to the follower
  should be repeated in the follower's filter (said in the editor's hint).
