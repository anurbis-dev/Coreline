# ADR-0071: Gantt fast planning: split tasks, drawn tasks, multi-select, working days

- Status: accepted
- Date: 2026-12-21

## Context

The owner wants faster planning on the Gantt panel (ADR-0059): split a task into parts with gaps (work, a holiday pause, continue, as ShotGrid allows), create a task by dragging across an empty part of a row, select several bars and move them together, skip non-working days, and see a task's details on hover.

Only the split changes the data model. The others reuse `POST /api/tasks/schedule`, `/api/batch` and the studio calendar of ADR-0064 (Monday to Friday, no holidays yet). This ADR records all five decisions so each PR has a fixed target. Each PR may add an amendment with details.

## Options considered

How to store the parts of a split task:

1. **Segments as records of their own type** (`task_segment` linked to the task). Every generic path works: permissions, journal, realtime, filters. But a split then changes several records, the task's version no longer guards its parts against a concurrent edit, the Gantt needs a second query and a second subscription, and every move has to move the segment records too.
2. **A JSON blob in a text field.** No checks, nothing knows it is dates, and the table shows raw JSON.
3. **A new field type, `date_ranges`, holding the pauses (gaps) of the task.** The parts are a value of the task: they change in the same update as its dates, under its version, as one journal event, and undo, permissions and realtime work as for any field. The type is generic (a list of day ranges), so it can serve other schemas later, for example availability.

What the field holds, for option 3:

- **The segments.** Their first start and last end repeat the task's start and end. Every other path that writes the dates (the table, the CLI, a batch, a template) would leave them out of step.
- **The pauses.** The start and end fields stay the task's extent and keep meaning what they meant: filters, workload, rollups and the window query of ADR-0059 are unchanged. A pause that no longer falls inside the dates after an edit elsewhere is simply not drawn.

## Decision

### 1. Split tasks: the `date_ranges` field type and `tasks.model.pauses`

- **A new field type `date_ranges`.** A value is a list of `{ "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" }`, both days included, `from <= to`. It is stored sorted by `from`, and ranges that overlap or touch are merged. An empty list is stored as null, like other lists. At most 100 ranges. Filters: `is_null` and `is_not_null` only. The table and record page show it as text ("Mar 3 – Mar 5, Mar 12"). It is edited on the Gantt, not in forms.
- **`tasks.model.pauses`** names a `date_ranges` field of the task type. It needs `start` and `end` to be date fields: a split is in whole days. Like the other keys, it reads as null for a reader who may not see the field, or when it no longer fits the schema.
- **Pauses lie strictly inside the task.** Every segment is at least one day long, so a pause never covers the start or end day. The pure functions in `packages/shared/src/schedule.ts` (used by the server, the web client and the CLI, one implementation) normalize pauses against the dates, list the segments, split, join and move a segment.
- **Split at a day:** a one-day pause starts at that day, and the rest of the work moves one day later, so the work keeps its length and the end moves out by a day. The pause can then be widened by dragging the segment after it.
- **Join:** a pause is removed, and the work after it moves back by the pause's length (the inverse of a split).
- **Move a segment:** the pauses beside it shrink or grow. The first segment moves the start, the last one the end. A segment stops where it touches its neighbour, and a pause closed to nothing is removed (the two segments are joined).
- **`POST /api/tasks/schedule` takes `pauses`** (a list, or null to clear). The pauses are written in the same update as the dates, normalized against the new dates.
  - Without `pauses`, a task's pauses move with it when both dates move by the same amount. On a resize, the pauses stay on their days, and the ones no longer inside are dropped.
  - Tasks moved by `shift: "dependents"` keep their pauses: they move by the same amount.
  - The shift amount is how far the task's end moved, which is the overall end: a split that pushes the end out by a day pushes the tasks waiting for it by a day.
  - A caller who may not see the pauses field cannot write it. Their moves leave its value where it is.
- The journal, undo (`POST /api/undo { tx }`) and realtime deltas are those of any schedule change.
- **Gantt:** a split task's bar is drawn as its segments, joined by a thin line across each pause.
  - **Split:** Alt+click on a bar splits it at that day; the bar's menu (right-click, or a long press) has "Split here".
  - **Join:** the bar's menu has "Join parts" when it was opened on a pause.
  - **Drag:** dragging a segment moves that segment; dragging the line across a pause moves the whole task. The outer ends resize as before, and the arrow keys move the whole task.
- **CLI:** `coreline tasks split ID --at DATE [--days N]`, `coreline tasks join ID --at DATE | --all`, and `coreline tasks schedule ... --pauses JSON`, each with `--shift`.

### 2. Create a task by dragging across an empty part of a row

Dragging across the empty part of a task row opens the create dialog (`create-record.js`), prefilled with:

- the dragged days as start and end;
- the row's link (`tasks.model.link`, for example the shot), taken from the row's task;
- its step, when the row is in a group by step or link.

The dialog is chosen over creating at once. A task needs a name, and often a step and assignees, which a drag cannot give. Creating an unnamed task and undoing it would litter the journal and other people's live views. The dialog is already the one path for creating records with defaults and permissions.

### 3. Multi-select and move together

Ctrl or Cmd+click toggles a bar, Shift+click adds the range of rows, and dragging a marquee over empty space selects the bars it touches. The selection is the grid's row selection, so the batch bar acts on it too.

Dragging any selected bar moves (or resizes) them all by the same number of days. They are saved as one call: `POST /api/tasks/schedule` gains `{ moves: [{ id, version, start?, end?, pauses? }], shift? }`, which runs as one `applyBatch` with one undo. With shift on, the dependents of all moved tasks are walked once and moved by the largest amount among the tasks they wait for. A dependent that is itself in the selection keeps its own move.

### 4. Working days

`packages/shared` gets the studio calendar: `isWorkday(day)`, Monday to Friday. It moves out of the workload code and is used by the server, the web client and the CLI. Holidays can be added there later as a setting, and every user picks them up.

`POST /api/tasks/schedule` takes `days: "working" | "calendar"`, default `"calendar"` so existing clients keep their meaning. With `"working"`:

- a move is counted in working days, and each date lands on a working day;
- a task keeps its length in working days;
- dependents shift by the same number of working days.

The Gantt has a per-page toggle, "Working days", on by default (`config.ganttWorkdays`), and shades weekends on the scale. The CLI takes `--working-days`.

### 5. Hover tooltip

A bar shows a tooltip on hover or focus with:

- the name, start and end;
- the duration in working days, and the segments when the task is split;
- the assignees and the status label;
- the tasks it waits for.

It is drawn from the loaded record; nothing is fetched. It replaces the bar's `title`.

## Consequences

- One new field type. Every place that switches on field types handles `date_ranges`: values, filters, import, field type changes, admin, formatting and forms. Most of these are kept honest by the typecheck (`Record<FieldType, …>`).
- Existing servers get splits after an administrator adds a `date_ranges` field to the task type and sets `tasks.model.pauses`. The starter schema gets a `pauses` field for new servers.
- The schedule endpoint grows (`pauses`, `moves`, `days`). It stays one route with one walk, one batch and one undo, so the CLI and the agent get every feature at once.
- Pauses are kept in calendar days. In working-day mode a split still inserts whole calendar days, and the segment lengths count working days.
