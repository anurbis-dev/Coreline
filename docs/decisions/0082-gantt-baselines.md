# ADR-0082: Gantt baselines

- Status: accepted
- Date: 2026-12-23

## Context

ADR-0075 decision 4 promised baselines as stored data with a journal event per change. A baseline is a saved copy of a project's plan: each task's start and end at one moment, so the Gantt can show how far the live plan has slipped from it. The task model is data (`tasks.model`: the task type and its start and end fields, ADR-0059); nothing may name a type or field in code. Readers see only the rows and fields their roles give them (rule 3), and every change writes a journal event in its transaction (rule 2).

The sketch in `docs/STATUS.md` (4b): system tables `baselines` and `baseline_tasks` with the raw start and end values of every live task of the project and the journal seq; a `_baseline` event on create and delete; reads filtered by the reader's rows and fields; create and delete for users who may edit both date fields; a "Baseline" menu in the Gantt bar with a thin bar under the live one and the variance in the tooltip; `coreline baseline create|list|show|delete`.

## Options considered

Where the copy lives:

1. **Records of a new entity type** (a "baseline entry" type with a link to the task and two dates). Generic paths work (journal, permissions, realtime), but a 100,000-task snapshot would be 100,000 record creates with 100,000 journal events, the type would show in the admin panel, search, imports and the activity feed, and its fields would copy the task type's permissions by hand. Rejected.
2. **One JSON document per baseline** (`{ id: [start, end] }`). One row, cheap to write; but the Gantt needs the entries of the rows it draws, and a 100,000-entry document is read and parsed whole for each of them (about 6 MB). Rejected.
3. **A system table of entries keyed by (baseline, task)** (chosen, the sketch). One `INSERT … SELECT` takes the snapshot inside PostgreSQL; reads probe the primary key for the tasks drawn.

How the Gantt reads a baseline:

1. **The whole baseline** for the project: up to 200,000 entries for a page that draws a few hundred rows.
2. **A date window** (entries whose span meets the visible days): misses the tasks whose baseline lies outside the window while their live bar is inside, which are exactly the slipped ones.
3. **By task id, for the rows the page has loaded** (chosen): the page knows which tasks it draws; at most 5,000 ids per call, a primary key probe each.

## Decision

