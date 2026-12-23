# ADR-0075: Gantt deadline control: dependency types and lag, milestones, summaries, critical path, baselines

- Status: accepted
- Date: 2026-12-22

## Context

The owner approved "Gantt deadline control" in four PRs, in this order:

1. dependency types (finish-to-start, start-to-start, finish-to-finish, start-to-finish) with a lag or lead in working days;
2. milestones;
3. group summary bars;
4. critical path and baselines.

Today a dependency is a link in the multi link field `tasks.model.dependencies` (ADR-0058): the task waits for the tasks listed, always finish to start, with no lag. `POST /api/tasks/schedule` with `shift: "dependents"` moves every waiting task by the amount the task it waits for moved (ADR-0059, ADR-0071). Items 1 and 2 change the data model; this ADR fixes them. Items 3 and 4 get their decisions in amendments when their PRs start.

## Options considered

Where a link's type and lag live:

1. **Dependency records of their own type** (`task_dependency` with predecessor, successor, type, lag). Generic paths work, but the dependency list stops being a value of the task: the cycle check, the schedule walk (a GIN `@>` query on the list, ADR-0071), the Gantt's arrows, filters such as "waits for X", templates (ADR-0058) and every existing database would move to the new records. A big migration, and the 200-dependent cascade would need a join per step.
2. **Attributes inside the multi link value** (`{ type, id, kind, lag }`). One value, one version. But every editor of the list (the table's link editor, imports, templates, the CLI, the agent) writes plain `{ type, id }` and would drop them, and the multi link type would carry meaning for one use.
3. **A companion field of a new field type, `link_terms`**, named by `tasks.model.dependencyTerms`: a list of `{ id, kind, lag }` for the links that are not plain finish-to-start. The dependency list stays what it is; the terms of a link not in the list are ignored. This is the pattern of ADR-0071's pauses: the value that other paths may leave behind is read against the value they own, so nothing goes out of step.

How milestones are marked:

1. **A milestone type** configured as data: a second scheduled type would need its own dependency field and the walk and the Gantt would cross types.
2. **A zero-length task by its dates** (start equals end): a one-day task looks the same.
3. **A checkbox field on the task type**, named by `tasks.model.milestone`.

## Decision

### 1. Dependency types and lag (PR 1)

- **A new field type `link_terms`.** A value is a list of `{ "id": n, "kind": "fs" | "ss" | "ff" | "sf", "lag": n }`: `id` a positive integer, `lag` a whole number of days from −365 to 365 (negative is a lead). It is stored sorted by `id`, one entry per id (a repeated id is refused), and entries that say finish-to-start with no lag are dropped, so an empty list (stored as null) means every link is plain. At most 1,000 entries. Filters: `is_null` and `is_not_null` only. Not imported, not sortable or groupable, not in forms; the table shows it as text (`#12 SS +2`). It is edited on the Gantt and with the CLI.
- **`tasks.model.dependencyTerms`** names a `link_terms` field of the task type. It needs `tasks.model.dependencies`. Like the other keys it reads as null for a reader who may not see the field; such a reader sees every link as finish-to-start with no lag, and their schedule moves treat the links so too (the walk reads tasks through the reader's permissions; applying terms they cannot see would leak them through the dates they produce).
- **Terms follow their links.** An update that changes the dependency list without the terms (the table, an import, the API) gets the terms of the removed links dropped in the same update and journal event (`pruneLinkTerms` in the write path), so a link added back later is plain. A writer who may not edit the terms field leaves them.
- **Existing links are finish-to-start with lag 0** by construction: a link with no entry is that. No data migration is needed. The starter schema gets the field `dependency_terms` and the model key; an existing server gets them with `coreline deps setup` (adds the field when missing and sets the key, both through the schema and settings paths, journaled) or in the admin panel.
- **Meaning, on date fields** (a date end is the task's last day; lag counts working days of the studio calendar with its holidays, `addWorkdays`). For a predecessor P and the task T waiting for it, with `w(d, n)` = `addWorkdays(d, n)`:
  - finish-to-start: T's start is after `w(P.end, lag)` (lag 0: the day after P's last day);
  - start-to-start: T's start is on or after `w(P.start, lag)`;
  - finish-to-finish: T's end is on or after `w(P.end, lag)`;
  - start-to-finish: T's end is on or after the day before `w(P.start, lag)` (T finishes by the time P starts).
  On date-time fields the lag is in calendar days and the bounds are instants: T.start ≥ P.end + lag, T.start ≥ P.start + lag, T.end ≥ P.end + lag, T.end ≥ P.start + lag.
  One pure function in `packages/shared/src/schedule.ts`, `linkBound`, gives the bound and the side of T it binds; `linkHolds` checks it. The server, the Gantt and the CLI use it.
- **The cascade.** `POST /api/tasks/schedule` keeps `shift: "none" | "dependents"` and adds `"push"`:
  - `dependents` (keeps the plan's gaps): a link's amount is how far the predecessor's side it starts from moved (its end for finish-to-start and finish-to-finish, its start for start-to-start and start-to-finish). Each walked task moves by the largest amount among its links whose predecessor moved or was walked, as before. The lag is kept because the gap is kept. A plain move is unchanged; a resize of the start now moves the tasks that wait for that start, and walks only when the terms field is configured.
  - `push` (deadline control, the usual planning tool's behaviour): a walked task moves later only as far as its links to moved or pushed tasks need, with their kind and lag, and never earlier. Tasks are taken in dependency order, each from its predecessors' new dates; a task that need not move leaves the tasks after it in place unless another link pushes them. A link that already did not hold before the move (an overlap set on purpose) is pushed only by what the move added to it, so moving a task earlier pushes nothing. With `days: "working"` a pushed task moves by working days (keeping its working length) to the first position that holds; otherwise by calendar days (whole days on date fields).
  - The walk, its locks, its limits and its one batch with one undo are those of ADR-0071. Walked tasks' terms are read from the stored rows the walk already loads.
- **Gantt.**
  - Arrows run from the predecessor's side to the waiting task's side: end to start, start to start, end to end, start to end. A link with a kind other than finish-to-start or a lag carries a small label (`SS`, `+2`, `FF −1`).
  - A bar is outlined when one of its links does not hold (`linkHolds`), instead of only "starts before the end".
  - Each arrow has a wider invisible hit line: a click or right-click on it (a long press on touch) opens the link's menu: "Edit link…" and "Remove link". The bar's menu lists the tasks it waits for, each with "Edit link…" and "Stop waiting". "Edit link…" opens a small form: type (four choices) and lag in working days (calendar days on date-time fields). It saves one update of the task: the terms field, and the dependency list on removal (a removed link's terms go with it), with the task's version, as one journal event.
  - Readers who may see the dependencies but not edit the terms field get "Stop waiting" only.
  - The page's "Move waiting tasks too" toggle becomes a choice: "Waiting tasks: don't move / keep gaps / push when needed" (`config.ganttShift`: `false`, `true` for keep gaps as before, or `"push"`).
  - The tooltip's "waits for" lines name the kind and lag when not plain.
- **CLI.** `coreline deps list ID`, `coreline deps add ID --on ID [--type fs|ss|ff|sf] [--lag N]`, `coreline deps set ID --on ID [--type ...] [--lag N]`, `coreline deps remove ID --on ID`, `coreline deps setup`; `coreline tasks schedule|move --shift push`.

### 2. Milestones (PR 2)

- **`tasks.model.milestone`** names a checkbox field of the task type. A milestone is a task with the box checked: it lives in the same type, dependency field and walk, so it links like a task and the cascade moves it like one. Its date is its end (its start, when it has no end); the Gantt draws a diamond on that day whatever its start says, and the server keeps start equal to end when it moves one.
- A task with a link of any kind to a milestone that does not hold (`linkHolds`), or whose end passes a milestone that waits for it, is flagged on the Gantt and in the tooltip ("misses milestone …"). Details in this ADR's amendment for PR 2.

### 3. Group summary bars and 4. Critical path and baselines

Decided in amendments when those PRs start. Fixed now: summaries are computed on the client from the loaded rows (no new stored data); a summary drag goes through the existing `moves` call (one batch, one event per task); the critical path uses the same `linkBound` as the cascade; baselines are stored data with a journal event per change and get their own amendment before any migration.

## Consequences

- One more field type, handled like `date_ranges` everywhere field types are switched on (values, filters, import, admin, formatting, forms); the typecheck keeps most of these honest.
- `shift: "dependents"` changes meaning only for links that are not finish-to-start; with none of those, every result is as before.
- `push` needs the waiting tasks in dependency order and their terms; both come from rows the walk already loads, so the cost stays the walk's (measured in PR 1).
- Terms of removed links are dropped by the write path, except for writers who may not edit the terms field; those entries are ignored while their link is absent.

## Amendment (2026-12-22): milestone details (PR 2)

Decision 2 fixed the model (`tasks.model.milestone`, a checkbox; the date is the end; a diamond; start kept equal to end; a missed link flagged). The details:

- **Setting.** `tasks.model.milestone` names a `checkbox` field of the task type; optional, independent of the other keys. It reads as null for a reader who may not see the field: they see every task as a task, and their moves treat milestones as tasks (the walk reads tasks through the reader's permissions, as for the terms). The starter schema gets the field `milestone` ("Milestone") and the key; an existing server gets them with `coreline milestones setup` (adds the field when the task type has no checkbox named so, sets the key, through the schema and settings paths, journaled) or in the admin panel (Task model → "Milestone").
- **The server keeps start equal to end, on every write path** (not only the Gantt's): `alignMilestones` in the write path, next to `pruneLinkTerms`, runs on the creates and updates of the task type that write its start, end or milestone field, and leaves the record a milestone with one date:
  - the date is the one the operation wrote: its end, else its start; when it wrote neither (the box was just checked), the stored end, else the stored start;
  - the other side is set to that date in the same operation and journal event, and a split task's pauses are cleared (a milestone has no parts; pauses the writer may not edit stay, outside the day where nothing draws them);
  - a create whose box defaults to checked counts as a milestone; derived creates (apply-on-create templates, ADR-0058) are aligned too;
  - only when start and end are fields of the same type (both dates or both date-times), and only for a writer who may edit both and see the milestone field (otherwise a move would reveal the box through the dates it gives); system writes (no access) are aligned too;
  - unchecking the box changes no date: the milestone becomes a one-day task (a zero-length one on date-times).
  So "Make milestone" is one update of the box alone; the CLI, the table, an import and the API all get the same result. Undo restores the dates the record had.
- **Schedule moves** (`POST /api/tasks/schedule`). For a caller who may edit both dates (otherwise a milestone moves as a task, as the write path leaves it). A milestone's span is its date on both sides (`linkBound` from either side reads it), in both cascades and in the push. A moved milestone moves its dependents by how far its date moved, for links from its start and its end alike. A walked milestone is shifted from its date (start and end both set to it); a pushed one moves until every link to it holds, as a task does.
- **Gantt.**
  - A milestone is a diamond on its day (on its instant on date-times), with its name beside it; it has no resize handles and no pauses: a drag moves it (in working days when the pane counts them, landing on a working day), and the arrow keys move it a day; it moves with a group like any bar. Arrows start and end at the diamond's points.
  - **Flagged tasks.** A task is flagged ("misses milestone …", a red outline, stronger than a late link's) when a link to or from a milestone loaded on the page does not hold (`linkHolds`): a milestone that waits for the task ("Misses milestone M": the task ends too late for it) or a milestone the task waits for ("Breaks its link to milestone M": it starts, or ends, before the milestone allows). The milestone itself keeps the late-link outline of PR 1. The tooltip lists each milestone missed; a milestone's tooltip shows its date and the tasks that miss it.
  - **Menus.** The bar's menu has "Make milestone" (a task with at least one date) or "Make a task" (a milestone), for a reader who may edit the box and both dates; one update, undo by its transaction. The menu of an empty part of a row (right click, long press on touch) has "New milestone on <day>", which opens the create dialog with the box checked, the day as start and end, and the row's link and group fields (as drawing a task does, ADR-0071) — offered only when the reader's create form has the box and both dates.
- **CLI.** `coreline milestones setup`; `coreline milestones list [--project ID]` (each milestone with its date and the tasks that miss it, computed with the shared `linkHolds`); `coreline milestones set ID [--off]` (one update of the box, aligned by the server).
- **Cost.** `alignMilestones` reads the setting (as `pruneLinkTerms` does) and, when an update of the task type touches a date or the box, the stored start, end and box of those records in one query by id. The 200-dependent cascade is measured with the key set.

## Amendment (2026-12-22): group summary bars (PR 3)

Decision 3 fixed that summaries are computed on the client from the loaded rows (no new stored data) and that a summary drag goes through the existing `moves` call. The details:

- **What a summary is.** When the tasks page is grouped (ADR-0034) and the Gantt is open, each group band draws one summary bar from the earliest start to the latest end of the group's tasks, its nested groups included, collapsed or not (a group row now carries its member ids, `GroupRow.ids`). A task with one date counts as that day; a task with neither is left out. A milestone counts as a point (its day on dates, its instant on date-times; on date-times a milestone's `from` equals its `to`), and is marked on the summary as a small diamond, so a group's deadlines show while it is collapsed. Dates being saved (a drag, the keys) count as drawn. A group with no dated task draws no summary. Pure function `summaryOf` in `lib/gantt.js`.
- **No progress fill in this PR.** A status list has no "done" meaning in the schema today (statuses are keys, labels and colors), and a percent field is not part of the task model. Inventing either would be a data-model change with its own ADR; the summary shows the span, the number of tasks and the milestones. Progress can be added when the task model names a progress source.
- **Tooltip.** The group's name, its first and last day, how many tasks it holds and how many have no dates (the native tooltip and the accessible name; a summary is not a task, so the task tooltip does not apply).
- **Drag.** A mouse drag of a summary moves every dated task of the group by the same days, as dragging a selection does (ADR-0071): `groupDrag` with mode "move" (a milestone moves whole, a split task keeps its pauses, an inverted bar is left out), working days counted from the summary's start when the pane counts them, the waiting tasks moving as the pane's "Waiting tasks" choice says. It is saved with `POST /api/tasks/schedule` `moves`: one batch, one event per task, one undo. While it is saved, the members are drawn at their new dates as saving. A group with a task already being saved does not start a drag. A group of more than `MAX_MOVES` (500) dated tasks cannot be moved at once: the press shows that as an error and nothing moves (the server's limit, shared from `packages/shared`). Readers who may not edit both dates get no drag (a move writes both; the server refuses it anyway).
- **Click.** A short press on a summary selects the group's tasks (with Ctrl/Cmd, adds them), as the table's rows; a press on the rest of the band still draws the marquee.
- **Keyboard and touch.** Summaries are not focusable in this PR: the tasks inside stay movable with the keys, and a selection moves with them. A touch or pen drag on a summary scrolls, as on the band and as the marquee works (the Gantt is a desktop panel, not offered on phones; browsers cancel a pen drag on an element that lets touches pan).
- **Cost.** Each task's bar is read once per redraw of the data, and each group's summary is folded from those bars once (depth × tasks), only when a group band is drawn. Measured with 5,000 grouped tasks (the grouping limit) in `docs/benchmarks/`.
- **The walk looks up 100 tasks per query, not 500.** A summary drag of a big group sends up to 500 moves; the walk of their waiting tasks asked for 500 ids at once (`@> ANY`), which PostgreSQL priced above a sequential scan and ran as one, testing every task against every id: 9 s p50 for 500 moves with 1,500 waiting tasks on 100,000 tasks. In queries of 100 ids each it probes the GIN index of the dependency list. Measured in `docs/benchmarks/2026-12-22-gantt-summaries.md`.
- **No new server capability** (the walk change and the shared `MAX_MOVES` only), so no new CLI command (ADR-0012); `coreline tasks move` already moves several tasks.

## Amendment (2026-12-23): critical path (PR 4a)

Decision 4 fixed that the critical path uses the same `linkBound` as the cascade. Baselines, the other half of PR 4, are stored data and get their own ADR (ADR-0082) and PR. The critical path stores nothing:

- **What it is.** Tasks keep the dates they are planned on (this is not a scheduler that moves them). A task's slack is how far it can move later, whole, before it pushes the plan's finish (the latest end, or single date, of the tasks taken), through its links or by itself. A link's slack is how far its waiting task's bound side is past `linkBound` (working days of the studio calendar on date fields, counted without the days off between, so Friday to Monday is tight; days on date-time fields; negative when the link does not hold). A task's slack is the least of its own working days to the finish and, for each task waiting for it, the link's slack plus that task's slack: one backward pass in dependency order. **Critical tasks** have slack at most 0 (below 0 when a link on their path already does not hold: "N working days behind its links"). **Critical links** join two critical tasks and are the ones that leave the predecessor no more slack than it has. Milestones are their date on both sides; tasks without dates, links to tasks not taken, and tasks on a dependency loop (refused on write, ADR-0058, so only in old data; a strongly connected component of two or more, counted as `looped`) are left out with their links; tasks before or after a loop are still taken, and the finish is the latest end of the tasks taken. Pure function `criticalPath` in `packages/shared/src/schedule.ts`, linear in tasks and links.
- **Scope.** A project's tasks (the task type is project-scoped; otherwise every task), not the page's filter: the critical path is a property of the plan, and a filtered page shows the critical tasks it holds. The dependency field, its terms and the milestone box are the settings of `tasks.model`; nothing names a type or field.
- **Permissions.** One read through the reader's row conditions (`prepare`), with the model as the reader sees it (`modelFor`): a task they may not see is not taken and never named, and its links do not count (the path is the one their visible plan has; computing it on hidden tasks and showing only the visible ones would reveal the hidden ones through which tasks turn critical). A reader who may not see the terms gets every link plain, as their moves do; one who may not see the dependency field or the dates gets a 400.
- **On demand, not cached.** `GET /api/tasks/critical-path?project=ID` computes it on each call: 183–240 ms p50, 216–323 ms p95 for a 100,000-task project on the 4-core bench machine (`docs/benchmarks/2026-12-23-gantt-critical-path.md`; budget 800 ms, a cold first render), of which the read is 80–140 ms and the pass 50–100 ms. A cache would have to be per reader (permissions shape the result) and invalidated by every date, dependency, term, milestone, calendar and role change; nothing measured needs it. The read sends dates as day numbers and dependency lists as bare ids (`jsonb_path_query_array`), and the pass works on dense arrays: before that it was 600 ms p50. At most 200,000 tasks per call.
- **Gantt.** A "Critical path" toggle in the Gantt bar (`config.ganttCritical`, kept in the page config; shown when the model has a dependency field). On, the pane reads the path for the page's project and marks critical bars with a band along their bottom edge (a milestone's diamond with a border) and critical arrows thicker in the critical color, under the other marks (late, missed, selected, saving). A chip over the bottom left of the rows says how many tasks are critical, how far behind their links they are when below 0, and the finish; the tooltip of a critical bar says "No slack" or how far behind it is. States (docs/ui-states.md): "Finding the critical path…" only after 300 ms and only while there is no earlier answer; the earlier answer stays drawn while it is read again (a small spinner in the chip); an error says so with "Try again"; no dated task, or no critical task, each has its own line.
- **Following changes.** The path is a derived result, not a view, so rule 5 (deltas) does not apply to it: when the loaded tasks change (a new version of any, a task added or removed: the live view's deltas) the pane reads it again 800 ms after the changes rest, keeping the old highlight meanwhile. A change to a task the page has not loaded is seen at the next change or toggle.
- **Phone.** The Gantt is not offered on phones (ADR-0059 amendment); the toggle lives in it, and the CLI and the API serve the path anywhere.
- **CLI.** `coreline gantt critical-path [--project ID]` prints the server's answer.
