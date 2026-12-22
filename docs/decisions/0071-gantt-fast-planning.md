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

## Amendment (2026-12-22): multi-select details (PR 3)

- **The marquee is Shift+drag over empty space, or a drag that starts on a group band.** A plain drag on the empty part of a task row draws a new task (decision 2), so the marquee needs a modifier there. Shift matches Shift+click, which also adds rows. With Ctrl or Cmd held as well, the touched bars are added to the selection; otherwise they replace it. Like drawing, the marquee is for a mouse: touch and pen drags scroll.
- **Selection is the grid's.** Ctrl/Cmd+click and Shift+click on a bar go through the grid's row click, so the batch bar, the inspector and Escape work as in the table. A selected bar has an accent ring.
- **A group drag.** Pressing any selected bar, when more than one is selected, moves or resizes all of them by the same days. This includes selected tasks scrolled out of view. A segment of a selected split task moves the whole group, not the segment. A bar the drag cannot change (an end that cannot pass its start) is left out of the call. The arrow keys still move only the focused bar.
- **Dependents of several moved tasks.** Each walked dependent moves by the signed largest amount among the tasks it waits for, moved or walked. Later moves take the latest, and earlier moves the least early, so every wait still holds. Tasks outside the walk do not count, as before. A moved task keeps its own move, even when it waits for another one.
- **The walk runs in the write's transaction.** `applyBatch` takes a `plan` step that runs inside the transaction before any operation is applied. The schedule route uses it in the order every dependency writer locks (ADR-0058: rows first, then the dependency lock), so the two cannot deadlock:
  1. note the journal's last seq and walk the dependents;
  2. lock the moved and walked rows, in id order;
  3. take the dependency lock;
  4. walk again, but only when the journal has a create, a restore or a change of the dependency field on the task type since that seq.
  When the second walk finds other tasks, a task started waiting meanwhile, and the move is refused (409), as before. A dependency writer journals in the transaction that holds the lock, so after the lock the journal shows every write the first walk could have missed. The usual move walks once.
- **Multi-row updates.** In `applyOpsIn`, consecutive updates of one type are applied together when:
  - each record appears once and none changes its project;
  - none writes a unique field (each must see the one before it, for example a swap of two values);
  - the user's view and edit conditions read only the record itself (no link paths, no query fields), so no update in the run can change another's permission check.
  The run makes one locking read of all records in id order, one `UPDATE … FROM jsonb_to_recordset(…)` and one check that the results are still inside what the user may edit. Column values are typed through `jsonb_populate_record` of the table's row type, and a row sets only the columns it changes. Each operation keeps its own validation, version check, event and error index. Bulk edits, imports and undo of many records get faster too.
- **Measured** (`docs/benchmarks/2026-12-22-gantt-save.md`, 100k tasks): the hub task with 200 dependents went from 455 ms p95 to within the 300 ms budget. 50 selected tasks with their 150 dependents are within it too.
- **CLI:** `coreline tasks move ID[,ID...] --days N [--shift]`.

## Amendment (2026-12-22): working days details (PR 4)

- **One calendar, shared.** `packages/shared/src/calendar.ts` has `weekday`, `isWorkday`, `workdaysBetween`, `workdayDiff` and `addWorkdays`. The workload grid (ADR-0064) uses it instead of its own copy. `schedule.ts` adds `shiftWorkdays`, `addWorkdaysTo` and `workdayDiffOf` on dates.
- **How a task moves by N working days** (`shiftWorkdays`): each segment's first day moves by N working days (from a weekend, +1 is the next Monday and −1 the Friday before), and the segment keeps its count of working days. A task without pauses is one segment, so it keeps its working days. A pause made only of days off can close, joining two segments; a segment never runs into the one before it. A segment with no working day (weekend work) keeps its days of the week: it moves by the whole weeks nearest to how far the working day before it moves, so a short drag leaves it in place.
- **The amount** of a moved task is the working days its end passed (`workdayDiff`: from a Friday to the next Saturday is 0, to the Monday 1; back from a Monday to the Saturday is 0, to the Friday −1). Dependents then move by the largest amount among the tasks they wait for, as in calendar days, but each from its own dates. A task with one date moves that date.
- **The moved tasks' own dates** are what the caller sends; the server does not snap them. Without `pauses`, a moved split task takes its pauses along segment by segment when its new dates are such a move, else as in calendar days.
- **`days: "working"` needs date start and end fields** (400 otherwise). A working day is a whole day; date-times keep calendar moves.
- **Gantt.** A drag counts the working days its pointer passed from the edge dragged (the start for a move), so a bar snaps from working day to working day and a weekend under the pointer moves nothing yet. The bar is previewed at the snapped dates. A group drag counts from the bar pressed and moves every selected bar by as many working days from its own dates. An arrow key is one working day. The page toggle "Working days" (`config.ganttWorkdays`, on by default) shows when both fields are dates; weekends are shaded under the rows and their day numbers dimmed. Splitting, joining and moving a segment stay in calendar days, as the decision says: those saves do not send `days: "working"`, so their dependents shift as with the CLI's `tasks split` and `tasks join`.
- **CLI:** `coreline tasks move IDS --days N --working-days` computes each task's dates with `shiftWorkdays`; `tasks move` and `tasks schedule` send `days: "working"` with `--working-days`.
- **Measured** (`docs/benchmarks/2026-12-22-gantt-working-days.md`, 100k tasks): working-day moves cost as much as calendar ones (the hub with 200 dependents 182 ms p95; 50 selected with 150 dependents 156 ms p95; budget 300 ms). The bench now vacuums the task table before each case, so a case no longer pays for the dead rows of the ones before it.

