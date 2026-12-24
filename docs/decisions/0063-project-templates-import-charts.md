# ADR-0063: Project templates, import, and charts

- Status: accepted
- Date: 2026-12-14

## Context

Stage 11 of `docs/plans/shotgrid-parity.md` covers plan items B8 and B7.

- **New project from a template.** ADR-0022 already copies a project's pipeline override, its type and field switches, and optionally its members and their roles. A studio also sets these per project, and a new project should start from them:
  - saved views;
  - overview widgets (`ui.overview`, ADR-0062);
  - the task templates that apply to the project (ADR-0058).
- **Import.** Records come from spreadsheets: shots, assets and people from CSV. Shots and their cut also come from an edit decision list (EDL, CMX 3600). An import must be checked before it writes anything, and it must land as one transaction that can be undone (ADR-0017). Importing again must update what is already there rather than duplicate it.
- **Charts (B7).** Bar, pie and over-time charts of a field, saved, and shown on the overview.

Rule 1 applies throughout: nothing here names a starter type or field.

## Options considered

1. **Import on the client**, as `/api/batch` calls of up to 1,000 operations. Values in a file are text (a status label, a date, a linked record's name), and each client would need its own conversion and name lookup. A large file would also become several transactions, so one Undo would not take it all back.
2. **An import endpoint** that takes the mapped table as text, converts every cell on the server with the schema it already has, finds the records to update by a key column, and writes one batch. A dry run makes exactly the same checks and writes nothing. Chosen.

For templates:

1. **A separate "template" record type.** It would duplicate every project setting in a second shape.
2. **Any project is a template.** Copying is extended to the remaining per-project settings, and "new project from …" creates a project and copies into it. Chosen. A studio keeps a project such as "Template: feature" as its template, and the project picker can show it first.

For charts:

1. **A separate reports page with its own storage.**
2. **Charts as overview widgets** (`display: "bar" | "pie" | "line"`) on the existing `aggregate` read. They are saved in `ui.overview`, the studio's list or a project's own, and are clickable into the grid like every widget. Chosen.

## Decision

### Import: `POST /api/import`

`{ type, project?, columns: [field key | null], rows: [[text, ...]], match?: field key, dryRun? }`:

- **Columns.** `columns` maps each column of `rows` to a field of `type`, or `null` to skip it. At most 5,000 rows.
- **Converting a cell** (`apps/server/src/data/import.ts`). Each cell is converted for its field type, as the reader sees the field:
  - text: as is;
  - number, percent, currency: a decimal number, with `,` or `.` as the decimal point and spaces or the other mark for thousands; a lone `1,001` is refused rather than guessed;
  - duration: seconds, or `1h30m`;
  - timecode: frames, or `HH:MM:SS:FF` at the field's fps (`;` before the frames: drop frame, as in an EDL);
  - date: `YYYY-MM-DD`;
  - date-time: ISO 8601 with an offset, or without one read in the request's `timeZone` (the CLI sends the computer's);
  - checkbox: yes/no, true/false, 1/0, x;
  - choice and status: the key or the label, ignoring case;
  - several choices and tags: a list separated by `,` or `;`;
  - link: `#id`, or the display value of a record of the target type, in the project for project-scoped targets;
  - several links: a list.

  Files and pictures are not importable. A cell that cannot be converted is an error for that row and column.