- **Tables (migration 0036).** `baselines`: `id`, `entity_type` (the task type's key when taken), `project_id` (null for a task type that is not project-scoped), `name` (1–200 characters), `start_field`, `end_field` and their field types (`date` or `datetime`) when taken, `tasks` (entries stored), `seq`, `created_by`, `created_at`. `baseline_tasks`: `baseline_id` (cascade delete), `task_id`, `start_value`, `end_value` (text, as the API gives values: `YYYY-MM-DD` for dates, an ISO instant in UTC for date-times; either may be null), primary key `(baseline_id, task_id)`, read by the Gantt and the CLI; an index on `task_id` alone serves the trash purge.
- **What a snapshot holds (improvements on the sketch).**
  - The fields and their types are stored with the baseline. `tasks.model` may later name other fields or a field may be retyped; a baseline is compared with the live plan only while the model's start and end are the same fields with the same types (otherwise it would compare unlike things). The Gantt says so instead of drawing it; the CLI still shows it.
  - Only tasks with a start or an end are taken: an undated task has nothing to compare, and a mostly unplanned project stays small.
  - Every live (not trashed) task of the project, whatever the creator may see: a baseline is a property of the plan, like the critical path's scope. Reads filter by the reader (below), so nobody sees an entry through it that they could not see live.
  - `seq` is the last journal seq committed when the snapshot was read, read in the same statement (`journal_counter`, whose row lock is held to commit, so commit order is seq order): every change up to that event is in the baseline and none after. Better than the create event's own seq, which a transaction that committed later with a lower seq could make wrong.
  - A milestone (ADR-0075) is stored as its two dates; the server keeps them equal, so its baseline is one day.
- **Limits.** 20 baselines per project (per task type, when it is not project-scoped); at most 200,000 tasks per snapshot (the critical path's limit); a read by ids takes at most 5,000 ids; a page of entries at most 5,000.
- **Journal.** Create writes a `_baseline` event `op: "create"`, `changes: { baseline: [null, { name, type, project, start, end, tasks, seq }] }`; delete writes `op: "delete"` with the same summary as the before value. Each in the transaction of its change, appended last. The dates are not in the event (the journal is administrators-only today, but an event never needs them: the table holds them). System events are not undone by `undo` (ADR-0017), as for `_dashboard`.
- **Permissions (rule 3), on every path.**
  - *Seeing a baseline* (list, show, entries): the reader sees the project (as a project record, like dashboards) and the task type, and may see both of the baseline's date fields (otherwise a 400 names what is missing, as for the critical path). The list carries no entry count: `tasks` would count tasks the reader may not see. `show` counts the entries the reader may see.
  - *Entries* are read through the reader's view row conditions on the task type (`prepare`, joined to the live task table): a task the reader may not see, or one in the Trash, is not returned, and its id is never named.
  - *Creating and deleting* need edit rights on both date fields of the task type in that project (`accessInProject`, `canEditField`) and edit rights on some of its rows; deleting checks the baseline's own fields (an administrator may delete one whose fields are gone).
- **Trash purge (ADR-0081).** Purging tasks deletes their entries from every baseline of the type (a task moved since is in older baselines under its old project) in the purge transaction (the purge event covers them; the baseline's `tasks` count is left as taken). Purging a project deletes its baselines, with a `_baseline` delete event each.
- **API.** `GET /api/baselines?project=ID` (newest first), `POST /api/baselines { project, name }` (201), `GET /api/baselines/:id`, `POST /api/baselines/:id/tasks { ids }` or `{ after, limit }` (entries by id, or a page by task id), `DELETE /api/baselines/:id`. A baseline that does not exist, or is in a project the reader may not see, is a 404.
- **No realtime.** A baseline never changes after it is taken, so there are no deltas to send (rule 5 is about views of data that change). The hub ignores `_baseline` events. The Gantt reads the list when its menu opens, reads the entries of rows it loads later, and treats a 404 as "this baseline was deleted".
- **Gantt.**
  - A "Baseline" menu button in the Gantt bar (shown when the model has start and end fields): "None", the project's baselines (name and day taken), "Save baseline…" (a form with a name, default "Baseline <day>"; for readers who may edit both dates) and "Delete baseline <name>…" for the one shown (confirm). The choice is kept in the page config by project (`config.ganttBaseline`, project id to baseline id: the page config is per entity type, a baseline belongs to one project).
  - Each task in the baseline gets a thin bar along the bottom of its row, from its baseline start to its end (one day wide for a milestone's one date; a tick on date-times), drawn under the live bar; it is in the variance color when the live end is later.
  - Tooltip: "Baseline" with its days, "Start" and "Finish" variance in working days on date fields (the studio calendar, `workdayDiff`, so Friday to Monday is one) or days on date-time fields, `+` later and `−` earlier; "Not in the baseline" for a task added since.
  - A status line under the critical path's: "Reading baseline…" only after 300 ms; an error with "Try again"; "Baseline <name> was deleted"; "Baseline <name> was taken on other date fields"; otherwise the baseline's name and how many tasks finish later than it.
  - The pane reads entries for the loaded tasks it has not read yet (5,000 per call), after the loaded rows rest (as the critical path does); entries never change, so an entry once read is kept until the choice changes.
- **Phone.** The Gantt is a desktop panel (ADR-0059 amendment); the CLI and the API serve baselines anywhere.
- **CLI.** `coreline baseline create [--project ID] --name NAME`, `coreline baseline list [--project ID]`, `coreline baseline show ID [--tasks] [--limit N]`, `coreline baseline delete ID`.

## Consequences

- Budgets (no row of `docs/ARCHITECTURE.md` covers a snapshot; these are set here): taking a baseline of 100,000 tasks under 3 s (a deliberate, rare action whose progress the save form shows); reading the entries of 5,000 loaded tasks under 300 ms (part of the Gantt's cold render, 800 ms); deleting a 100,000-task baseline under 3 s. Measured in `docs/benchmarks/2026-12-23-gantt-baselines.md` (100,000 tasks, three runs): take 548–618 ms p50, read 17–24 ms, show with the visible count 25–73 ms, delete 30–37 ms. Migration 0036 ran in 122 ms on a populated 100,000-task copy after a `pg_dump` backup.
- Each baseline of 100,000 tasks is 100,000 rows (about 10 MB with its index); 20 per project bounds a project at 2 million rows.
- A baseline taken on fields the model no longer names stays readable (CLI, API) but is not drawn.
- Variance is computed where the live dates are (the Gantt), not stored; the CLI shows the baseline's own dates.
