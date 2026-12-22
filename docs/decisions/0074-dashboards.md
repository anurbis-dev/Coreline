# ADR-0074: Dashboards and widgets

- Status: accepted
- Date: 2026-12-22

## Context

ShotGrid lets a studio build its own pages of charts and lists. Coreline has one such page today: the project overview (ADR-0062), whose widgets are data (`ui.overview`, one read and one display each), loaded with one `read-many`, filtered per reader, clickable into the grid, refreshed by `aggregates_stale`. Stage 11 added bar, pie and line charts to it (ADR-0063). What is missing:

- **More pages than one.** A producer wants a "Delivery" page, a supervisor a "Lighting" page, a studio head a page across projects. Some are personal, some shared with the team or with one role.
- **A layout.** The overview is a flowing list of cards of one size. A dashboard needs widgets of different sizes placed on a grid, moved and resized by dragging.
- **More widget kinds and settings**: a KPI number with its change over a period; stacked or grouped bars by a second field; a donut; lines and areas over time, burn-up and burn-down included; a pivot table; a saved view's grid; the people workload heatmap; a text note. Per widget: up to two groupings with date buckets, a measure (count, sum, average, minimum, maximum), a filter in the one filter language, sort, top N with "Others", stacked or grouped, percent, labels and legend, colours.
- **An editor** with a live preview, and a click from a segment to the grid filtered to it.

Rules that shape this: rule 1 (the pages are data), rule 2 (every change is journaled), rule 3 (a widget aggregates as its reader and never names a field or row the reader cannot see), rule 4 (filters are the one language), rule 5 (live refresh by notices, no polling), rule 6 (a 12-widget page on a 100k-task project is measured), rule 8 (phones).

## Options considered

Storage of the pages:

1. **More settings keys** (`ui.dashboards`), like `ui.overview`. Settings are studio-wide, administrator-edited and one row per key: personal pages, owners and per-page versions would all be squeezed into one JSON value that every save rewrites under one lock.
2. **A table of dashboards**, one row per page, owned like saved views (ADR-0021), with a version per row, a scope, sharing and roles. Chosen.

The existing overview:

1. **Convert `ui.overview` into dashboard rows** with a one-off data migration. The overview has studio-wide and per-project lists, it is filled by the starter setup and copied by project templates (ADR-0063), and the CLI and `PUT /projects/:id/overview` write it. Converting it moves all of that at once, on real data, for no gain to the reader.
2. **Keep `ui.overview` as the built-in "Overview" dashboard.** It shares the widget shape, the reader check, the renderer and the grid layout with stored dashboards; its widgets gain the same optional `grid` position, so it is laid out and resized in the same editor and saved through its existing route. Chosen. It stays the page every project member sees first; stored dashboards are tabs beside it. "Copy to a new dashboard" turns it into a stored page. Folding it into the table later stays possible, since both hold the same widget list.

Layout:

1. **Masonry or flowing cards** (today). Simple, but nothing can be placed.
2. **A 12-column grid** with integer positions and sizes (x, y, w, h). The client packs widgets upwards after a move, and on a phone it stacks them in reading order (by y, then x). Chosen: positions survive any screen width, and the stored shape is small.

## Decision

### Table `dashboards` (migration 0030)

```sql
CREATE TABLE dashboards (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scope       text   NOT NULL CHECK (scope IN ('project', 'studio')),
  project_id  bigint,            -- scope 'project': one project, or null for every project
  owner_id    bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  visibility  text   NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared', 'roles')),
  name        text   NOT NULL,
  definition  jsonb  NOT NULL,   -- { widgets: [...] }
  version     integer NOT NULL DEFAULT 1,
  created_at, updated_at timestamptz
);
CREATE TABLE dashboard_roles (dashboard_id → dashboards ON DELETE CASCADE, role_id → roles ON DELETE CASCADE, PRIMARY KEY (both));
```

