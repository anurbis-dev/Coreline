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
