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

## Amendment: slice 2, the grid widget in place (2026-12-25)

The roadmap's slice 2 as built. ShotGrid's page grid is set up on the page; ours needed a saved view first, showed
one page of at most 50 rows, could not group or edit, and listed project types' views only.

### Shape

A grid set up in place is `display: "grid"` with `read: "query"` (the saved view's grid stays `read: "view"`):

```json
{ "key": "open_tasks", "display": "grid", "read": "query", "type": "task",
  "body": { "type": "task", "columns": ["content", "status", "entity.code", "due_date"],
            "filter": { "field": "status", "op": "not_in", "value": ["fin"] },
            "sort": [{ "field": "due_date", "dir": "asc" }], "groupBy": [{ "field": "status", "dir": "asc" }], "limit": 25 },
  "filter": { "field": "status", "op": "not_in", "value": ["fin"] } }
```

- `columns`: 1–12 distinct field paths, as in filters: an own field (`status`) or a path through single links
  (`entity.code`, `entity:shot.code`). `sort`: up to 3 keys; `groupBy`: at most one level; both name sortable fields or
  paths (the query's own sort rule, ADR-0048). `limit`: the page size, 1–50 (default 25). `type` equals `body.type`.
  The widget's own `filter` (where its title leads) is the body's filter, as for charts.
- Any type the reader may see, studio-wide ones too: on a project dashboard a project-scoped type is narrowed to the
  project by `read-many` (ADR-0062) and a studio-wide one is not.
- Not a new read: the stored body is turned into `POST /api/query`'s body by the shared `gridReadBody` (inside
  `widgetReadBody`, so `linkedReadBody`, the web client and the CLI send the same thing): the group key first in
  `sort`, then the sort keys; path columns as `{ key: path, path }` column specs (ADR-0020); own fields come with the
  record. A follower's condition and the record placeholder go into `body.filter` before that, as for charts.

### Checked

- **On save, as the saver** (`checkDefinition`): the shape (`isWidget`), then the type, every column, sort and group
  path and the filter against the saver's schema, with the record placeholder stood in for as in slice 1. A hidden or
  unknown field, a path through a multi-link, an unsortable sort or group field: 400 naming the widget and the cause.
- **On read, as the reader**: the reader's dashboard leaves out a grid that names a field they cannot see
  (`widgetVisible`, so nothing hidden is ever named on their page), and the query runs through its own route as the
  reader (fields they cannot see are never in a record; row conditions apply).

### In the card

- **Paging**: "Show more" reads the next page by cursor through `read-many` (the same project narrowing). A card holds
  at most 500 rows; past that it says so and links to the full grid. A refresh (`aggregates_stale`, a reconnect) reads
  as many rows as are held (one read up to 500), so the place in the list is kept. The table scrolls inside the card;
  500 rows of up to 12 cells are drawn without windowing (measured in the PR).
- **Grouping**: rows arrive ordered by the group key; the card draws a header row before each run of equal values with
  how many rows of it are held ("12+" when the last run may continue on the next page). No collapse in the card.
- **Live rows by key** (rule 5), as the saved view's grid: a subscription to the read's filter (with the follow
  condition, the record, and the project narrowing a project-scoped type gets) narrowed to the held ids; an edit shows
  at once, a row that leaves the filter is dropped and the card re-read; new rows come with `aggregates_stale`.
- **Inline edit** where the reader may edit: own fields with `editable` from the schema (`isEditable` of
  `ui/fields.js`), through the main grid's editors (`fieldView` chips and checkboxes, `editField` inputs and pickers)
  and `saveField` (`/api/batch` with the row's version, the Undo toast, 409 and 403 said as on the grid). The card does
  not redraw under an open editor; a delta that arrives meanwhile is drawn when it closes. Path columns are read-only
  in the card (they open the linked record). On a phone, choice chips and checkboxes edit with a tap (as on the main
  grid's cards); other fields are edited on the record page, which a row opens.
- **Linked widgets**: an in-place grid is a source (a row is chosen) and may follow other widgets and the record, like
  the saved view's grid.

### Editor

The grid's settings gain **Rows from**: a saved view (as before) or "Set up here": type (every type the reader may
see), columns (own fields and up to two link steps, at most 12, in order), filter (the one filter dialog), sort (up to
three keys), group by (none or a sortable column), rows per page. A widget from a saved view can be turned into an
in-place one: switching "Rows from" copies the view's columns, filter, sort and first group level as the reader sees
them. Editing the widget's settings stays desktop-only; reading and cell edits work on a phone.

### CLI

`coreline dashboards show ID --data --widget KEY [--cursor C]` reads one widget (a grid's next page with the cursor of
the last answer), with the same composition as the page.

## Amendment: slice 3, page structure (2026-12-25)

The roadmap's slice 3 as built, with two refinements of what the roadmap said: pins live in the new slot table, not in
the navigation settings, and the overview keeps an address of its own so a default dashboard can be the landing page.

### Tabs inside a dashboard

```json
{ "widgets": [ ... ],
  "tabs": [ { "key": "delivery", "title": "Delivery", "widgets": ["shots_by_status", "late_shots"] },
            { "key": "lighting", "title": "Lighting", "widgets": ["lgt_tasks"] } ] }
```

- `tabs` is optional; without it a dashboard is one page, as before. With it: 1–10 tabs; a key as a type key
  (`^[a-z][a-z0-9_]{0,39}$`), distinct; a title of 1–80 characters; every widget of the dashboard in exactly one tab
  (no widget outside a tab, none in two). The grid places stay per widget: each tab is its own 12-column grid.
- **Limits.** At most 20 widgets per tab (and per dashboard without tabs), at most 10 tabs, a definition of at most
  256 KB (it was 64 KB for 20 widgets). The page reads only the open tab, in one `read-many`, and subscribes only to
  the open tab's types, so the read budget of ADR-0074 (one `read-many` of at most 20 reads, measured with 12) is
  unchanged by the number of tabs. A cap per dashboard instead would have made tabs pointless; a larger cap per tab
  would have widened the measured budget.
- **Linked widgets work within a tab**: a follower's source must be in the follower's tab (checked on save, 400). A
  selection is a page's state, and a source on a tab not drawn could not be chosen.
- **The address**: `?tab=<key>` (the first tab when absent or unknown); `?sel=` keeps the selections of the open tab
  only, so switching tabs clears them.
- **Per reader** (rule 3): `readerDefinition` cuts each tab's list to the widgets the reader gets. A tab whose stored
  widgets are all left out for the reader is left out (its title may name what they cannot see); a tab that is empty
  in storage stays (its owner just made it). A save by someone who cannot see some widgets keeps those widgets in
  their stored tab; if the saver removed that tab, it comes back at the end with only the kept widgets.
- **Editing** (owner or administrator, desktop): "Add tab", and per tab rename, move left or right and delete (a tab
  with widgets asks first; its widgets go with it). A widget moves to another tab from its card menu ("Move to tab"),
  where it is placed after that tab's widgets; a follow that would cross tabs is dropped from the moved widget and
  from its followers, said in the confirmation. The first "Add tab" turns the page into two tabs: the widgets so far
  form the first one.
- **Phones**: the tab row scrolls sideways; reading and switching tabs work; editing tabs is desktop-only.

### Pins and default dashboards: table `dashboard_slots` (migration 0047)

```sql
CREATE TABLE dashboard_slots (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind         text   NOT NULL CHECK (kind IN ('pin', 'default')),
  project_id   bigint,          -- null: the studio (the top bar; pins and defaults of every project)
  role_id      bigint REFERENCES roles (id) ON DELETE CASCADE,          -- defaults only; null: everyone
  dashboard_id bigint NOT NULL REFERENCES dashboards (id) ON DELETE CASCADE,
  position     integer NOT NULL DEFAULT 0,                             -- pins: the order in the bar
  set_by       bigint REFERENCES users (id) ON DELETE SET NULL,
  set_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'default' OR role_id IS NULL)
);
-- one default per (project, role); a dashboard pinned once per place
CREATE UNIQUE INDEX dashboard_slots_default ON dashboard_slots (coalesce(project_id, 0), coalesce(role_id, 0)) WHERE kind = 'default';
CREATE UNIQUE INDEX dashboard_slots_pin ON dashboard_slots (dashboard_id, coalesce(project_id, 0)) WHERE kind = 'pin';
```

- **Why a table for pins too** (the roadmap said the navigation setting): a dashboard id in a settings JSON dangles
  when the dashboard is deleted (ADR-0065 refused settings for that reason), settings are administrator-only, and
  `ui.projectNav` is one order for every project while most dashboards belong to one project. A slot row goes with its
  dashboard by cascade, so a deleted dashboard never leaves a dead tab, and a project lead can pin into their project.
  `ui.projectNav` keeps ordering the type tabs; pins come right after the project's first tab (Overview), in their
  `position` order.
- **Where a pin shows.** A studio dashboard pinned with no project: the top bar, after "Dashboards". A dashboard of one
  project: that project's bar (the slot's project must be the dashboard's). A dashboard of every project: one
  project's bar (slot project), or every project's bar (no project). At most 6 pins per place.
- **A default dashboard** is a slot (project or every project, role or everyone) → a project dashboard (of that
  project or of every project; a slot of every project needs a dashboard of every project). Entering a project
  (`/projects/:id`) opens the reader's default dashboard; without one, the overview, as before. The overview keeps its
  own address, `/projects/:id/dashboards`, which the Overview tab links to, so a landing dashboard never hides it.
  Candidates resolve as ADR-0065: this project's slots before every project's, a role's before everyone's, roles by
  key; the first the reader may see wins.
- **What a reader without access sees: nothing.** Pins and defaults are resolved per reader with the dashboards'
  own visibility (owner, shared, roles, the project visible) and the record context: a pin or default whose dashboard
  the reader may not see, or that is about a record (it has no record there), is skipped, so no reader ever gets a
  tab that opens on "does not exist". A private dashboard cannot be pinned or made a default (400), since it would
  show to its owner only; one made private later stays in its slots and shows to whoever still sees it.
- **Who may set them**: administrators and holders of the new role ability `project_dashboards` (ADR-0065's
  abilities): held in a project, that project's pins and defaults; held studio-wide, also the slots of every project
  and the top bar's pins. Holders of the built-in Administrator role in a project count there, as for default views.
  The dashboard must be visible to the person setting it.
- **Journal** (rule 2): every pin, move, unpin, set and clear writes an `_dashboard` event on the dashboard concerned
  in the same transaction: `changes.pin: [old | null, new | null]` (`{ project, position }`) or
  `changes.default: [old slot | null, new slot | null]` (`{ project, role }`); replacing a default writes one event on
  each dashboard, as ADR-0065 does for views. Deleting a dashboard frees its slots by cascade, recorded by its own
  delete event.
- **Not live** (rule 5, as ADR-0065): the bars read their pins when they are drawn for a project and when the app
  starts; a change shows on the next navigation, and the page that made it redraws at once.

### API

- `GET /api/dashboards/nav?project=P` (no project: the studio): `{ pins: [{ id, name, project }], landing: { dashboard,
  name, role, project } | null, canManage }` for the reader, one statement for the pins and one for the defaults.
- `GET /api/dashboards/slots?project=P` (managers; no project: the studio's slots): every pin and default of that
  place with the roles to choose from; a private dashboard of someone else is listed without its name.
- `PUT /api/dashboards/:id/pin { project, position? }` pins or moves; `DELETE /api/dashboards/:id/pin?project=P`
  unpins. `PUT /api/dashboard-defaults { project, role, dashboard }` sets a slot; `dashboard: null` clears it.

### Web

- Dashboard page: a second row of tabs under the dashboards' tabs when the dashboard has tabs; in edit mode "Add tab"
  and each tab's menu. Toolbar for managers (desktop): "Pin to bar" / "Unpin" on a dashboard, and "Pages…" on the
  project's dashboards (pins with order and unpin, and the landing dashboard per role) or the studio's (top bar pins).
  Every action shows its progress and its refusal in the dialog; nothing is said saved before the server answers.
- Project bar: pinned dashboards after Overview; top bar: pinned studio dashboards after Dashboards (icon and name;
  on a phone the bar scrolls as it does today).

### CLI (ADR-0012)

`coreline dashboards show ID [--tab KEY] [--data]` (with tabs, `--data` reads the open tab only);
`dashboards tabs ID`, `dashboards tab add ID --title T [--key K]`, `tab rename ID KEY --title T`,
`tab remove ID KEY`, `tab move ID KEY --left|--right`, `tab widget ID WIDGET --to KEY`;
`dashboards nav [--project ID]`, `dashboards pin ID [--project ID] [--position N]`, `dashboards unpin ID [--project ID]`,
`dashboards slots [--project ID]`, `dashboards default set ID [--project ID] [--role KEY]`,
`dashboards default clear [--project ID] [--role KEY]`; `roles set KEY ... --abilities project_dashboards`.

### Migration

0047 is additive (one table, three indexes; no existing row changes), so it is instant and needs no backfill; the
usual backup before migrating applies (`deploy/backup.sh`, deploy/README.md). Tested on a copy of a populated database (recorded in the
PR).

## Amendment: slice 4, more widgets (2026-12-25)

Four widgets from the roadmap, built without a migration: the shapes live in the dashboard definition (JSON) and one
setting. Where this differs from the roadmap above, this section wins.

### Record followers

Slice 1's followers narrow a read by a filter. The new widgets instead show *one record*: the row chosen in a grid or
the tile chosen in a media strip. So `strip` becomes a source like `grid` (`ROW_SOURCE_DISPLAYS`); its tiles are
selection buttons (`aria-pressed`) with a corner link to the review screen. A **record follower** (`web`, `activity`,
`fields`) follows only a row source, with `path: ""` (the chosen record itself); `selectedRecord` gives it the
record, null when nothing is chosen (the card says what to choose), or undefined when it follows nothing. Saving
refuses (400, a sentence each) a chart source, another path, a `fields` widget of another type than its source, an
activity feed that both follows and reads the page's record, and `{selection.<field>}` for a field the source's type
lacks. Record followers are not sources themselves.

### `web`: a page in a frame

`{ display: "web", read: "none", body: {}, options: { url } }`. The URL template (≤ 2000 characters) is `https` only,
with no user name, password or spaces, and tokens only after the host: `{record.id|type|<field>}` (the page's record),
`{project.id}`, `{selection.id|type|<field>}` (the followed source's record). Values are URL-encoded; a link value
uses its name, a list joins with commas; a token with no value draws "this page has no value for …", not a broken
address. Field tokens are read once per record through `/api/query` as the reader (so a hidden field never fills),
and a token naming a field hidden from the reader hides the widget like any other hidden field (`widgetVisible`).
Shared code: `packages/shared/src/embed.ts` (template checks, `fillEmbedUrl`, host matching); web and CLI use the
same functions.

**Allow-list.** Setting `ui.embedHosts`: up to 50 entries, each a host, `host:port`, or `*.domain` (two labels at
least, no port). It is public to signed-in users (`/api/ui-settings`, `GET /api/embed-hosts`) because every reader
needs it to decide what to draw; changing it is admin-only, one entry at a time (`POST /api/embed-hosts {host}`,
`DELETE /api/embed-hosts/:host`) under the settings lock, journaled as a `_settings` event in the same transaction
(`updateSettingsIn`). A host not on the list draws an honest sentence and a link to open the page in a new tab.

**CSP.** The app page (`index.html` only, not the client portal) gets `frame-src 'self' https://<each host>` built
from the list on each request; the list's hash is part of the page's ETag so a cached page never carries an old
policy. If the list cannot be read the page is served with no extra `frame-src`, never a wider one.
`frame-ancestors 'none'` stays: Coreline itself is never framed. A host added after the page opened is still blocked
by the page's policy; the card catches the `securitypolicyviolation` and says "reload the page to show it".

**Frame.** `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"`
(wider than the roadmap's two flags: wikis and dashboards need forms and links that open a tab; still no top
navigation, downloads or modals), `referrerpolicy="no-referrer"`, `allow=""` (no camera, microphone or similar),
`loading="lazy"`. `allow-same-origin` is safe only because a frame of Coreline's own origin is refused (`webFrame`
answers `self`); otherwise a same-origin framed page with scripts could escape its sandbox. A redraw that keeps the
address keeps the frame (the page inside does not reload); in layout editing the frame is `inert` so a drag over it
works.

### `activity`: a filtered feed

`{ display: "activity", read: "activity", body: { types?, show?, related?, of?: "record", limit? } }`: types (≤ 20,
each visible to the editor on save and cut to the reader's on read), the kinds of event (`notes`, `status`,
`changes`), whether records linked to the chosen one count (default yes), and either the page's record
(`of: "record"`) or a followed source. `activityReadBody` maps this to `/api/activity`, which gained `types` (a comma
list, filtered to the reader's visible types in the query). The existing permission cut and live refresh apply: a
journal event of one of the feed's types marks the card stale (`staleWidgets`/`watchedTypes`).

### `fields`: one record's fields

`{ display: "fields", read: "query", type, body: { type, filter?, limit: 1 }, options: { fields: [≤ 30 keys] } }`.
The record is the page's record (`filter: id is {context: "record"}`) or the followed source's. Fields are drawn and
edited as on the record page (`fieldView`, `editField`, `saveField` → `/api/batch` with versions, Undo, 409/403 said),
only where the reader may edit; rows update live by key (`syncRows`). Per reader, `options.fields` is cut to the
fields they can see (`readerWidget`); when an editor who cannot see some fields saves, the hidden ones are put back
(`keepHiddenFields`), so a narrower editor never deletes them.

### Media strip instead of `versions`

The roadmap's `versions` display is the existing overview `strip` (a query with a thumbnail column), now a source and a
follower: a version strip that follows a shot grid by `entity:shot` shows that shot's versions; a tile opens the
review screen (`reviewField`/`reviewPath`). No new display was needed.

### Editor, phones, CLI

The widget editor offers the four displays (desktop); reading works on a phone (cards stack; the frame keeps its
aspect). Admin → Web pages edits the allow-list. CLI: `coreline dashboards embed-hosts [list] | add HOST | remove HOST`;
`dashboards show ID --data` prints a web widget as `{url, allowed}`, `{missing}` or `{waiting}`, and the activity and
fields reads like any other widget.

### Known limits

- A field token's value is read once per record and not refreshed live; reselecting or reloading reads it again.
- An allow-list change reaches open pages only after a reload (said on the card).
- `web`, `activity` and `fields` are not sources.
