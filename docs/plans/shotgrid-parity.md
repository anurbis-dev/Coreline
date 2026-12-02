# ShotGrid parity: gap analysis and plan

Date: 2026-12-02. Status: proposal for the owner. No code changes in this branch.

## Why this document

The owner (who knows ShotGrid well) says Coreline is still far from ShotGrid in look and in function. The Sight review track (R0–R5) is finished, so continuing Coreline itself is now the priority. This document says, area by area, what Coreline has today, what is missing, and what the "Coreline way" should be. Following AGENTS.md, it does not copy ShotGrid feature for feature: we keep what is good, rethink what is awkward, and skip what is outdated.

## How it was checked

- A fresh local server (PostgreSQL 16, server, media worker) built from `main` at `96d87fc`, with the starter schema of ADR-0044. Demo data was created through the public API only. It holds:
  - the project "Northern Lights" with 2 episodes, 3 sequences, 8 shots and 6 assets;
  - 8 pipeline steps, and 50 tasks with assignees, dates, bids, priorities and `upstream_tasks` dependencies;
  - 18 versions with real media (videos and pictures processed by the worker), 2 playlists, notes with replies, and time logs;
  - 7 people with logins, and a second project in bidding.
- Every main screen was driven with Playwright in Chromium at 1440×900 ("desktop") and 390×844 ("phone"). Screenshots are in [`shotgrid-parity/`](shotgrid-parity/), named `<screen>-desktop.png` and `<screen>-phone.png`.
- The comparison is against ShotGrid as a working tracker: project overview and canvas pages, global and project navigation, entity pages with tabs and the info panel, the grid, task rollups, pipeline step columns, task templates, Gantt, My Tasks, Inbox, Notes, Media / playlists / Screening Room, People and bookings, time logs, reports, project templates, permissions, and the page designer.

## Summary

The **data core is ahead of ShotGrid**. Coreline is realtime everywhere, has one filter language, permissions enforced on the server, a journal with undo, fast filters, linked columns and pivots on the server, path templates and publishing, DCC panels, and a review player (Sight) that is better than ShotGrid's.

The **gap is almost entirely in the web client**. The building blocks exist, but the screens a coordinator and a supervisor live in are not there yet:

- **No project overview.** `/projects/:id` opens the first type in alphabetical order, which is Assets.
- **No pipeline step columns** on the shot and asset grids. The server already supports them (ADR-0020 pivots), but the grid has no way to show them.
- **No task templates.** Tasks are created by hand, one by one.
- **No schedule** (no Gantt with dependencies), and no people or workload view.
- **No reports.**
- **Record pages are thin.** The activity stream shows only "Created", and notes from versions and tasks do not roll up to the shot.
- **The grid looks like a terminal.** Monospace everywhere, 54 px rows, truncated status labels, and no group or column summaries.

Look and feel can be fixed in two stages. The missing functionality needs about eight more stages.

---

## (a) Look and feel, UX

### A1. Global navigation and project bar

Today:
- The top bar holds Inbox, My Tasks, Projects, People, Studio (admin) and global search.
- The project bar lists every enabled type in alphabetical order: Assets, Episodes, Notes, Playlists, Published Files, Sequences, Shots, Tasks, Time Logs, Versions.
- On a phone the project bar is cut off after two types. See [`shots-desktop.png`](shotgrid-parity/shots-desktop.png) and [`shots-phone.png`](shotgrid-parity/shots-phone.png).

Gap:
- ShotGrid's project nav is ordered by production logic: Overview, Assets, Shots, Tasks, Media, Schedule. Its project switcher is always reachable.
- Here Notes, Published Files and Time Logs get the same weight as Shots, and there is no project switcher in the project bar.

Coreline way:
- The project bar order is **data**: per project, set by an admin and seeded by the starter template.
  - Default order: Overview · Shots · Assets · Tasks · Versions · Playlists · Notes · Schedule, then a "More" menu for the rest.
  - Types the reader cannot see are hidden, as now.
- The project name becomes a switcher (recent projects first).
- On a phone the bar becomes a horizontally scrolling strip with the current tab kept in view, plus a "More" sheet.

Size **S**. Value **high**: it is the first impression.

### A2. Grid density, typography, status pills