## Amendment (2026-12-22): tooltip details (PR 5)

- **Assignees come from the workload model.** `tasks.model` has no assignee slot; the workload model (ADR-0064) names it (`tasks.assignees`). `ganttModelOf` takes that key and keeps the field only when the reader's schema has it on the task type, so a reader without the workload model, or without the field, gets no assignee line. Names come from the shared link-name cache; one not loaded yet shows "…" and the tooltip redraws when names arrive.
- **Content is pure.** `ganttTip` in `lib/gantt.js` builds it from the bar, the day under the pointer and the names and labels the pane read from the permission-filtered view and schema: working days per segment and in total (`workdaysBetween`; none for date-time tasks, whose day positions are UTC days and not the reader's, nor without both dates or with a start after the end), the part or pause under the pointer of a split task, the status label, the assignees, and the tasks it waits for with the ones that end too late marked. The "starts too early" hint that was in the bar's `title` is the tooltip's warning line.
- **When it shows.** A mouse resting on a bar for 450 ms, or keyboard focus (`:focus-visible`, so a bar focused by a press shows nothing). Never on hover for touch or pen (`pointerType`; a tap shows it, see "tooltip on touch"), with a button held, or during a drag; a press, a right click, scrolling, Escape, leaving the rows or losing the focus hide it. An open tooltip follows its bar's new dates after an arrow-key move or a live change.
- **One element.** The pane owns one `role="tooltip"` element, placed with `position: fixed` and a transform inside the viewport (flipped above the pointer or the bar when there is no room below). Its size is measured only when its content changes, so moving the mouse over the same part only writes the transform. The bar points to it with `aria-describedby` while it shows, together with a hidden copy of the key hint, since `aria-describedby` hides the bar's `aria-description`. A focus tooltip closes when a redraw took the focus from its bar.
- **No server change**, so no CLI command (ADR-0012 covers server capabilities).

## Amendment (2026-12-22): holidays

- **Holidays are data.** The studio setting `calendar.holidays` (ADR-0015 settings, public to every signed-in user through `/api/ui-settings`) is a list of `{ date, name, yearly? }` with distinct dates, at most 300. A yearly holiday comes back on its month and day every year from its own year on (29 February only in leap years). A setting, not a table: the list is small, read with every schedule and workload request that already loads the settings, and edited under the settings' lock with their journal event (`_settings`). `POST /api/calendar/holidays` and `DELETE /api/calendar/holidays/:date` change one holiday at a time inside one transaction under the settings lock, so concurrent edits do not overwrite each other; adding a date again renames it. Admin → Calendar edits it; CLI `coreline calendar holidays list|add|remove`.
- **One pure calendar.** `holidaySet(list)` precomputes the holidays once: the holiday days that fall Monday to Friday (a holiday on a weekend changes nothing), sorted in an `Int32Array`, with their names; yearly ones are laid out over 1970–2199. A bad entry is skipped, never thrown on. `isWorkday`, `workdaysBetween`, `workdayDiff` and `addWorkdays` (and `shiftWorkdays`, `addWorkdaysTo`, `workdayDiffOf`) take the set as a last argument, default none, so a caller that passes nothing keeps Monday to Friday. A lookup is a `Set` probe; `workdaysBetween` subtracts the holidays in range found by binary search from the weekday count; `addWorkdays` moves by weekdays and adds the holidays passed until the count holds (the shortfall never overshoots, so the first count that holds ends on a working day). The server keeps the last set while the setting is unchanged (`holidaysOf` in `settings.ts`); the web does the same (`holidaysOf` in `lib/ui-settings.js`).
- **Where it applies.** Task moves by working days (`days: "working"`) and their dependents; the Gantt's working-day drags, arrow keys and tooltip counts (the Gantt model carries the set, `gm.holidays`); the tooltip names the holiday under the pointer inside a bar; the scale dims a holiday's day number and gives its name as a title; under the rows holidays are shaded like weekends, as one more background layer (one gradient with a band per holiday in the range, drawn when the zoom, range or holidays change). The workload counts a week's capacity as its working days less leave, spreads bids over working days without holidays, and counts bookings only on working days. Calendar-day moves, splits and joins are unchanged.
- **Measured.** Shared calendar, 30 yearly holidays (3,709 days in the set): building the set 2.0 ms; `workdaysBetween` 0.11 µs and `addWorkdays` 0.24 µs per call (0.03 and 0.06 µs without holidays). The workload's pure grid for 500 people, 200,000 tasks, 26 weeks went from 321 ms (before, no holidays) to 224 ms without and 246 ms with 12 yearly holidays: spans inside the grid's range are now counted from a prefix sum of working days per day, so holidays cost no more than two array reads per span. Same cloud sandbox as the other benchmarks, 7 runs, median.

## Amendment (2026-12-22): tooltip on touch

- **A tap shows it.** Touch and pen have no hover, so a tap on a bar (a press released less than 4 px from where it started in any direction, held less than 500 ms, by the same finger, that opened no menu; a swipe over a bar, which cannot scroll since bars take their own drags, is not a tap) selects the row as before and then shows the same tooltip content (`tipContent`, from `ganttTip`, with the day tapped, so a split task's part or pause and a holiday under the finger show too). `tapShowsTip` in `lib/gantt.js` decides; `TAP_HOLD` (500 ms) matches the board's long press (ADR-0073 amendment).
- **Where.** On a tablet, under the bar and centred on the tapped point, above the bar when there is no room below, kept inside the viewport (`tipPlace`, pure, shared with the mouse and focus placements). On a phone, a sheet across the screen (`max-width: 40rem` or `max-height: 32rem`, so a phone on its side, where the Gantt shows, gets it too; upright phones show no Gantt, ADR-0059 amendment): at the bottom, or at the top when the tapped bar is in the lower half, so it never covers the bar; at most half the screen high, scrolling inside.
- **Dismissed** by the next press outside it (a capture listener on the document, so a tap on the table, the toolbar or another bar closes it; a press on the phone sheet does not, so a tall sheet can be scrolled with a finger), by a scroll of anything that holds the bar (captured on the document: the Gantt's scroller, which follows the table's, or the page; not a panel beside it, such as the inspector restoring its scroll after the tap selected the row), a resize, Escape, or a new tap (which shows the new bar's). `pointerleave` no longer hides it: a touch "leaves" the rows when the finger lifts, so only the mouse's tooltip goes on leave.
- **No interference.** The tooltip has `pointer-events: none` (the phone sheet excepted, which takes presses to scroll); drags (a move of 4 px or more), group drags, link drags and the bar's menu are unchanged. A long press on a touch screen opens the menu through `contextmenu`, which marks the press, so its release shows no tooltip; a press held 500 ms or more shows none either (browsers that fire no `contextmenu` on a long press). The press is kept by pointer id, so a second finger touching meanwhile means the first one's release shows nothing. Touch on empty rows still scrolls.
- **Same element.** It is still the pane's one `role="tooltip"` element, `aria-describedby` on the bar while it shows; the sheet is a class on it (`ct-gantt__tip--sheet`, `--top`).
- **Checked** in Chromium with touch emulation, iPad (gen 7) landscape and Pixel 7 landscape: tap shows it (and selects the row), a tap elsewhere and a scroll close it, a long press shows none; desktop hover unchanged. Screenshots `docs/plans/shotgrid-parity/p23/gantt-tip-tablet.png`, `gantt-tip-phone.png`, `gantt-tip-desktop.png`.
