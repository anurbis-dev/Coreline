# ADR-0059: Gantt scheduling and time logs

- Status: accepted
- Date: 2026-12-08

## Context

The owner's plan for the Gantt (stage 10, B4): a panel on the right of the tasks page. Bars come from the task's start and end dates, and arrows from its dependencies. Dragging a bar moves or resizes the task. Dragging from one bar's edge to another's adds a dependency, stored in the field `tasks.model.dependencies` (ADR-0058). Moving a task may push the tasks that wait for it.

The owner also asked for time logs, like ShotGrid's TimeLog: a person records the time spent on a task, typically when they submit work. The client asks for the time when a task's status changes to a configured "submitted" status. Tasks show the logged total next to their bid.

The starter schema has had a `time_log` type since ADR-0036 (`task`, `person`, `date`, `duration` in seconds, `description`; off in new projects). No role may create one, and nothing says which status asks for time.

Rule 1 applies: the task type and its date and dependency fields come from `tasks.model`; the time log type and its fields come from a setting too.

## Options considered

1. **Shift dependents on the client** with `/api/batch`. The client sees only the tasks on its page and has to walk the dependency graph across pages. Each Gantt would repeat the walk, and the CLI and agent would need their own copy.
2. **A schedule operation on the server** that moves one task and, on request, its dependents, as one batch. One walk, permission-aware, one transaction to undo.
3. **Constraint scheduling** (finish-to-start enforcement, critical path, resource levelling). Too much for now. It needs working calendars and leaves, which nothing models yet.

For time logs:

1. **A dedicated endpoint** for logging time. It would duplicate `/api/batch`, which already creates records with permissions, defaults and the journal.
2. **Ordinary records plus a setting** that names the type, its fields and the statuses that ask for time. Totals come from the existing summary column (ADR-0020) and `/api/aggregate` (ADR-0048).

## Decision

Option 2 in both cases.

### Moving a task: `POST /api/tasks/schedule`

`{ id, version, start?, end?, shift?: "none" | "dependents" }`. Behaviour:

- `start` and `end` are written to the fields `tasks.model.start` and `tasks.model.end`. A key that is left out is unchanged; `null` clears the field.
- With `shift: "dependents"`, every task that waits for this one moves by the same amount: directly or through other tasks, earlier or later, by the field `tasks.model.dependencies`. The amount is how far the end moved, or the start when the task has no end before or after. Durations and the lags between the moved tasks stay as they were, and empty dates stay empty.
- One amount for every date. It is whole days (rounded the same way in both directions) when either field is a date, and exact when both are date-times. A duration never changes.
- Days are calendar days. No working calendar exists yet, so weekends are not skipped. A later calendar setting can change this, and nothing else in this design depends on it.
- The walk runs under the caller's permissions:
  - A task the caller cannot see is neither moved nor followed.
  - A dependent the caller sees but may not edit refuses the whole move, with the answer a batch gives for it (409, the record is outside what they may edit).
  - A dependent that changed while the move was planned gives 409, as a batch does. A missing or hidden task gives 409 too, and a dependent date field the caller may not set gives 403.
  - A task that starts waiting for one of the moved tasks while the move is being planned would be left behind. So the walk runs again inside the transaction, under the dependency writers' advisory lock (ADR-0058), and any difference gives 409.
  - At most 2,000 moved tasks, and 10,000 walked.
- Everything is one `applyBatch`: one transaction, journaled, undone with `POST /api/undo { tx }`. The answer is `{ tx, record, shifted }`.
- Without `start` and `end` in `tasks.model`, the route answers 400. The same happens when the caller cannot see those fields, and for `shift: "dependents"` without `dependencies`.

Adding or removing a dependency is an ordinary update of the dependency field (`/api/batch`, or `/api/bulk/update` with `compute: { append }` / `{ remove }`), and loops are refused (ADR-0058).

### The timeline's data

The Gantt reads tasks with `/api/query`. It asks for the bars in a window with `{ "and": [{ "field": "<start>", "op": "lte", "value": <window end> }, { "field": "<end>", "op": "gte", "value": <window start> }] }`, plus whatever filter the page has. The dependency field comes in each record. Arrows to tasks outside the page are drawn after a fetch by id (`id in [...]`). No new query shape is needed. Realtime deltas keep the bars current (rule 5).

### Time logs: `tasks.model.timeLogs`

The task model setting gains one key:

```json
"timeLogs": { "type": "time_log", "task": "task", "person": "person", "date": "date", "duration": "duration", "description": "description", "askOn": ["rev"] }
```

- `type` is the time log type. `task` is a single link from it to the task type, `person` a single link, `date` a date field, `duration` a duration or number field (seconds for duration), and `description` an optional text field for a note.
- `askOn` lists values of `tasks.model.status`. When a user sets a task to one of them, the client asks for the time spent and creates a time log in the same batch as the status change. The server only checks that the values exist.
- `timeLogs` may be null. The time log type must be project-scoped exactly when the task type is.
- A reader sees `timeLogs` as null when they may not see the time log type or one of its required fields, or the status when `askOn` is not empty. A hidden note field reads as `description: null`.
- A `timeLogs` that no longer fits the schema switches off only time logs. Templates and the other features keep working.

Totals are not stored. The task grid uses the summary column `{ summary: { type: "time_log", via: "task", op: "sum", field: "duration" } }` (ADR-0020, realtime through `columns_stale`). Reports use `/api/aggregate` (`time_log`, `duration:sum` grouped by `task`, `person` or `date:week`).

Starter changes, for new servers:

- `time_log` is on in new projects.
- `person` defaults to `{ me }` and `date` to `{ today }`.
- `tasks.model.timeLogs` is filled.
- The roles `lead` and `artist` may create time logs and edit or delete their own (`person` is me). `producer` already may do anything.

### CLI (ADR-0012)

- `coreline tasks schedule ID [--start D] [--end D] [--shift] [--version V]` (without `--version`, the current one).
- `coreline tasks log TASK DURATION [--date D] [--note TEXT]`. DURATION is like `1h30m`, `90m` or `5400` (seconds).
- `coreline tasks time TASK...`: the logged totals per task.

## Consequences

- One server walk for every client (web Gantt, CLI, agent), with permissions and undo.
- Scheduling is deliberately simple: shift by the same amount, calendar days. Constraint scheduling and working calendars stay future work. When a calendar setting exists, the shift counts working days, and this ADR is updated.
- Time logs stay ordinary records, so they can be filtered, grouped, exported and undone like everything else.
- Existing servers get the starter changes only by hand: import the schema, set `tasks.model.timeLogs`, and add the role rules. `docs/STATUS.md` says how.

## Amendment (2026-12-14): the web panel and phones

- The Gantt panel docks beside the table on a desktop screen. Its rows are the table's rows, so they need the table beside them.
- A phone shows no Gantt for now. The owner said the phone is not a priority for this stage. On a phone, people change task dates in the table, the list or the record page, which are all served by the same `/api/batch`.
- A phone timeline would be a read-only strip in a sheet or on the record page. It is listed in `docs/STATUS.md` as later work.
