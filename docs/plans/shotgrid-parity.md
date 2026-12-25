# ShotGrid parity: gap analysis and plan

Date: 2026-12-02. Status: accepted; the owner's answers are at the end. Stages 1–12 are done. **The current gap list is the "Gap audit 2026-12-22" right below**; the rest of the document is the original plan, kept as the record of decisions.

## Gap audit 2026-12-22

The plan below (2026-12-02) is done in its stages 1–12 and beyond: grid, filters panel, deep fields, summaries, step columns and rollups, task templates, overview and dashboards, record page, inbox and My Tasks, Gantt with dependency types, workload and holidays, board view, import, project templates, role layouts, query fields, media settings, review and screening. This audit starts again from the code at `ad136c4` (`apps/web`, `apps/server`, `packages/shared`, ADRs), feature by feature, and lists what a ShotGrid user still misses. Every "missing" was checked by searching the code: no row or cell `contextmenu` handler (only column headers, the Gantt and the board), no delete operation anywhere in `apps/web`, no clipboard or arrow-key handling in the grid, no CSV writer, no webhook, automation, email or formula code.

**Headline.** The tracker features are now mostly at or above ShotGrid. What is left is **grid ergonomics** (right-click, multi-field edit, keyboard, copy and paste, delete, export) and **reaching outside** (email, webhooks and automations, client links). The first group is where a ShotGrid user feels the gap every minute; the second is what a studio asks for in its second month.

### What Coreline lacks or does worse

Gap: none / S (one PR) / M (2–3 PRs) / L (4+ PRs). Advice: take, rethink, skip (AGENTS.md).