Today:
- 54 px rows with a 76 px thumbnail. About 13 rows fit on a 900 px screen, compared with 25 to 30 at ShotGrid's compact density.
- Monospace font for names, dates and numbers.
- Status pills show the full label and are truncated: "Pending revi…", "Waiting to st…".
- The frame rate prints as `24.000`. "Frame count" stays empty although the media's duration is known.
- See [`tasks-desktop.png`](shotgrid-parity/tasks-desktop.png) and [`versions-desktop.png`](shotgrid-parity/versions-desktop.png).

Gap:
- ShotGrid's compact grid, readable proportional type, and short status codes with a color icon.

Coreline way:
- **Three densities** per person: compact (28 px, small thumbnail), comfortable (40 px), and media (today's 54 px and the cards view). Compact is the default on a mouse, comfortable on touch. This follows ADR-0034's tokens, so it is only a token change plus thumbnail sizes.
- **Proportional sans for content.** Monospace only for codes, frame numbers and timecode.
- **Status pill**: a colored chip with the short key (`ip`, `rev`, `apr`) in compact density, and the full label in comfortable density and on hover. Every status already has a color in the status lists.
- **Number fields format by their settings**: an integer field shows no decimals.
- **Frame count is filled by the worker** from the media (first and last frame stay editable).

Size **M**. Value **high**: this is most of "it does not look like ShotGrid".

### A3. Grid power features: grouping, summaries, filters panel

Today:
- Grouping works, with several levels, collapsible groups and a count per group ([`tasks-grouped-desktop.png`](shotgrid-parity/tasks-grouped-desktop.png)).
- There is a filter dialog with nested groups and relative dates, inline edit, a batch bar, a cards view ([`assets-cards-desktop.png`](shotgrid-parity/assets-cards-desktop.png)), and an inspector panel.
- The footer shows only "Records: N".
- Saved views exist on the server (ADR-0021), but the grid has no picker for them.

Gap:
- ShotGrid has a summary row per group and for the whole page (count, sum of bid, status breakdown bar, min / max dates).
- It has a left filter panel with one-click facets ("Status: ip (12)").
- It has saved pages in a menu.

Coreline way:
- **Summaries as data in the page config**, computed from `group-counts` and sums on the server for the whole filter, not only for the loaded rows:
  - a summary line per group;
  - a sticky footer line with the same summaries;
  - a status breakdown drawn as a thin colored bar.
- **A facet panel**, collapsible on the left (`components/entity/facets.js` already exists): status, step, assignee and type with counts, each a click that adds a filter clause. On a phone it opens as a sheet.
- **A saved views menu** next to the type title: personal and shared, and "save as" (ADR-0021 is ready on the server).

Size **M**. Value **high**.

### A4. Record page (the "detail page")

Today:
- A header with the thumbnail, name, status, a small box of 3 to 4 key fields, and task status chips per step.
- Tabs: Activity & Notes, Notes, one tab per type linking here, All Fields. See [`shot-page-desktop.png`](shotgrid-parity/shot-page-desktop.png), [`version-page-desktop.png`](shotgrid-parity/version-page-desktop.png) and [`task-page-desktop.png`](shotgrid-parity/task-page-desktop.png).
- The activity of a shot shows only "Created this Shot". Notes written on the shot's versions do not appear on the shot.
- The Versions tab is a plain grid.

Gap:
- ShotGrid's entity page has a fields info panel on the side, and its activity stream rolls up notes, versions and status changes from linked tasks and versions, with thumbnails.
- Versions and tasks tabs have their own thumbnails and step order.

Coreline way:
- **Info panel.** A two-column page on desktop: the main area holds the tabs, and the side holds the fields panel (today's inspector, reused). On a phone the panel folds into the header.
- **Rolled-up activity.** The stream of a shot also shows events of its tasks, versions and notes. It is a journal query over the record's link closure, permission-filtered as always. Entries show:
  - status changes as "pill → pill";
  - new versions with a playable thumbnail;
  - notes with their replies, inline.
- **Notes roll-up.** A note "about" a version also shows on the version's shot and task. This is a query, not a copy (as ADR-0028 did for thumbnails).
- **Child tabs.** Tasks are sorted by step order. Versions have a "latest per task" switch and a cards mode.

Size **M**. Value **high**: supervisors live on these pages.

### A5. My Tasks and Inbox

Today:
- My Tasks is a list of the reader's tasks with status and due date, and the task page on the right ([`my-tasks-desktop.png`](shotgrid-parity/my-tasks-desktop.png)).
- The Inbox lists notifications as "X created a Note: subject", and the right side stays empty until an item is clicked ([`inbox-desktop.png`](shotgrid-parity/inbox-desktop.png)).

Gap:
- ShotGrid's My Tasks groups by due date or status, shows the entity's thumbnail, and allows status changes and time logging in place.
- Its Inbox shows the note body, thumbnail and project, and filters by "to me" and "mentions".

Coreline way:
- **My Tasks** groups by Overdue / Today / This week / Later (or by status, or by project), shows the shot or asset thumbnail, and has a status pill you can change in place and a "log time" button. On a phone it shows the list only, and the task page opens on tap.
- **Inbox**:
  - each item shows the note body, the thumbnail of what it is about, and the project;
  - filters: Mentions / To me / Following / All;
  - the first unread item opens on load;
  - keyboard triage (j/k, e = done).
- These two pages are the artist's home. The desktop launcher (ADR-0033) and DCC panels already show the same task list.

Size **S–M**. Value **high** for artists.

### A6. Notes pages

Today:
- A notes list filtered by status ([`notes-desktop.png`](shotgrid-parity/notes-desktop.png)).
- A note page with replies and "reply and set status" ([`note-page-desktop.png`](shotgrid-parity/note-page-desktop.png)).
- "About" is plain text, not a link. Attachments, To and Cc are not shown.

Coreline way:
- Notes appear as cards with the thumbnail of the linked version or shot, clickable links, To and Cc chips, and attachments: pictures inline, files as chips.
- The composer has @mentions (people and groups), attachment upload (the resumable uploads already exist), and links to several records.
- A pasted screenshot becomes an attachment.

Size **M**. Value **medium–high**.

### A7. Review and screening

Today:
- Sight's player with drawing, notes, compare and 3D ([`review-desktop.png`](shotgrid-parity/review-desktop.png), [`review-notes-desktop.png`](shotgrid-parity/review-notes-desktop.png)).
- Screening of a playlist with a strip of items and "play through" ([`screening-desktop.png`](shotgrid-parity/screening-desktop.png)). It works on a phone.

This is already better than ShotGrid's Screening Room for a small studio. Gaps for a dailies session:
- the version's status cannot be changed from the player;
- there is no "dailies mode" (a note per item, typed while the playlist plays);
- there is no summary of all notes of a session to send out afterwards;
- compare does not default to the previous version.

Size **M**. Value **medium**: the core is done.

### A8. Admin panel

Today:
- Complete for schema, status lists, projects, users, groups, roles (rule builder), journal, notifications, storage and settings ([`admin-types-desktop.png`](shotgrid-parity/admin-types-desktop.png), [`admin-fields-desktop.png`](shotgrid-parity/admin-fields-desktop.png), [`admin-project-desktop.png`](shotgrid-parity/admin-project-desktop.png), [`admin-roles-desktop.png`](shotgrid-parity/admin-roles-desktop.png)).
- Lists are long, with large rows and no search.

Coreline way:
- Search on every admin list, and denser rows.
- "View as user" (the server already has `GET /api/admin/users/:id/access`).
- The pipeline configuration editor, still JSON through the CLI (ADR-0016), gets a form.

Size **S–M**. Value **medium**: the admin is the owner.

---

## (b) Missing functionality

### B1. Project overview page (ShotGrid: Project Overview / canvas pages)

Today: none. `/projects/:id` redirects to the first type ([`assets-desktop.png`](shotgrid-parity/assets-desktop.png)).

ShotGrid lets admins assemble canvas pages from widgets. This is flexible but slow, and most studios keep the default page.

Coreline way: **a fixed, smart overview** with a few widgets an admin can switch on or off and reorder (data in the project settings, not a free-form canvas):
- progress by step (stacked status bars from `group-counts`);
- shots and assets by status;
- overdue and due-this-week tasks;
- the latest versions strip (playable);
- open notes;
- project activity;
- team.

Everything is live over the realtime views.

Size **M**. Value **very high**: it is the page the owner will judge by.

### B2. Pipeline step columns and task status rollups

Today:
- The inspector and record page show per-step chips ("Animation: IP", "Comp: WTG"), so the data path works.
- The shot and asset grids cannot show a column per step.
- A shot's status is entered by hand.

ShotGrid shows a column group per pipeline step (status, assignee, due date) on shot and asset pages, with inline edit of the task. This is one of its most-used features.

Coreline way:
- **"Step columns"** in the grid's Fields menu: pick steps and the task fields to show (status, assignees, due date). They are built on ADR-0020 pivots, so they are permission-aware and realtime. Clicking edits the task, not the shot.
- **Rollups as data.** A status field may get a rule such as "shot status = derived from its tasks". Two forms:
  - a computed suggestion shown next to the field (a "3/5 final" bar);
  - an optional automation that writes the status through the normal journaled path, configured per type.
- No hidden writes by default. This is unlike ShotGrid's fixed "task status rollup".

Size **L**. Value **very high**.

### B3. Task templates

Today: none. Every task is created by hand or by script.

ShotGrid has task templates (a set of step + task name + defaults, applied to an asset or shot, chosen by asset type). Its UI is awkward: templates are applied once, and changes do not propagate.

Coreline way:
- A `task_template` **entity in the starter schema**. Its items are task name, step, default duration or bid, and dependencies between items.
- Templates are chosen per type and per value (for example `asset_type = char` → "Character").
- Applied on create, or on demand to the selected rows ("Add tasks from template"), as one batch with undo.
- Re-applying adds only the missing tasks.
- The dependencies become `upstream_tasks`.
- A CLI command: `coreline tasks apply-template`.

Size **M**. Value **very high**: it is the daily setup work.

### B4. Schedule / Gantt with dependencies

Today:
- Tasks have start, due, bid and `upstream_tasks`.
- There is no schedule view.

ShotGrid's Gantt is functional but heavy (Flash-era heritage) and weak on phones.

Coreline way:
- **A "Schedule" view mode on any type** that has two date fields, next to table, cards and list:
  - rows grouped like the grid (by entity, step or person);
  - bars that can be dragged and resized, with arrows for dependencies;
  - warnings when a task starts before its upstream ends.
- An optional "shift dependents" when a bar moves, as one bulk edit with undo (ADR-0017).
- On a phone it becomes an agenda list.
- Windowed rendering, like the grid.

Size **L**. Value **high** for producers.

### B5. People, departments, bookings, workload

Today: People are records with a department. There are no bookings and no capacity.

ShotGrid has People pages, Bookings (vacation or another project), and a resource planner that is rarely loved.

Coreline way:
- A `booking` type (person, project or "leave", from, to, percent).
- A **workload view**: people × weeks, colored by booked days from task bids and dates and by bookings, with overbooking highlighted.
- Click a cell to see the tasks behind it.
- No separate resource-planning app.

Size **M–L**. Value **medium**, higher as the studio grows.

### B6. Time logs

Today: the `time_log` type exists (off by default) and can be edited in a grid.

Coreline way:
- Log time from My Tasks, the task page and the DCC panels.
- A weekly timesheet per person.
- Bid vs. logged as linked columns on tasks and shots (`sum` summaries exist).
- Optional "lock last week".

Size **S–M**. Value depends on the studio (see question 3).

### B7. Reports and charts

Today: none in the UI (`/api/group-counts` exists).

ShotGrid has a chart widget and CSV export. Its reports are limited and slow on big projects.

Coreline way:
- **A chart is a saved view plus a chart type** (bar, stacked bar, line over time, pie for small sets), drawn from `group-counts` and journal aggregates (status changes per day, versions per day, notes opened and closed).
- Charts are pinned to the project overview.
- CSV and XLSX export from any grid.
- Burn-down: final shots against the plan.

Size **M**. Value **medium–high** for producers and clients.

### B8. Project templates and bulk setup

Today:
- "Copy settings and team from another project" exists (ADR-0022).
- Episodes are off by default and had to be switched on by hand.
- There is no import of shots from an edit.

Coreline way:
- **"New project from template"**: a template project carries type and field switches, the pipeline configuration, task templates, the nav order, overview widgets, roles and default playlists.
- **Import** shots from CSV and EDL / OTIO (cut in and out, cut order). Re-import updates the cut as a diff.

Size **M**. Value **high** at every project start.

### B9. Permissions UX and page layouts per role

Today:
- Permissions are complete on the server, and the rule builder is in the admin panel.
- Page layouts (columns, inspector fields) are personal only, kept in the browser.

ShotGrid has permission groups and a page designer per role and project.

Coreline way:
- **Shared default layouts per project and role** (the grid config and record layout move to the server as saved views marked "default for role X"). A personal layout still overrides.
- "View as user" to check.
- Skip a free-form page designer.

Size **M**. Value **medium**.

### B10. Client review access (later)

ShotGrid has a separate Client Review Site.

Coreline way: a signed, expiring link to a playlist screening, with a guest name and notes into the mirror (ADR-0042). Not now, unless the owner needs it (see question 4).

Size **M**.

### Skipped on purpose

- **Free-form canvas page designer.** It is replaced by the fixed overview with switchable widgets (B1) and per-role layouts (B9).
- **Copy-on-write thumbnails and rollups.** Already replaced by read-time columns (ADR-0028). Rollups stay explicit (B2).
- **ShotGrid Toolkit and its configuration.** Replaced by path templates, publishing and the agent (ADR-0016, ADR-0018, ADR-0032).
- **Query fields** that are slow on big pages. Replaced by linked columns (ADR-0020).
- **Separate apps** for Media, Screening Room and RV. One review screen (Sight) is used everywhere.
- **Event-log triggers in Python daemons.** Webhooks and journal-driven automations come later, as data.

---

## Recommended order of the next stages

Each stage is a few PRs. Each PR follows AGENTS.md: an ADR where the data model is touched, tests, a CLI command for any new server capability, and an update of `docs/STATUS.md`. The order puts the coordinator's daily loop first (see, plan, set up), then planning, then reporting.

| # | Stage | Content | Size | PRs |
|---|---|---|---|---|
| 1 | `stage/p1-look` | A1 navigation order and switcher, A2 densities, type, status pills, number formats, frame count from media | M | 3 |
| 2 | `stage/p2-grid` | A3 group and footer summaries, facet panel, saved views menu | M | 3 |
| 3 | `stage/p3-step-columns` | B2 step columns with task inline edit; rollup bar; optional status automation (ADR) | L | 3–4 |
| 4 | `stage/p4-task-templates` | B3 task template type, apply on create and on selection, dependencies, CLI | M | 2–3 |
| 5 | `stage/p5-overview` | B1 project overview with widgets as data, live | M | 2–3 |
| 6 | `stage/p6-record-page` | A4 info panel, rolled-up activity and notes, child tabs | M | 3 |
| 7 | `stage/p7-artist-home` | A5 My Tasks grouping and in-place actions, Inbox previews and filters, A6 notes cards, attachments, mentions | M | 3 |
| 8 | `stage/p8-schedule` | B4 Gantt view mode with dependencies, drag, shift dependents, phone agenda | L | 3–4 |
| 9 | `stage/p9-project-setup` | B8 project templates, CSV / EDL shot import | M | 2–3 |
| 10 | `stage/p10-reports` | B7 charts as saved views, export, burn-down | M | 2–3 |
| 11 | `stage/p11-people` | B5 bookings and workload view, B6 time logging and timesheet | M–L | 3 |
| 12 | `stage/p12-dailies` | A7 dailies mode, status in player, notes summary; B9 role layouts | M | 3 |

Stages 1 and 2 change what the owner sees first and are low risk. Stages 3 to 5 close the functional gap a ShotGrid user notices in the first hour. Stages 8 to 12 can be reordered by the answers below.

## Questions for the owner

1. **Who is the first daily user to win over:** the coordinator or producer (grids, step columns, schedule), or the artist (My Tasks, DCC, notes)? This decides whether stage 7 moves before stages 3 to 5.
2. **Schedule depth:** is a task Gantt with dependencies (stage 8) enough, or do you need people capacity and bookings planning at the same time (stage 11)?
3. **Hours:** do your studios track or bill time per task? If not, time logs stay off and stage 11 shrinks to bookings.
4. **Clients:** do clients need to review playlists without an account within the next few months (B10)?
5. **Default look:** keep the dark, dense "pro tool" look with the changes above, or make a lighter theme closer to ShotGrid the default for new users?