- **Empty cells.** An empty cell sets nothing: on an update the field keeps its value, on a create it gets its default.
- **Updating with `match`.** With a `match` field (its column must be mapped), a row whose value equals that field of one live record of the type in the project updates that record. Two matching records make the row an error. Rows with no match create a record; two such rows with one value are an error, not two records. Without `match`, every row creates one. Rows and columns are counted from 1 in the answer; blank rows are skipped.
- **Rows that change nothing.** An update that would leave every field as it is counts as unchanged and is not written.
- **The answer:** `{ creates, updates, unchanged, errors: [{ row, column?, message }], rows: [{ row, op: "create" | "update" | "unchanged", id?, changes }] }`.
  - `rows` lists the first 500 rows. For an update, `changes` maps each changed field to `[before, after]`.
  - Without `dryRun`, and with no errors, everything is written as one `applyBatch` (at most 5,000 operations) with the caller's permissions, and the answer adds `tx` for Undo.
  - With errors nothing is written.
  - The dry run also runs the batch, inside a transaction that is rolled back (`applyBatch` `dryRun`), so permission and validation errors are found before anything is written. Those errors name the row of the operation that failed.
- **CLI:** `coreline import TYPE FILE|- [--map col=field,...] [--match field] [--project ID] [--dry-run]`. Without `--map` the header row names the fields; with it, unmapped columns are skipped. `--edl --fps N [--start F] [--handles N]` reads an EDL through `edlRows` instead. CSV parsing (`parseCsv`, separator guessed from `,` `;` tab) is in the shared package for the web page too.

### EDL: a parser in the shared package

`packages/shared/src/edl.ts` reads a CMX 3600 EDL:

- the title;
- `FCM` (drop or non-drop frame);
- events with their reel, track, transition, and source and record in and out timecodes;
- the clip name, from `* FROM CLIP NAME:` (on a dissolve or wipe, `* TO CLIP NAME:`);
- a dissolve's or wipe's two lines (the outgoing clip at zero length, then the incoming one, with one event number) as one event, the incoming clip's.

`edlRows(edl, { fps, startFrame, handles })` turns the events into a table: order, name, duration, source and record in and out in frames, and cut in and out counted from `startFrame` with `handles`. The web import page and the CLI map that table like a CSV file and send it to `/api/import`, usually with `match` on the shot's code. Importing an edit again therefore updates the cut, and the dry run shows the changes field by field (B8's "diff").

### The import page

`/projects/:project/:type/import` and `/data/:type/import`. The page reads the file in the browser with the shared parsers and maps each column to a field (found by key or label). It sends a dry run first, and enables Import only after a check of exactly that mapping has passed. A grid links to it with `importPath(type, project)`.

### Project templates: more to copy, and "new project from"

- **`POST /api/projects/:id/copy-settings`** gains three options:
  - `views`: the source project's shared saved views are copied to the target, owned by the caller.
  - `overview`: the source's overview list in `ui.overview.projects` is copied to the target.
  - `taskTemplates`: task templates whose `projects` include the source also get the target, as journaled updates.

  Each option is off unless asked, as `members` already is. All of it happens in one transaction with the existing copy.
- **`POST /api/projects/from-template { from, fields, members?, views?, overview?, taskTemplates? }`** (administrators):
  - It creates the project from `fields` through the normal batch, so the create is journaled, the project's defaults apply, and it can be undone.
  - It copies the settings in the same transaction, so a failed copy leaves no project, and the create and the templates' update are one Undo.
    - The batch's `verify` hook now gets the written records and a list for its own events.
    - Those events (pipeline, schema, settings, views, the copy record) are appended after the batch's own, as a separate journal transaction committed with it, because Undo refuses settings and schema events.
    - The batch takes `meta_version` FOR UPDATE from the start (`lockMeta`), and the copy locks settings after that: one lock order, so two copies, or a copy and a settings save, cannot deadlock. Undo deletes the project; the copied settings rows (views, overview entry, switches) stay with the deleted project and come back if it is restored.
  - The answer is `{ project, copied }`.
- **CLI:** `coreline projects new --from ID --set name=... --set code=... [--members] [--views] [--overview] [--task-templates]`.
- **Web:** "New project from…" on the admin Projects list (the display field and other required text fields, and what to copy; Undo in the toast), and the same choices in "Copy settings".

### Charts: overview widgets