| # | Feature | ShotGrid | Coreline today | Gap | Advice |
|---|---|---|---|---|---|
| 1 | Right-click on rows and cells | Menu on the selection: edit, delete, duplicate, copy, open, add to playlist, export | Only on column headers (`table-view.js` `openColumnMenu`), Gantt bars and board cards. Row actions are spread over the batch bar (`entity/batch-bar.js`, shown from 2 rows) and the toolbar | L (all of #1–#7) | take, see the design below |
| 2 | Edit several fields of the selection in one dialog | "Edit selected" form with many fields | Batch bar: up to 3 choice dropdowns plus "Other field…" for one field at a time. The server already takes many fields and computed changes in one call (`data/bulk.ts`: `set` + `compute` shift and list add/remove, 5,000 records, one undo); the web sends one `set` (`lib/save.js` `saveBulk`) | S | take |
| 3 | Delete and restore records | Delete from the menu, trash page with revive | No delete anywhere in the web client; only `/api/batch` ops and the CLI. Restore exists (`op: "restore"`, undo of a journal tx), no trash view | S | take; rethink the trash as a filter "deleted" on the type's page rather than a separate page |
| 4 | Keyboard in the grid | Arrows move the active cell, Enter edits, Tab next, type-to-edit | Double-click to edit only; the grid's key handler is Escape only (`ct-grid.js` `onKey`); no active cell | M | take |
| 5 | Copy, paste, fill down | Copy cells, paste into a column of selected rows, drag-fill | No clipboard in the grid. `/api/import` already converts text cells per field type and links by name (`data/import.ts`) | M | take (copy as TSV, paste through the import converter); skip drag-fill handles, use "Fill down" in the menu |
| 6 | Duplicate records | "Duplicate" on the menu | Done: Duplicate (p27) and "Duplicate with linked records" (ADR-0086, `stage/p31-duplicate-with-tasks`) | S | take (copy own fields; children by any single link, dependencies re-pointed) |
| 7 | Export CSV / Excel | Export the page as CSV or Excel | Done (ADR-0084, `stage/p29-csv-export`): streamed `POST /api/export/csv`, toolbar / selection / row menu, `coreline export csv` | S | take CSV of the page's columns as the reader sees them, through a server route plus `coreline export`; skip a native .xlsx writer (CSV opens in Excel) |
| 8 | Import from Excel | CSV and Excel paste | Done (ADR-0063 amendment, `stage/p35-import-paste`): a copied spreadsheet range (TSV, header guessed or switched) pasted into the import page; no .xlsx | S | take paste of tab-separated text into the import page; skip .xlsx parsing (a dependency for little gain) |
| 9 | Fast bulk create | Blank row at the top of the grid, type and Tab on | Done (ADR-0092, `stage/p35-add-another`): "Create another" keeps the dialog open with chosen values kept, Ctrl+Enter, each create undoable; a list pasted into the name creates a record per line | S | rethink: "Add another" in the create dialog plus paste-to-create in the grid; no blank editable row |
| 10 | Drop a file on a cell or thumbnail | Drag a picture onto the thumbnail to set it | Upload only from the record page or the field editor; drops handled in review and the note composer only | S | take |
| 11 | Email notifications and digests | Email per rule, daily digest | In-app only (bell, inbox, ADR-0023); no mail code | M | take, but not now (owner, 2026-12-23); one SMTP adapter, digest per person, as notification rules data |
| 12 | Event triggers, webhooks, scripts | Event daemon (Python), webhooks, action menu items calling URLs | API keys and the CLI (`ct-account.js`, ADR-0012); the journal is the event stream; no webhooks, no automations | M–L | rethink: built-in rules first (owner, 2026-12-23; ADR-0087, `stage/p32-automation-*`), run in the write transaction, then webhooks on journal events with a filter (data); custom menu items calling a URL later; skip a Python daemon |
| 13 | Client review links | Client Review Site, share a playlist by link | Client accounts, client groups, shares and server-side scoping (ADR-0098, slice 1); client site, admin screens, decisions and notes follow | M | take now (owner, 2026-12-25: "a client site, like ShotGrid's"); see ADR-0098 |
| 14 | Calculated (formula) fields | Calculated fields with formulas over own fields | Query fields over links (ADR-0070) and summaries; no formula over own fields (e.g. `bid - logged`) | M | take a small expression language in `packages/shared` (same evaluator on server, web, agent; rule 4 spirit), computed on read like query fields; designed in ADR-0093 (`stage/p36-formula-*`) |
| 15 | Conditional formatting | Highlight rows or cells by rule | Status pills and colours only | S | take as a page config rule (filter → colour), evaluated with the shared filter evaluator |
| 16 | Hierarchy navigation | Tree of episodes / sequences / shots beside the grid; "Link" drill-down | Facets by link in the Filters panel, record pages with linked tabs; no tree | S–M | rethink: a "Tree" section kind in the Filters panel (paths already exist) instead of a separate left tree. **Done** (ADR-0094, `stage/p37-filter-tree`) |
| 17 | Favourite projects and recent records | Favourites, recent projects | Project list from `/api/me/projects`, global search; no favourites or recents | S | take |
| 18 | Person page | People app, profile with tasks, bookings | Generic record page of `person`, workload grid, My Tasks | S | rethink: a role layout for `person` (ADR-0069) with tasks, bookings and time tabs; no new page. **Done** (ADR-0095, `stage/p38-person-layout`) |
| 19 | Critical path, milestones, baselines | Gantt with milestones; critical path in some setups | Gantt with dependency types, lag, push scheduling, deadline control, working days (ADR-0071, ADR-0075) | S | take milestones (zero-length tasks drawn as diamonds) and critical path highlight; skip baselines for now |
| 20 | Cost and rates | Rates on people, cost reports | Bids, time logs, workload; no rates | M | take (owner, 2026-12-23), as a separate later task |
| 21 | Version "latest" and review status sync | Latest version per entity, Shot status from version | Rollups (ADR-0058) and query fields can express both; nothing preset in the starter schema | S | take as starter-schema data, not code. **Done** (ADR-0096, `stage/p37-latest-version-sync`): latest version query fields on shots, assets and tasks; starter automation rules for version → task → shot / asset status; `coreline automation import` for existing servers; the `latest_version` link with its thumbnail followed (ADR-0097, `stage/p38-latest-version-link`) |
| 22 | Phone | Mobile app (read, notes, review) | Every page checked "does not break" on a phone; no phone-specific flows | none now | keep "don't break it" (owner's answer 6) |

**Present and at or above ShotGrid** (not repeated in the stages): inline editing, multi-sort, grouping and summaries; filters panel with live counts; linked columns with editing through links; saved, shared and default views per role; record page with rolled-up activity and field history; notes with mentions, attachments, replies and the composer; review (Sight) with compare, playlists, screening, dailies notes and session summary; thumbnails with scrub; task templates, step columns and rollups; project templates; Gantt; workload with bookings and holidays; time logs on submit; board view; dashboards with charts, pivots and grid widgets; query fields; per-field and row-level permissions; journal with undo; path templates, publishing and DCC panels; realtime everywhere. ShotGrid's canvas page designer, Toolkit, separate Media / RV apps and Python daemons stay skipped (see "Skipped on purpose").

### Design sketch: right-click and edit from a dialog (owner's request)

Best practice taken from ShotGrid (menu on the selection), Airtable (right-click keeps or moves the selection, "Edit N records"), Linear (one menu on rows, keyboard and right-click the same, every action with its shortcut) and Jira (bulk change with per-field operations).

**Selection rule.** Right-click on a row inside the selection keeps the selection; on a row outside it selects that row first (Finder, Airtable). The menu title says what it acts on: "3 shots". The ContextMenu key and Shift+F10 open it on the active row; a long press on the row number opens it on touch. The batch bar stays as the visible entry point and opens the same dialog.

**Menu, in this order** (items the reader may not use are hidden; the server enforces anyway):
1. Open · Open in new tab · Copy link (one row only)
2. **Edit 3 records…** (the multi-field dialog) · **Set {clicked column}…** (the clicked cell's field, straight to its editor)
3. Copy · Copy {column} values · Paste into {column} · Fill down from here
4. Add to list… · Apply task template… · Regenerate previews (moved from the batch bar; shown when they apply)
5. Duplicate · Export 3 to CSV
6. **Delete 3…** (confirmation with the count, then Undo in the toast)

**The edit dialog.** One compact form (docs/forms.md): starts with the clicked column's field, "Add a field" adds more (the type's editable fields, project-switched-off fields out, as the batch bar does). Each field row has an operation: *Set to* (the field's own input), *Clear*, *Shift by* (numbers, dates), *Add / Remove* (multi-links, lists). The current values show as a hint ("2 values: In progress, Review"; "Mixed"). The footer counts "3 records will change". Apply sends one `POST /api/bulk/update` with `set` and `compute` (`expectedCount` guards a changed selection), one journal transaction, one Undo. Nothing is written when any record is refused; today `bulk/update` stops at the first refused record (`applyBatch` throws one `WriteError`), so the first version names that record, and a dry run that lists every refused record (permission, deleted, refused value) is the follow-up (honest states, `docs/ui-states.md`; done in ADR-0085). Paths through links are left out of the first version.

**Server work.** None for the dialog's first version. Small for the rest: a `dryRun` on `bulk/update` that collects every refused record, a bulk delete route (reusing the batch write path and `MAX_BULK`, journaled, undoable), `match` by record id in `/api/import` for paste, a CSV export route, and their CLI commands (ADR-0012).

### Next stages, in order

| # | Stage | PRs (each small) |
|---|---|---|
| 1 | `stage/p27-row-menu` | (1) row context menu with the selection rule, Open / new tab / copy link, and the batch bar's existing actions moved in; (2) multi-field edit dialog on `bulk/update` (set, clear, shift, add/remove), then its dry run listing refused records; (3) delete and restore: bulk delete route + CLI, confirmation, Undo, "Show deleted" toggle |
| 2 | `stage/p28-grid-keyboard` (done, ADR-0083) | active cell, arrows, Enter / F2 edit, Tab, Escape; copy as TSV, paste into a range through the import converter (`match` by id, one request, Undo); fill down, clear, fill handle (duplicate was done in p27) |
| 3 | `stage/p29-export` | (1) CSV export route of a view as the reader sees it + `coreline export`; (2) paste a spreadsheet range into the import page; "Add another" in the create dialog |
| 4 | `stage/p32-automation-*` (ADR-0087) | built-in automation rules first (owner, 2026-12-23): (1) ADR; (2) related-record aggregates in the filter language; (3) rules, engine in the write transaction, undo, API, CLI, measurements; (4) admin panel; (5) rollups to rules |
| 5 | `stage/p31-webhooks-*` (ADR-0091) | (1) ADR; (2) hook model, API, CLI; (3) dispatcher and sender: journal follower, signed, retried by pg-boss, SSRF guard; (4) admin screen |
| – | `stage/p30-email` | not now (owner, 2026-12-23): (1) SMTP adapter and per-person email setting; (2) digests and email for notification rules |
| 6 | `stage/p32-grid-polish` | (1) conditional formatting rules; (2) file drop on cells and thumbnails; (3) favourite projects and recents |
| 7 | `stage/p36-formula-*` (ADR-0093) | (1) ADR; (2) shared expression language with shared test cases; (3) formula fields on the server; (4) admin editor; (5) formula values in automation |
| 8 | later | tree section in the Filters panel, Gantt milestones and critical path, client review links, rates and cost (if the owner wants) |

### Questions for the owner

1. **Delete.** Should ordinary roles delete records at all, or only "retire" them (hidden, kept, restorable)? Today the permission exists per role but no screen uses it. Default if no answer: delete with Undo and a "Show deleted" toggle, allowed by role.
2. **Automations.** Which first: webhooks to outside tools (Slack, Discord, your scripts) or built-in rules ("when all tasks are final, set the shot final")? Built-in status rollups already cover the most common rule.
3. **Money.** Do you need cost tracking (rates per person or role, cost from bids and time logs) in Coreline, or is that kept elsewhere?
4. **Email.** Is email needed before the server is deployed, or is the in-app inbox enough until then?

**Owner's answers (2026-12-23).** 2: built-in automation comes before webhooks, worded as "change a field by a condition on the state of other fields, on its own entity and on other entities" (ADR-0087). 3: money tracking yes, as a separate later task. 4: email notifications not now. Question 1 was settled by ADR-0076 (Trash).

---

## Why this document

The owner knows ShotGrid well and says Coreline is still far from it, both in look and in function. The Sight review track (R0–R5) is finished, so continuing Coreline itself is now the priority.

This document goes area by area and says:
- what Coreline has today;
- what is missing;
- what the "Coreline way" should be.

Following AGENTS.md, it does not copy ShotGrid feature for feature. We keep what is good, rethink what is awkward, and skip what is outdated.

The owner asked for special attention to three parts of the entity page. They are specified in detail first, in section F:
- the left Filters panel;
- linked (deep) fields;
- per-column summaries.

Scope: desktop. Screenshots are 1440×900, with two at 1920×1080. Per the owner, the phone is not a planning area now. AGENTS.md rule 8 is kept only as "do not break the phone layout".

## How it was checked

A fresh local server (PostgreSQL 16, server and media worker) built from `main` at `96d87fc`, with the starter schema of ADR-0044. The demo data was created through the public API only:
- the project "Northern Lights" with 2 episodes, 3 sequences, 8 shots and 6 assets;
- 8 pipeline steps;
- 50 tasks with assignees, dates, bids, priorities and `upstream_tasks` dependencies;
- 18 versions with real media, processed by the worker;
- 2 playlists, notes with replies, and time logs;
- 7 people with logins, and a second project in bidding.

Every main screen was driven with Playwright in Chromium. Screenshots are in [`shotgrid-parity/`](shotgrid-parity/).

The comparison is against ShotGrid as a working tracker:
- project overview and canvas pages, global and project navigation;
- entity pages with tabs and the info panel, and the grid with its filters panel;
- linked fields, summaries, task rollups and pipeline step columns;
- task templates and the Gantt;
- My Tasks, the Inbox and Notes;
- the Media app, playlists and the Screening Room;
- People and bookings, time logs, reports;
- project templates, permissions and the page designer.

Source checks:
- `components/entity/facets.js` and `ct-filter-dialog.js` (the filters);
- `apps/server/src/data/columns.ts` (ADR-0020, linked columns);
- `apps/server/src/data/query.ts` (`groupCounts`);
- `packages/shared/src/filter` (the filter language).

## Summary

**The data core is ahead of ShotGrid.** Coreline already has:
- realtime everywhere;
- one filter language, with paths through links and relative dates;
- permissions enforced on the server, and a journal with undo;
- fast filters;
- linked columns and summaries on the server (ADR-0020);
- path templates and publishing, and DCC panels;
- a review player (Sight) that is better than ShotGrid's.

**The gap is almost entirely in the web client.** The server can do much more than the screens show:
- ADR-0020 path columns, summary columns and pivots are not reachable in the grid at all. The client uses `columns` only for thumbnails.
- The filter panel is a small popover: at most six fields, only status, choice and single-link fields, no search, and no way to add a field.
- The grid footer shows only "Records: N".
- There is no project overview, no pipeline step columns, no task templates, no Gantt and no reports.

So the first stages bring the entity page (filters, deep fields, summaries, step columns) to ShotGrid level and beyond. That is where a ShotGrid user spends their day.

---

## F. The entity page: filters, linked fields, summaries (owner's priority)

### F1. The Filters panel

#### How ShotGrid does it

The left **Filters panel** of any entity page (Shots, Assets, Tasks, Versions) is the main way people slice a grid.

- **Docked, collapsible.** It sits on the right of the grid (the filter button is on the right of the toolbar), opens and closes with one button, and stays open across pages. Each field is a collapsible section.
- **Quick filters (facets).** By default a section is shown for the most useful fields: Status, Pipeline Step, Assigned To, Type, Sequence, Tags. Each section lists the field's values **with record counts** and a **checkbox** per value.
  - Status values show their color icon.
  - Entity values (people, sequences) show their names.
  - Empty values appear as "(none)".
- **Combining.** Several values ticked in one section combine with **OR**. Sections combine with **AND**. This rule covers almost every everyday question, for example "Animation or Lighting, in progress or pending review, assigned to Anna".
- **Counts react.** When a section is ticked, the counts in the other sections are recomputed for the filtered set, so the panel always answers "how many if I add this".
  - Values with zero matches are shown greyed or hidden.
  - A section's own counts ignore its own selection, so you can still see what you would get by ticking another value.
- **Search inside a section.** Long value lists (people, shots, tags) have a search box and "show more".
- **"More fields" / add a filter section.** Any field of the entity can be added as a section, including fields through links, for example "Link > Sequence" on Tasks, or "Entity > Shot > Status" on Versions.
  - Number and date fields get range inputs or presets ("today", "this week", "in the last 7 days", "overdue").
  - Text fields get a "contains" box.
- **Advanced filters.** Under the quick filters is a condition builder (field, operator, value), with "any" or "all" and nested groups. It is ANDed with the quick filters.
- **Summary and chips.** Above the grid, the active filter is shown as a short summary ("Filtered by: Status, Pipeline Step") with a clear-all button. Each section's header shows how many values are ticked.
- **Saved into the page.** The filter, columns, sort and grouping are saved as a page view (personal, or shared to the project). The page menu switches views.

What is awkward in ShotGrid:
- counts are slow on big projects;
- the panel cannot be keyboard-driven;
- linked-field sections are buried in a long nested menu;
- the panel and advanced filters can contradict each other without any visible sign;
- saving a view also saves unrelated column widths.

#### What Coreline has today

A **Filter popover** opens from the toolbar ([`filter-facets-desktop.png`](shotgrid-parity/filter-facets-desktop.png)). What already works:
- accordion sections with checkboxes and counts, from `/api/group-counts`;
- OR within a section and AND across sections;
- a section's counts leave out its own selection, the ShotGrid behaviour;
- counts reload for open sections after each change, with late answers dropped;
- "Show more";
- Ctrl+click to tick several values and apply them once;
- "Clear all";
- an "Advanced filter…" button that opens the condition builder ([`filter-builder-desktop.png`](shotgrid-parity/filter-builder-desktop.png)). The builder has all / any, nested groups, every operator of the filter language and relative dates.

Gaps:

| ShotGrid panel | Coreline today |
|---|---|
| Docked side panel that stays open | Popover that closes on click outside; it covers the inspector |
| Any field as a section ("More fields") | Fixed: the first 6 fields among `status`, `enum`, `entity` (`facetFields`, `MAX_FACETS = 6`) |
| Assigned To, Tags, Reviewers (multi-value fields) | Not offered: `multi_entity`, `tags` and `multi_enum` are not facet types, and `/api/group-counts` refuses them (`GROUPABLE` in `query.ts`) |
| Fields through links (Link > Sequence) | No path sections; `group-counts` takes only a field of the type itself |
| Date and number ranges, presets | None (dates and numbers only in the builder) |
| Search within a section | None |
| Zero-count values greyed or hidden | Not handled consistently |
| Filter summary and chips above the grid (the owner chose no chips: a highlighted Filter button, its right-click / long-press menu clears) | Only a count on the button ("Filter (1)") |
| Live counts when other people change data | Counts load once per open and change; realtime deltas do not refresh them |
| Saved views menu | Views exist on the server (ADR-0021) but the grid has no menu |

#### The Coreline way

**A ShotGrid-class panel, faster and on one filter language.**

1. **Docked panel.** It sits on the **right** of the grid, as in ShotGrid (owner's correction), and is resizable. Open / closed and width are kept in the page config, as the inspector is.
   - The toolbar button toggles it, and `F` focuses it.
   - Below 900 px it falls back to today's popover, so the phone layout keeps working.
2. **Sections are data.** The page config holds an ordered list of sections: `{ field: "<path>", kind?: "values" | "range" | "text", open: bool }`.
   - The panel shows a **default set of basic fields**, not every field: a type can have many, and most are not needed there.
   - The default set per type is **data**: the studio setting `ui.filterSections` (`{ "<type>": ["status", "step", "assignees", ...] }`, readable by every signed-in user, edited by administrators; ADR-0048). A type without an entry falls back to a ranking of its fields (status, then step / links, then choices, then people, then tags; today's `facetFields`, capped at six).
   - An admin can later set a **project default** per type (with the role layouts of stage P12).
   - A person can add, remove and reorder sections; the chosen list is part of the page config and saved views. The server counts any requested set of sections in one batch call.
3. **"Add filter section".** A field picker that is the **same nested picker as the column picker** (F2): fields of the type, and fields through single links, hop by hop ("Link ▸ Shot ▸ Sequence ▸ Status"). Search runs across all levels.
4. **Section kinds by field type:**
   - status, enum, checkbox, entity, multi_entity, tags, multi_enum, and text with few distinct values → **value list** with checkboxes and counts, a search box when there are more than 8 values, colored status chips, and "(none)";
   - date, datetime → **range** with presets: overdue (before today, and status not final), today, this week, next 7 days, last 7 days, no date, plus a custom from / to. The presets reuse the filter language's relative dates;
   - number, duration, percent → **min / max** inputs, with a small histogram from bucketed counts;
   - text, longtext → **contains** box.
5. **Combination rule, shown in the UI.** OR within a section, AND across sections, and AND with the advanced filter.
   - The advanced builder stays as the last section, "Conditions (2)".
   - Its conditions are listed inline as chips, so the panel never hides a part of the filter.
6. **Mapping to the one filter language** (rule 4). The panel state is `{ sections: { path: values | range | text } }`, kept next to `filter` in the grid state, and compiled into the filter tree, which is the only thing sent to the server, the realtime view and saved views:
   - value list on a single field → `{ field: path, op: "in", value: [...] }`, plus `is_null` for "(none)";
   - value list on a multi-value field → `{ field: path, op: "contains_any", value: [...] }`. Already in the language.
   - range → `between`, or `gte` / `lte`, or the relative date operators;
   - text → `contains`.

   Today's `facets` state (`{ [fieldKey]: values[] }`) becomes the value-list case of this structure. A stored config migrates by reading the old key.
7. **Counts: `/api/group-counts` extended.** The handler today groups only by a field of the type itself and only for `GROUPABLE` types. Three server changes, each with tests in both filter implementations where they touch the language:
   - **multi-value fields**: `multi_entity`, `tags` and `multi_enum` are grouped by element (`jsonb_array_elements`, or the multi-link table). A record counts once per value, and records with no value give one `null` group;
   - **paths**: `field` may be a link path (`entity:shot.sequence`). The joins are the ones the filter compiler already builds. Each hop goes through the reader's permissions, and a hidden record counts as `null`;
   - **buckets** for dates and numbers: `{ field, bucket: "day" | "week" | "month" | { width } }`, for the histogram and the date presets' counts. Dates are counted in the reader's `timeZone`.
   - **Batch**: `POST /api/group-counts` takes `fields: [...]` and answers all open sections in one round. Each section is computed with its own selection left out of the filter, as the client does now.
   - The budget: 10 sections on a 100k-row project under 150 ms for indexed (fast filter) fields. Non-indexed fields are marked as "slow" in the picker, as the admin's fast-filter switch does.
8. **Live counts** (rule 5). The panel subscribes to the same realtime view as the grid. On a delta it marks the counts stale and refreshes open sections, debounced to once per second, never on every event.
9. **No chips over the grid (the owner's correction, 2026-12-07).** The Filter button is highlighted, with the number of active parts ("Filter (2)"), whenever a filter applies; what is ticked is seen in the panel itself. "Clear all filters" and the advanced builder are in the button's own menu: right-click, or a long press on a touch screen. "Save view" comes with the views menu (point 10).
10. **Views.** A view menu next to the type title: personal and shared views, "Save", "Save as…", "Set as project default".
    - A view stores filter, panel sections, columns (including linked and summary columns), sort, grouping and summaries.
    - Column widths stay personal. This fixes the ShotGrid annoyance where saving a view also saves your widths.
    - The ADR-0021 definition (`{ filter, sort, fields, columns, groupBy }`) is extended with `panel` and `summaries`, checked against the author's permissions when saved.
11. **Keyboard.**
    - Up / Down move between values, Space ticks a value, and typing searches.
    - `Esc` returns focus to the grid.
    - Ctrl+click keeps today's "collect, then apply" behaviour.

Acceptance:
- On Tasks, a coordinator ticks Step = Animation, Assigned To = Anna, Due = this week, and Link ▸ Shot ▸ Sequence = SQ010.
- The other counts update after each tick.
- A change made by someone else updates the counts within a second.
- The view is saved and shared, and reopening it restores the panel.

Size **L**. Value **very high**, rank 1.

### F2. Linked (deep) fields as columns

#### How ShotGrid does it

The column picker ("Fields" menu, or "+" at the end of the header) lists the type's fields. Every link field has a submenu of the linked type's fields, and so on through several hops.
- Examples: on Versions, Entity ▸ Shot ▸ Sequence ▸ Status; on Tasks, Link ▸ Shot ▸ Cut In.
- The column header reads "Sequence > Status".
- Such columns can be sorted, filtered and grouped in most cases.
- Multi-entity hops are not followed.
- ShotGrid also has **query fields**, server-side summaries of child records, defined by an admin as fields. They are slow on big pages.

What is awkward: the nested menus are long and have no search, deep fields are not editable, and query fields are a separate, admin-only concept.

#### What Coreline has today

On the server (ADR-0020, `columns.ts`):
- **Path columns** `{ path: "entity:shot.sequence.status" }`:
  - single links only;
  - no hop limit beyond the filter language's validation;
  - type hints for polymorphic links;
  - one query per hop for the page;
  - permission-checked on each hop (a hidden hop gives null).
- **Summary columns** (count, count_distinct, sum, avg, min, max, breakdown, list, latest, with a filter, which also gives pivots).
- At most 20 columns per query.
- Realtime `columns_stale` notices, after which the client refreshes the visible rows with `/api/columns`.
- Saved views can store `columns`.

In the web client: **none of this is reachable.** The grid's Fields menu lists only the type's own fields. The client sends `columns` only for thumbnails (`lib/thumbnails.js`). Two more limits:
- **Filters and sorts can use paths, but sorts and grouping cannot use a column.** ADR-0020: "Columns cannot be used in filters or sorts".
- **Grouping by a path is not supported** by `group-counts` or by client-side grouping.

#### The Coreline way

1. **One nested field picker**, shared by "Add column", "Add filter section", "Group by", "Sort by" and the summary editor.
   - A tree of the type's fields, where each single link expands into the target type's fields (polymorphic links first ask for the type: "Link ▸ Shot | Asset").
   - Multi links expand only for summary columns (F3), not for path columns.
   - **Search** runs across levels ("seq status" finds Link ▸ Shot ▸ Sequence ▸ Status).
   - Recently used paths are shown first.
   - Depth is capped at 4 hops in the UI; the server stays generic.
2. **Path columns in the grid.**
   - Header "Sequence ▸ Status", with a link-chain tooltip.
   - The cell uses the target field's view from the `ui/fields.js` registry. For example a status pill: clicking it **edits the linked record** if the reader may edit it, with a 409 conflict check against that record's version.
   - Stored in the page config and views as `{ path }` column specs.
3. **Sort, filter and group by paths.**
   - **Filter**: already supported by the filter language. The panel (F1) adds path sections.
   - **Sort**: the query layer sorts by a path through left joins, single links only, with the same permission guards as the filter compiler. Within a page the order is exact.
   - **Group**: client-side grouping already works on loaded records. It gets path values from the column data, up to its existing record limit. Group counts in the panel use the `group-counts` paths of F1.
4. **Realtime.** Already designed: `columns_stale` → `/api/columns` for the visible rows. Add per-type debouncing, so a burst of task edits refreshes once.
5. **Limits made visible.** The picker shows the column budget (20 per view), and paths through non-indexed fields carry a "slow on big projects" hint.

Acceptance:
- On Versions, add "Entity ▸ Shot ▸ Sequence ▸ Status" and "Task ▸ Due date".
- Sort by the second column and group by the first.
- Change the sequence's status in another tab: the column updates without a reload.
- A user who may not see sequences gets empty cells and no error.

Size **M**. Value **very high**, rank 2.

### F3. Summaries per column and per group

#### How ShotGrid does it

Each column has a "summary" setting, shown in a summary row at the bottom of the page and in each group header when grouped. The choices depend on the field type:
- **Any field**: record count, or count of records with a value.
- **Numbers and durations**: sum, average, min, max.
- **Dates**: earliest, latest, range.
- **Status**: **percentage of a chosen status** ("% final"), or a **status breakdown bar** (colored segments per status, with counts on hover).
- **Entities / text**: count of distinct values.

Summaries follow the page filter, are saved with the page, and are computed for the whole result set, not only the visible rows. On big pages they are slow, and they are recomputed only on a page refresh.

#### What Coreline has today

- **Summary columns down the links** (ADR-0020) exist on the server: a shot row can show "count of its tasks", "breakdown of task statuses" or "sum of bids". There is no UI.
- **Grid footer**: "Records: N · Selected: N · Live". No per-column summaries.
- **Group headers**: label and count only ([`tasks-grouped-desktop.png`](shotgrid-parity/tasks-grouped-desktop.png)).
- `/api/group-counts` gives value counts for one field. There is no aggregate endpoint (sum, avg, min, max) over a filtered set.

#### The Coreline way

Two different things, kept apart in the UI:
- **Row summaries** (per record, down the links): "this shot's 5 tasks: 3 final". These are ADR-0020 summary columns, added through the column picker as "Summary of linked Tasks ▸ Status ▸ breakdown".
- **Column summaries** (over the rows of the page or group): "sum of bids for these 50 tasks". These are new.

1. **Column summaries as data in the page config and views:** `summaries: { <column key>: { op, value? } }`.
2. **Operations by field type** (the menu shows only those that apply):

   | Field type | Operations |
   |---|---|
   | any | count, count with value, count empty |
   | number, duration, percent, currency | sum, avg, min, max |
   | date, datetime | earliest, latest, span |
   | status | breakdown bar (default), % of chosen statuses ("% final or approved") |
   | enum, checkbox | breakdown, % of chosen values |
   | entity, multi_entity, tags, text | count distinct |
   | path columns | as the target field |
   | row-summary columns (numbers) | sum, avg, min, max of the per-row values (computed on the client from the loaded column values; marked "visible rows" when not all are loaded) |

3. **Where they show:**
   - a **sticky summary row** at the bottom of the grid, aligned with the columns;
   - the same cells in **each group header**, so grouped by step you see per-step sums and status bars;
   - nested groups summarize their own subset.
4. **Server: `POST /api/aggregate`** `{ type, filter, aggregates: [{ key, field | path, op, values? }], groupBy?: [path, ...] }`.
   - Returns totals and, with `groupBy`, a row per group.
   - It compiles to one SQL query with `GROUP BY GROUPING SETS` (the totals and each group level in one pass), through the same permission layer as `queryRecords`.
   - Hidden records are not counted (rule 3), and hidden fields cannot be aggregated.
   - Breakdowns reuse the `group-counts` code.
   - `/api/group-counts` stays as a thin wrapper.
   - **One computation path for counts:** the filter panel's counts, the group headers, the summary row and the charts (stage P10) all call `aggregate`.
5. **Whole result, not the page.** Summaries cover every record that matches the filter, not only the loaded rows. Client-side grouping is limited to `GROUP_LIMIT` records; above that, grouped summaries come from `groupBy` on the server.
6. **Realtime.** The grid's realtime view triggers a debounced re-aggregate (at most once per second while deltas arrive). A change in a linked type that a path summary depends on uses the existing `columns_stale` signal.
7. **Status breakdown display.**
   - A thin bar of status colors, with per-status counts on hover.
   - Clicking a segment adds that status to the filter panel.
   - The same component is used in group headers, on the overview page (stage P5) and in step columns (stage P3).
8. **CLI.** `coreline aggregate TYPE --filter … --agg bid:sum --agg status:breakdown --group step` (ADR-0012).

Acceptance:
- On Tasks, grouped by step: each group header shows the sum of bids, the earliest start, the latest due date and a status bar, and the summary row shows the same for all 50 tasks.
- Ticking a status in the panel updates all of them.
- A user who sees only their own tasks gets sums over their own tasks.
- On 100k tasks, grouped by step, the server answers under 300 ms on fast-filter fields.

Size **M–L**. Value **very high**, rank 3.

---

## (a) Look and feel, UX

### A1. Global navigation and project bar

Today:
- The top bar holds Inbox, My Tasks, Projects, People, Studio (admin) and global search.
- The project bar lists every enabled type alphabetically: Assets, Episodes, Notes, Playlists, Published Files, Sequences, Shots, Tasks, Time Logs, Versions ([`shots-desktop.png`](shotgrid-parity/shots-desktop.png)).

Gap:
- ShotGrid's project nav is ordered by production logic (Overview, Assets, Shots, Tasks, Media, Schedule), and its project switcher is always at hand.
- Here Notes, Published Files and Time Logs have the same weight as Shots, and there is no switcher.

Coreline way:
- The project bar order is **data**: per project, set by an admin and seeded by the starter template.
  - Default: Overview · Shots · Assets · Tasks · Versions · Playlists · Notes · Schedule, then "More…".
  - Types the reader cannot see stay hidden.
- The project name becomes a switcher, with recent projects first.

Other screens for reference: the project list ([`projects-desktop.png`](shotgrid-parity/projects-desktop.png)), the cards view ([`assets-cards-desktop.png`](shotgrid-parity/assets-cards-desktop.png)) and playlists ([`playlists-desktop.png`](shotgrid-parity/playlists-desktop.png)).

Size **S**. Value **high**.

### A2. Grid density, typography, status pills

Today:
- 54 px rows with a 76 px thumbnail: about 13 rows fit at 900 px and 17 at 1080 px ([`tasks-desktop.png`](shotgrid-parity/tasks-desktop.png), [`tasks-1920.png`](shotgrid-parity/tasks-1920.png)).
- Monospace for names, dates and numbers.
- Status pills show the full label and get truncated ("Pending revi…", "Waiting to st…").
- The frame rate prints as `24.000`, and "Frame count" stays empty although the media's duration is known ([`versions-desktop.png`](shotgrid-parity/versions-desktop.png)).
- At 1920 px the shot grid leaves a third of the width empty, because columns do not grow ([`shots-1920.png`](shotgrid-parity/shots-1920.png)).

Coreline way:
- **Three densities** per person: compact (28 px, small thumbnail, the default on a mouse), comfortable (40 px) and media (54 px, and the cards view). It is a token change plus thumbnail sizes (ADR-0034).
- **Proportional sans** for content. Monospace only for codes, frame numbers and timecode.
- **Status pill**: in compact density, a colored chip with the short key (`ip`, `rev`); otherwise the full label, and the full label on hover.
- **Number fields** use their `decimals` setting.
- **Frame count** is filled by the worker from the media.
- **Wide screens**: the last text column takes the free width, plus a "fit columns" action.

Size **M**. Value **high**: most of "it does not look like ShotGrid".

### A3. Record page (the "detail page")

Today:
- A header with the thumbnail, name, status, a small box of 3 to 4 key fields, and task chips per step.
- Tabs: Activity & Notes, Notes, one tab per linking type, All Fields ([`shot-page-desktop.png`](shotgrid-parity/shot-page-desktop.png), [`version-page-desktop.png`](shotgrid-parity/version-page-desktop.png), [`task-page-desktop.png`](shotgrid-parity/task-page-desktop.png), [`asset-page-desktop.png`](shotgrid-parity/asset-page-desktop.png)).
- A shot's activity shows only "Created this Shot". Notes on its versions do not appear.

Coreline way:
- **Info panel.** Fields in a side panel (today's inspector, reused). Tabs fill the main area.
- **Rolled-up activity.** The stream of a shot also shows events of its tasks, versions and notes. It is a journal query over the record's links, permission-filtered. Entries show:
  - status changes as pill → pill;
  - new versions with a playable thumbnail;
  - notes with their replies.
- **Notes roll-up.** A note about a version also shows on the version's shot and task. This is a query, not a copy (as ADR-0028 did for thumbnails).
- **Child tabs** are ordinary grids with the filter panel, linked columns and summaries of section F. Tasks are sorted by step order. Versions have a "latest per task" switch and cards.

Size **M**. Value **high**.

### A4. My Tasks and Inbox

Today:
- My Tasks is a list of the reader's tasks with status and due date, and the task page on the right ([`my-tasks-desktop.png`](shotgrid-parity/my-tasks-desktop.png)).
- The Inbox lists "X created a Note: subject", and the right side stays empty until a click ([`inbox-desktop.png`](shotgrid-parity/inbox-desktop.png)).

Coreline way:
- **My Tasks**:
  - groups by Overdue / Today / This week / Later (or by status, or by project);
  - shows the entity's thumbnail;
  - has a status pill you can change in place and "log time".
- **Inbox**:
  - each item shows the note body, the thumbnail of what it is about, and the project;
  - filters: Mentions / To me / Following / All;
  - the first unread item opens on load;
  - keyboard triage (j/k, e = done).

Size **S–M**. Value **high** for artists.

### A5. Notes pages

Today:
- A notes list filtered by status ([`notes-desktop.png`](shotgrid-parity/notes-desktop.png)).
- A note page with replies ([`note-page-desktop.png`](shotgrid-parity/note-page-desktop.png)).
- "About" is plain text, and attachments, To and Cc are not shown.

Coreline way:
- **Note cards** with the linked record's thumbnail, clickable links, To and Cc chips, and attachments (pictures inline).
- **The composer** has @mentions, attachment upload (the resumable uploads exist), several links per note, and a pasted screenshot becomes an attachment.

Size **M**. Value **medium–high**.

### A6. Review and screening

Today: Sight's player with drawing, notes, compare and 3D, and playlist screening with an item strip and "play through" ([`review-desktop.png`](shotgrid-parity/review-desktop.png), [`review-notes-desktop.png`](shotgrid-parity/review-notes-desktop.png), [`screening-desktop.png`](shotgrid-parity/screening-desktop.png)). This is already better than ShotGrid's Screening Room for a small studio.

Gaps:
- the version status cannot be changed from the player;
- there is no dailies mode (a note per item while the playlist plays);
- there is no session notes summary to send out;
- compare does not default to the previous version.

Size **M**. Value **medium**.

### A7. Admin panel

Today: complete for schema, status lists, projects, users, groups, roles, journal, notifications, storage and settings ([`admin-types-desktop.png`](shotgrid-parity/admin-types-desktop.png), [`admin-fields-desktop.png`](shotgrid-parity/admin-fields-desktop.png), [`admin-project-desktop.png`](shotgrid-parity/admin-project-desktop.png), [`admin-roles-desktop.png`](shotgrid-parity/admin-roles-desktop.png), [`admin-users-desktop.png`](shotgrid-parity/admin-users-desktop.png)). Lists are long, with large rows and no search.

Coreline way:
- search on every list, and denser rows;
- "View as user" (the server has `GET /api/admin/users/:id/access`);
- forms for the studio models: the task model (ADR-0058) and the workload model (ADR-0064), JSON through the CLI until then. The pipeline configuration already has its forms (Admin → Project configuration, ADR-0051).

Size **S–M**. Value **medium**.

---

## (b) Missing functionality

### B1. Project overview page

Today: none. `/projects/:id` redirects to the first type, Assets ([`assets-desktop.png`](shotgrid-parity/assets-desktop.png)).

ShotGrid lets admins assemble canvas pages from widgets. It is flexible but slow, and most studios keep the default page.

Coreline way: **a fixed, smart overview**. Widgets are switched on and ordered as data in the project settings; there is no free-form canvas. Widgets:
- progress by step (status bars from `aggregate`, F3);
- shots and assets by status;
- overdue and due-this-week tasks;
- the latest versions strip;
- open notes;
- activity;
- the team.

Every widget is live, and every widget is a saved view plus a display, so a click opens the grid with that filter.

Size **M**. Value **very high**.

### B2. Pipeline step columns and task status rollups

Today:
- The inspector and record page show per-step chips ("Animation: IP"), so the data path works.
- There are no step columns in the shot and asset grids, and the shot status is entered by hand.

ShotGrid shows a column group per pipeline step (status, assignee, due date) on shot and asset pages, with inline task edits. It is one of its most-used features.

Coreline way:
- **"Step columns"** in the nested picker (F2): pick steps and the task fields to show. They are built on ADR-0020 pivots (`latest` with a step filter), so they are permission-aware and realtime.
- Editing a cell edits the task. Clicking an empty cell offers "create the task" (from the template, B3).
- **Rollups as data.** A status field may get a rule such as "derived from its tasks". It is shown as a suggestion next to the field ("3/5 final" bar, using F3's component), with an optional automation that writes through the normal journaled path. No hidden writes by default.

Size **L**. Value **very high**.

### B3. Task templates

Today: none.

ShotGrid's templates are a set of step, task name and defaults, chosen by asset type. They are applied once, and changes do not propagate.

Coreline way:
- A `task_template` type in the starter schema. Its items are task name, step, bid and dependencies.
- Templates are chosen per type and value (`asset_type = char` → "Character").
- Applied on create, or to the selected rows, as one batch with undo.
- Re-applying adds only the missing tasks.
- Dependencies become `upstream_tasks`.
- CLI: `coreline tasks apply-template`.

Size **M**. Value **very high**.

### B4. Schedule / Gantt with dependencies

Today: tasks have start, due, bid and `upstream_tasks`, but there is no schedule view.

Coreline way (updated with the owner's answer 2):
- An optional **Gantt panel on the right of the tasks page**, docked like the inspector, not a separate app or view mode:
  - its rows are the grid's rows, in the grid's order and grouping, so the filter panel (F1) applies;
  - bars that can be dragged and resized (the two date fields are chosen as data, `start` and `due` in the starter schema);
  - **dependencies are drawn by dragging a line from one bar's edge to another bar**, which writes the task's dependency field (`upstream_tasks` in the starter schema; the field is data, not hardcoded);
  - dependency arrows, and warnings when a task starts before its upstream ends.
- An optional "shift dependents" as one bulk edit with undo (ADR-0017).
- Windowed rendering.

Size **L**. Value **high**.

### B5. People, bookings, workload

Today: people with departments, and nothing more.

Coreline way:
- A `booking` type (person, project or leave, from, to, percent).
- A **workload view**: people × weeks, from task bids, dates and bookings, with overbooking highlighted. Clicking a cell lists its tasks.

Size **M–L**. Value **medium**.

### B6. Time logs

Today: the `time_log` type exists (off by default).

Coreline way (the owner's answer 3: people add the time spent when they submit work; a separate entity like ShotGrid's TimeLog):
- the "submit work" flow (new version, status to review) asks for the time spent and writes a `time_log` record;
- log time from My Tasks, the task page and DCC panels;
- a weekly timesheet;
- bid vs. logged as summary columns (F2 / F3).

Size **S–M**. Value depends on the studio.

### B7. Reports and charts

Today: none.

Coreline way:
- **A chart is a saved view plus a chart type**, drawn from `aggregate` (F3): bar, stacked bar, line over time from journal aggregates, and burn-down.
- Charts are pinned to the overview.
- CSV and XLSX export from any grid.

Size **M**. Value **medium–high**.

### B8. Project templates and bulk setup

Today:
- "Copy settings and team" exists (ADR-0022).
- Episodes are off by default in a new project.
- There is no shot import from an edit.

Coreline way:
- **"New project from template"**: the template carries type and field switches, the pipeline configuration, task templates, the nav order, overview widgets, the default views with their filter panels, and roles.
- **Import** shots from CSV and EDL / OTIO. Re-import shows the cut changes as a diff.

Size **M**. Value **high**.

### B9. Shared layouts per role

Today: page layouts (columns, panel, inspector fields) are personal, kept in the browser.

Coreline way:
- Default views per project and role, stored on the server (ADR-0021 views marked "default for role X"). A personal layout still overrides.
- "View as user" to check.
- No free-form page designer.

Size **M**. Value **medium**.

### B10. Client review access (now: ADR-0098)

The owner (2026-12-25): "Можно сделать клиентский сайт. По аналогии с шотгридом", without email for now. ADR-0098: client accounts of their own kind, client groups per project, playlists (any configured container) shared with a group, a separate client site, decisions as a configured field that automation rules react to, client notes with an audience marker. Delivered in slices; slice 1 (accounts, sharing, scoping, CLI) is on `stage/p42-client-site`. Signed guest links stay out of scope; the ADR notes how they would plug in.

### Skipped on purpose

- **Free-form canvas page designer.** Replaced by the fixed overview with widgets as data (B1) and role layouts (B9).
- **Copy-on-write thumbnails and rollups.** Read-time columns instead (ADR-0028). Rollups stay explicit (B2).
- ~~**Query fields as admin-defined schema fields.**~~ Now planned, at the owner's request: ADR-0070 (computed per reader on read, filterable and sortable). Summary columns (ADR-0020) stay for ad hoc summaries.
- **ShotGrid Toolkit.** Replaced by path templates, publishing and the agent (ADR-0016, ADR-0018, ADR-0032).
- **Separate Media, Screening Room and RV apps.** One review screen (Sight) is used everywhere.
- **Python event daemons.** Journal-driven automations come later, as data.

---

## Recommended order of the next stages

Each stage is a few PRs. Each PR follows AGENTS.md: an ADR where the data model or the protocol is touched, tests, a CLI command for each new server capability, and an update of `docs/STATUS.md`.

The entity page comes first (the owner's three emphases plus density), because every later stage (overview, step columns, schedule, reports) reuses its picker, panel and aggregate endpoint.

| # | Stage | Content | Size | PRs |
|---|---|---|---|---|
| 1 | `stage/p1-…` | A1 nav order and switcher (ADR-0045, `stage/p1-nav`); A2 densities, type, status pills, number formats, wide-screen columns; page header and toolbar; frame count from the media (worker, may slip to a later PR) | M | 3 |
| 2 | `stage/p2-filter-panel` | F1: ADR; `group-counts` for multi-value fields, paths, buckets and batch, with CLI; docked panel with sections as data, value / range / text kinds, search, "add section", a highlighted Filter button with a clear menu (no chips, the owner's correction), live counts | L | 4 |
| 3 | `stage/p3-deep-fields` | F2: shared nested field picker; path columns in the grid with editing of the linked record; sort by path on the server; group by path | M | 3 |
| 4 | `stage/p4-summaries` | F3: ADR; `POST /api/aggregate` with grouping sets and CLI; summary row and group header summaries; status breakdown bar; saved views menu with panel and summaries | M–L | 3–4 |
| 5 | `stage/p5-step-columns` | B2: step columns on top of F2; create-task cell; rollup bar; optional status automation (ADR) | L | 3 |
| 6 | `stage/p6-task-templates` | B3: template type, apply on create and on selection, dependencies, CLI | M | 2–3 |
| 7 | `stage/p7-overview` | B1: project overview with widgets as data, on `aggregate` and views | M | 2–3 |
| 8 | `stage/p8-record-page` | A3: info panel, rolled-up activity and notes, child tabs as full grids | M | 3 |
| 9 | `stage/p9-artist-home` | A4 My Tasks and Inbox; A5 note cards, attachments, mentions; B6 time logs on submit (owner's answer 3) | M | 3–4 |
| 10 | `stage/p10-schedule` | B4: Gantt as an optional right panel of the tasks page, dependencies drawn edge to edge (owner's answer 2) | L | 3–4 |
| 11 | `stage/p11-setup-reports` | B8 project templates and EDL / CSV import; B7 charts and export | M–L | 4 |
| 12 | `stage/p12-people-dailies` | B5 bookings and workload, A6 dailies mode, B9 role layouts and the role setting for project default views (owner's answer 5) | L | 4+ |

## Questions for the owner

Asked on 2026-12-02 and answered the same day. The answers, in English, and what they change:

1. **Who is the first daily user to win over?** No "coordinator vs artist" split. We build general functionality for an administrator user now; access for other people is configured later by the administrator through roles.
   - Change: the stage order stays as it is. Every screen is built and checked as an administrator; role-specific defaults (B9) come later.
2. **Schedule depth?** Yes to a Gantt, with task dependencies drawn by dragging a line from one bar's edge to another task. Dependencies are fields on tasks (schema is data). The Gantt is an optional panel on the right side of the tasks page, not a separate app.
   - Change: B4 is a docked panel of the tasks grid (like the inspector), sharing its rows, filter and grouping, not a separate view mode. A drag from a bar's edge to another bar writes the dependency field (`upstream_tasks` in the starter schema, chosen as data, not hardcoded). Capacity and bookings (B5) are not needed at the same time.
3. **Hours?** Yes. People add the time spent when they submit work. It is a separate entity, like ShotGrid's TimeLog.
   - Change: B6 moves from stage 12 to stage 9: the "submit work" flow (a version, a status change) asks for time spent and writes a `time_log` record. The starter `time_log` type is switched on by default.
4. **Clients without an account?** Later, as a separate task.
   - Change: B10 stays out of the stages.
5. **Who may change a project's default views for others?** A role setting, but not now: build it for the administrator.
   - Change: in stage 4, "Set as project default" is offered to administrators only. A role permission for it comes with B9.
6. **The phone** is not a priority now. AGENTS.md rule 8 is kept only as "do not break the phone layout".