- **Scope.** A project dashboard is a tab of a project, of one project (`project_id`) or of every project (null, a studio's template page). A studio dashboard is a page of its own (`/dashboards`), whose reads run across every project the reader may see.
- **Who sees a dashboard**: its owner always. With visibility `shared`, everyone; with `roles`, the holders of one of its roles (studio-wide, or in the dashboard's project; directly or through a group; the same rule as default views, ADR-0065). A project dashboard of one project also needs that project to be visible to the reader. Administrators see every dashboard that is not private, and any one by its id, to manage it.
- **Who changes one**: its owner or an administrator, as for saved views. `version` guards against overwriting a newer save (409).
- **Limits**: 20 widgets per dashboard (one `read-many` loads them all), 200 dashboards per person, a definition of at most 64 KB.
- **Journal**: every create, update and delete writes an `_dashboard` event in the same transaction (rule 2): name, scope, project, visibility and roles before and after, and the definition when it changed. Undo does not apply to it, as for saved views.

### Widgets

A dashboard's widget has the overview's shape (ADR-0062, ADR-0063) plus two optional keys, and the overview's widgets may carry them too:

```json
{ "key": "shots_by_status", "display": "bar", "title": "Shots by status", "type": "shot", "filter": null,
  "read": "aggregate", "body": { "type": "shot", "groupBy": [{ "field": "status" }], "aggregates": [{ "op": "count" }] },
  "grid": { "x": 0, "y": 0, "w": 4, "h": 3 },
  "options": { "stacked": true, "percent": false, "labels": true, "legend": true, "top": 10, "others": true, "sort": "value_desc", "colors": { "ip": "#3b82f6" } } }
```

- `grid`: integers, `x` 0–11, `w` 1–12, `x + w` ≤ 12, `y` 0–999 (20 widgets of 12 rows fit), `h` 1–12 (a row is about 5 rem). A widget without `grid` is placed by the client after the placed ones, 4 columns wide.
- `options`: how the answer is drawn, never what is read, so they need no reader check beyond their own shape: `stacked`, `percent`, `labels`, `legend`, `top` (1–50) with `others`, `sort` (`value_desc`, `value_asc`, `label`, `order`: the field's own order), `colors` (value key → `#rrggbb`, at most 50), `cumulative`, `area`, `compare` for a KPI, and `text` for a note (at most 4,000 characters, plain text, drawn as text, never as HTML). Unknown option keys are refused when saved.
- **The displays** (the existing ones keep their meaning):

| display | read | shape |
|---|---|---|
| `progress`, `breakdown`, `list`, `strip`, `activity`, `team` | as today | ADR-0062 |
| `bar`, `pie` | `aggregate` | one or two groupings; the measure is the first aggregate: `count`, or `sum` / `avg` / `min` / `max` of a number field (a pie: count or sum) |
| `line` | `aggregate` | the first grouping a date bucket, an optional second grouping as series; `cumulative` and `area` options |
| `kpi` | `aggregate` | no grouping, or one date bucket for the change over the period (`compare`: this period against the previous one) |
| `pivot` | `aggregate` | two groupings: rows and columns, the measure in the cells, totals |
| `burnup`, `burndown` | `aggregate` | the first grouping a date bucket of a "done on" field; two aggregates: the scope count and a `percent` or count of done records (see below) |
| `grid` | `view` (new read) | the rows of a saved view the reader may use |
| `workload` | `workload` (new read) | the people heatmap of ADR-0064 |
| `note` | none (`read: "none"`) | the `text` option only |

  `donut` is `pie` with the `options.donut` flag; "stacked or grouped bars by a second field" is `bar` with two groupings and `options.stacked`. Charts are checked by shape when saved (ADR-0063's check, widened to these).
- **Burn-up and burn-down** are counted from the records' own fields, not from the journal: the scope is the records the widget's filter matches, done is the records matching the widget's "done" condition (a filter in the one language, such as status is one of the final statuses), counted by the bucket of a date field the studio keeps for it (a delivery or completion date). Burn-up draws the scope and the cumulative done; burn-down draws scope minus cumulative done. History from the journal (what was done on a given day, whatever the record says now) needs journal aggregates and stays out.
- **Measures over two groupings and date buckets** are what `/api/aggregate` already computes (ADR-0048); top N, "Others", sort and percent are worked out on the client from the groups (at most 1,000 per level), so they need no server change.
- **Colours**: a status or choice value's own colour first, then the validated series slots (`--ct-series-1..8`), and `options.colors` overrides per value key.

### Reads for a widget

- `read-many` and widgets gain two reads, each a route of its own that the multi-read runs as the same user (ADR-0062):
  - `view`: `{ view, limit? }` runs a saved view the reader may see and use (`fits`, ADR-0021) through `/api/query` with the view's filter, sort and own fields, at most 50 rows. A view the reader cannot see answers 404, one that does not fit them 403; the widget shows that, not the rows.
  - `workload`: the body of the workload grid (ADR-0064), with its own permission check.
- `note` reads nothing (`read: "none"`), and is not sent in `read-many`.
- **Rule 3, per reader.** A widget naming a type, field, filter, grouping, sort or column the reader may not see is left out of the dashboard they get, exactly as the overview does (`widgetVisible`): a shared page shows each reader the widgets their access allows, with their own counts. The aggregate runs as the reader, so hidden records are never counted. A grid widget's saved view is checked when its rows are read.

### API

- `GET /api/dashboards?scope=project&project=7` and `?scope=studio`: the dashboards the reader may see there (own and shared, the project's and every project's), without definitions.
- `GET /api/dashboards/:id`: one dashboard with its widgets as the reader may see them, and `editable`.
- `POST /api/dashboards { scope, project?, name, visibility?, roles?: [role key], definition }`, `PATCH /api/dashboards/:id { name?, visibility?, roles?, project?, definition?, version? }`, `DELETE /api/dashboards/:id`.
- The overview keeps `PUT /projects/:id/overview`; its widgets now accept `grid` and `options`.
- **CLI (ADR-0012)**: `coreline dashboards list [--project ID | --studio]`, `dashboards show ID [--data]` (with `--data`, every widget's answer in one `read-many`), `dashboards create --name N [--project ID | --all-projects | --studio] [--shared | --role KEY...] FILE|-`, `dashboards update ID [--name N] [--shared | --private | --role KEY...] [FILE|-]`, `dashboards delete ID`.

### Web

- **Project page**: the project bar's first tab is "Dashboards" when the overview has widgets or any dashboard is visible; above the page a row of tabs: Overview, then the dashboards in name order (shared before personal). A studio page `/dashboards` from the top bar lists studio dashboards the same way.
- **Layout**: a 12-column CSS grid; each widget is placed by its `grid`. In edit mode (owner or administrator, wider than 40 rem) a widget is moved by its header and resized by its corner with pointer events; the others move down out of the way and everything packs upwards. Keys move and resize a focused widget (arrows; Shift with arrows resizes) for keyboard and assistive tech. Saving sends the whole definition with its version. Below 40 rem the widgets stack in one column in reading order, read-only.
- **Live**: one `aggregates_stale` subscription per type the page reads, scoped to the project on project pages (ADR-0062), refreshes the widgets that read it at most every 1.5 s; a known answer stays while it refreshes.
- **Editor** (PR 3): a dialog built from the compact form helpers (docs/forms.md) beside a live preview that runs the widget's read as the editor types, debounced.
- **Click-through**: every bar, slice, cell and point opens the grid of the widget's type with the widget's filter and the segment's values and-ed in (`gridHref`); date buckets of date fields become a `between`, buckets of date-times do not click (their edges are in the viewer's zone, ADR-0063).

### Budget

A 12-widget dashboard is one `read-many` of 12 reads, at most 4 at a time on the server. Target on a 100k-task project: first answer under 1 s p95 on the reference sandbox, a refresh after a change under 500 ms p95. Measured by `tools/bench` and recorded in `docs/benchmarks/`.

### Delivery

1. ADR, table, routes, CLI, dashboards page with tabs, grid layout with drag and resize, the overview on the same renderer.
2. New displays: KPI, stacked and grouped bars, donut, line and area with series, burn-up and burn-down, pivot; the budget measured.
3. The widget editor with live preview and every per-widget setting; click-through on every display.
4. Grid (saved view), workload heatmap and note widgets.

## Consequences

- Pages are rows with an owner, sharing and roles, journaled; the overview stays a setting and keeps every path that writes it.
- A shared page is the same data for everyone and a different picture per reader: widgets out of a reader's reach are left out, counts are theirs.
- Widget options are display-only, so a new option is a client change; a new read or display shape needs the server's check widened.
- Burn charts read the records as they are now. A burn-down of what was done on each past day needs journal aggregates (later).
- Role lists are a join table: deleting a role removes it from dashboards. A `roles` dashboard whose roles were all deleted is visible to its owner and administrators only; it never widens to everyone.

## Amendment (2026-12-22): the displays of PR 2

What PR 2 (`stage/p22-dash-widgets`) settled while building the new displays:

- **Shapes checked on save** (`isChart` in `apps/server/src/api/overview.ts`): the measure of every chart is `count`, or `sum`, `avg`, `min`, `max` of a field (a pie: count or sum). Bars take one or two groupings and buckets on either; a line a date bucket first and an optional plain series grouping; a KPI no grouping or one date bucket; a pivot two groupings; a burn chart one date bucket, a `count` and optionally a `percent` (field and 1–100 values). Bars and lines of ADR-0063 keep their shape and meaning.
- **A pie is a full disc; `options.donut` makes it a ring** with the total in the middle. Pies saved before this were drawn as rings; they are now discs until `donut` is set (display only, no data change).
- **Burn-up and burn-down need no new read.** The widget's aggregate is grouped by the bucket of its "done on" date: the answer's `count` is the scope (every record the widget counts, dated or not), each bucket's records are done in it, and the optional `percent` aggregate says which share of them is done (status is one of the final ones). The "done" condition is therefore a percent of done values, not a free filter: it is one aggregate, needs no new route, and runs as the reader. A free filter for done records (a second aggregate filter) can follow if studios need it.
- **A KPI over a date bucket reads only its two periods.** The client sends the widget's body with `{ or: [in_calendar this period, in_calendar the previous one] }` and-ed in (`readBodyOf`); the server resolves the relative dates in the viewer's zone. Without it a day bucket over years would cut the current period off at the group limit. The number is this period's measure; the change is against the previous period (`compare: "previous"`, the only kind, shown whenever the KPI has a bucket).
- **Parts that do not add up are not stacked.** Two-grouping bars of an average, minimum or maximum are drawn grouped whatever `stacked` and `percent` say; a line of one of those keeps only the buckets that exist (no empty buckets, so it stays joined). A chart with `order: "count"` and two groupings is refused when saved (the aggregate orders by count on one level only).
- **One read body for every client**: `widgetReadBody` in `packages/shared/src/widgets.ts`, used by the web and the CLI's `--data`. A KPI's period is the day its answer was read on, in the read's zone (the widget's own `timeZone`, else the viewer's); the page re-reads bucketed KPIs when the day turns.
- **Pivot totals**: row totals and the grand total are the server's own measures; column totals are folded on the client from the cells (counts and sums add, minimum and maximum, an average weighted by each cell's records), which is exact for single-value groupings. At most 50 rows and 20 columns are drawn, with a note when cut.
- **Client arithmetic** (`apps/web/src/lib/charts.js`, tested): two-level answers become rows of cells (`chartMatrix`), top N with an "Others" fold and the sorts (`arrange`), stacked / grouped / percent bar layout (`barLayout`), lines with series, filled empty buckets and running totals (`lineSeries`), KPI periods (`kpiValue`), burn series (`burnSeries`), pivot (`pivotTable`) and colours (`colorOf`: `options.colors` by value key, then the value's own colour, then `--ct-series-1..8`). Defaults: bars keep the server's order for counts (choices in list order, buckets by date), at most 30 bars without Others unless `others` is set; a pie 8 slices with Others; a line or a bar's second grouping 8 series, the rest as Others for counts and sums.
- **Budget, measured** (`tools/bench/src/dashboard.ts`, `docs/benchmarks/2026-12-22-dashboard.md`): 12 widgets in one `read-many` on 100k tasks as a producer with a row condition: first load p95 258 ms (budget 1 s), refresh after a task change p95 271 ms (budget 500 ms); the heaviest single widgets (sequence by status through a link, people top 10) are about 130 ms p95.

## Amendment (2026-12-22): the widget editor (PR 3)

What PR 3 (`stage/p22-dash-editor`) settled:

- **One editor for charts, replacing "Add chart".** The dialog is the compact form (`openForm` with an `aside` panel for the preview) and opens for a new widget or from a card's menu (Edit widget…, Duplicate, Remove). It edits the seven chart displays; other displays are duplicated or removed, not edited.
- **The choices are fitted, not validated after the fact.** Changing the display or the type keeps the choices that still fit and fills the rest (a line's first grouping becomes the first date field with a weekly bucket, a pie keeps one grouping and a count or sum, a pivot takes two different fields), so the form is never in a state the server would refuse. The widget is built in `isChart`'s shapes: a single plain grouping of a count reads `order: "count"` with the group limit (1,000), so a top N with Others is taken from the largest groups; two groupings never order by count.
- **Only the type's own fields.** A widget that groups or measures through a link path (possible through the API) is not offered for editing: the form could not show its choice, and silently replacing it would change the chart on the next save.
- **The preview is the card.** It runs the widget's own read (`read-many`, the same body the page sends) and draws with the page's renderer, debounced at 400 ms; display options redraw the last answer without reading again.
- **Colours follow the renderer.** The editor lists the values in the order and colours the card draws them; an override on a one-series bar chart recolours that bar only (the others keep their own colour or the first slot).

## Amendment (2026-12-22): grid, workload heatmap and note widgets (PR 4)

What PR 4 (`stage/p22-dash-more`) settled:

- **A saved view's grid** (`display: "grid"`, `read: "view"`, body `{ view, limit? }`, the widget's `type` the view's type). The new route `POST /api/view { view, limit (1–50, default 25), cursor?, project?, timeZone? }` reads the view as the reader may see it (`getView`: 404 when it is someone's private view or its type is hidden), refuses one whose filter names a field hidden from the reader (403, `fits` false), and lists its rows through `queryRecords` as the reader, with the view's filter and sort and the page's project (the dashboard's, else the view's own) and-ed in for a project type. It answers `{ view: { id, name, entityType, project }, columns: [{ key, path? }], records, nextCursor, filter }`: the columns are the view's own fields and linked paths the reader can see, in the page layout's order, at most 12; linked paths are computed as path columns. A hidden field is never a column and never in a record. `read-many` runs it with the dashboard's project; CLI `coreline views rows ID [--project ID] [--limit N] [--cursor C]`.
- **Live rows by key** (rule 5). The card subscribes to the view's filter narrowed to its shown rows (`id in [...]`): an edit to a shown row replaces it at once (no request), a row edited out of the view is removed and the page re-read to fill its place; rows entering the view arrive with the page's `aggregates_stale` refresh of the view's type (the widget's `type`), which also moves the subscription to the new rows. Subscribing to the whole view would send every matching id to each dashboard viewer (100k on a large project) for a 25-row card.
- **The workload heatmap** (`display: "workload"`, `read: "workload"`). Stored as `{ weeks (1–26), start? (-26–26 weeks from this one), group? }`, never a fixed date, so the page stays "this week". `widgetReadBody` (shared, used by the web and `dashboards show --data`) turns it into the grid's body `{ from, weeks, group? }` on the reading day; the server takes that day's Monday. It reads `POST /api/workload` in its cell-sums shape (ADR-0064 amendment of 2026-12-22), with the dashboard's project and its own permission checks. Each cell is coloured by `cellLevel` (light, normal, full, over, leave hatched) in the workload page's colours; at most 100 people are drawn, with a note and "Open workload" (the workload page at the same weeks and group). A click opens the same cell popover as the workload page (`components/workload-cell.js`, moved out of `ct-workload.js`), which reads `POST /api/workload/cell`. The page watches the task and booking types of the workload model, and re-reads the heatmap when the day turns.
- **A note** (`display: "note"`, `read: "none"`, empty body, `options.text` up to 4,000 characters). The text is a markdown subset — `#`, `##`, `###` headings, `**bold**`, `*italic*` / `_italic_`, `-` and `1.` lists, `[text](url)` links — read by `lib/note-markdown.js` into blocks and inline parts and built into elements with text nodes only, never as HTML, so no markup in the text can run or style anything. Links keep only `http(s)://`, `mailto:` and same-site paths (`/…`); anything else, `javascript:` included, stays text. This replaces "plain text" in the options list above.
- **Shapes checked on save**: `grid` ⇔ `read: "view"` with a numeric `view`; `workload` ⇔ `read: "workload"` with the body above; `note` ⇔ `read: "none"` with an empty body. `read: "none"` is a widget read only: `read-many` refuses it.
- **Editor**: the display list gains Saved view, Workload heatmap and Text note, each with its own settings (records and a view the reader may use, with rows; weeks, start and group; the text with a syntax hint) beside the same live preview. Switching to one of them keeps the chart's choices for a switch back. Every widget of these kinds gets "Edit widget…" in its card menu.
- **Budget, measured** (`tools/bench/src/dashboard.ts`, `docs/benchmarks/2026-12-22-dashboard-more.md`, 100k tasks, as a producer with a row condition): the page with nine charts, a saved view's grid, the workload heatmap and a note loads in 181 ms p95 (budget 1 s) and refreshes after a task change in 208 ms p95 (budget 500 ms); the grid read alone is 11 ms p95, the heatmap (8 weeks, 300 people) 50 ms p95. The 12-chart page of PR 2 measured 213 ms and 209 ms in the same run.