New displays: `bar`, `pie` and `line`, each with `read: "aggregate"` and one `groupBy`. For `line`, the grouping is a date field with a bucket (day, week or month), and the series runs over the buckets. The measure is the aggregate's first value: `count`, or `sum` / `avg` of a number field.

On the overview, administrators can add a chart. They choose the type, the field to group by, the measure and a title, and the chart is saved in the project's own overview list, which starts as a copy of the studio's. They can also remove a widget from that list. Every bar and slice opens the grid filtered to its value.

Saving goes through `PUT /api/projects/:id/overview { widgets | null }`, which changes only that project's entry of `ui.overview` under the settings lock, so two administrators editing different projects do not overwrite each other (a whole-setting `PATCH /api/settings` would). `null` returns the project to the studio's list. A chart's shape (aggregate, one grouping, one count, sum or average) is checked when the setting is saved; its fields are checked per reader as for every widget. The client draws bars (choices in their list order, else largest first, at most 30), a ring (the largest 7 slices and "Other") and a line over the buckets (empty buckets count 0 for counts and sums; points of a date field open the grid limited to their bucket; date-time buckets do not, since their edges are in the viewer's zone). Colors: a choice's own color, else a fixed order of validated series colors (`--ct-series-1..8`). The client builds the new list from the server's settings at the moment of saving, not from its stored copy. An administrator who empties a project's list still sees its overview (to add a chart or return to the studio's list); other readers enter the first tab. Shapes are stricter for charts: a line needs a date bucket, bars and pies take none, and a pie measures a count or a sum (shares of averages mean nothing). Header counts are the aggregate's record count, so a list field does not count a record twice.

### Rollup rules in the admin panel

The field editor of a status or choice field gets a "Status from linked records" section. It edits `settings.rollup` (ADR-0058): the linked type and its link, the field to read, the rules, the fallback, and automatic writing. The API checks it as before. The linked records offered are every link from another type to this one whose type has a status or choice field ("Tasks (by Link)"). Each rule is "when any is / when all are" one of the checked values, then a value of this field; rules can be moved up and down, since the first that holds wins. The form sends the rule only when it changed, and `null` when the section is switched off. An incomplete rule (no values, no result, nothing at all) is refused in the form before the server checks it (`apps/web/src/lib/rollup-rule.js`, `components/admin-rollup.js`).

## Consequences

- One import path for CSV, EDL and the CLI, with the server's checks and one Undo.
- Name lookup can be ambiguous. Two records with the same display value make the row an error rather than a guess.
- A template is just a project, so copying from a live project works too.
- Charts reuse the overview's loading, permissions and live refresh. Burn-down charts from the journal are not done; they need journal aggregates (later).
- CSV and XLSX export from grids stays with the grid work.

## Amendment 2026-12-24: pasted cells

Gap audit 2026-12-22 row 8 (`stage/p35-import-paste`). The import page also takes a range copied from a spreadsheet:
Excel, Google Sheets and Numbers put tab-separated text on the clipboard, read with the grid's TSV reader
(`parseTsv`, ADR-0083) so quoted line breaks and Excel's unquoted quotes come through. A single column has no tab
and is still TSV: a comma in a copied cell is text (a CSV goes through the file button). A box under the file button takes the paste, and so does Ctrl+V anywhere on the page outside a
field. A copied range often has no header, so the first row is taken as one only when a cell names a field (as the
column mapping finds it) and more rows follow; a switch changes it. Without a header the columns are mapped by hand
and row 1 is the first pasted row. Everything after that is the file's flow: the same `POST /api/import`, check,
refused rows and one transaction with Undo; no server change. Not taken: `.xlsx` (a parser dependency for little
gain; a paste or a CSV export covers it). A copy from Coreline's own grid carries the exact values in its HTML part
(ADR-0083: ISO dates, choice keys, `type:#id` links); the paste takes those, since the shown text ("24 Dec 2026",
"$1,200") is refused by the import's converters. Such a copy has no header row, so its columns are mapped by hand.
