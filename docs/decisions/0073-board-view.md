# ADR-0073: Board view

- Status: accepted
- Date: 2026-12-22

## Context

The owner asked for a board ("Доска", kanban) on the entity page, beside the table, cards and list:

- columns by a field;
- dragging a card to another column changes that field;
- the main case is reassigning tasks between people.

It has to follow the project rules:

- schema is data (rule 1);
- one undoable change per drag that is journaled (rule 2, ADR-0017);
- permissions enforced on the server (rule 3);
- realtime deltas (rule 5);
- saved views (ADR-0021);
- a phone layout (rule 8).

Two facts shape the design:

- **Assignees are a multi-link.** The starter schema's `task.assignees` is a `multi_entity` to `person`, as in ShotGrid. A board limited to single-value fields would miss the owner's main case.
- **The page's live view loads records lazily** (ADR-0026). It keeps every id in order, but fetches records only around the viewport. A board must know every record's value to place it, as nested grouping must (ADR-0034, `GROUP_LIMIT` 5,000).

## Options considered

1. **One live view per column**, each filtered to its value.
   - Exact counts, and lazy loading inside each column.
   - A connection holds at most 50 subscriptions (`MAX_SUBS_PER_CONNECTION`), shared with the warm view cache (ADR-0046). A people board easily has 30 to 60 columns.
   - Every filter change would subscribe dozens of views again.
2. **A projection endpoint** that returns only the board fields of every record.
   - Light to load.
   - A second read path that has to stay in step with field permissions and realtime. Deltas carry whole records anyway, so the page view would still hold full records.
3. **The page's one live view, loaded whole, up to a limit**, as grouping does.
   - No new server read path. Realtime, permissions and the view cache work as they do for the table.
   - The cost is loading up to the limit's records once; it is measured below.

## Decision

Option 3.

### What a board is

- **Columns.** The board groups the page's live view by one own field of the type. These field types can be the column field:
  - `status` and `enum`: one column per choice, in the list's order. A hidden choice gets a column only while a record holds it.
  - `entity`: one column per linked record present in the view, ordered by name.
  - `multi_entity` and `multi_enum`: the same, with one card per value. A task with two assignees shows in both people's columns.
  - Nothing is hardcoded per entity type: the field list comes from the schema the reader sees.
- **The empty column.** "No value" holds records with no value: unassigned tasks, no status. It comes first, because it is the inbox a lead plans from.
- **Swimlanes** (second PR) split the board into rows by a second field of the same kinds. A multi-value lane field puts a card in each of its lanes.
- **Cards** reuse the cards view:
  - the thumbnail with hover scrub (`Thumbnails`);
  - the title as a link;
  - the chosen card fields (`config.cardFields`), shared with the cards view.
- **Collapsing.** A column can be collapsed to a narrow strip that shows its name and count.

### Moving cards

- **A drop is one batch.**
  - A drop writes the field through `POST /api/batch` with each record's version: one journal transaction, so one undo through `POST /api/undo { tx }` (ADR-0017).
  - Several selected cards dropped together go in the same batch. Their source columns may differ.
  - A batch rather than `/api/bulk/update`, because a move out of a multi-value column depends on where each card came from.
- **The new value**:
  - single-value field: the target column's value, or empty for the empty column;
  - multi-value field: the source column's value is removed and the target's added, so co-assignees stay.
  - Moving from "No value" adds, and moving to "No value" removes only the source value.
  - A card that already holds the target value only loses the source value.
- **A changed record is refused.** If a record changed since it was read, the batch is refused (409) and nothing moves. The board shows the current value through realtime, and the toast says the record changed.
- **Permissions.**
  - Dragging is offered only when the reader may edit the field (`field.editable` from `/api/schema`).
  - The server checks row and field permissions on every operation and refuses the whole batch on any denial (rule 3). The cards stay where they were and the toast says why.
- **Realtime.** Other viewers see the cards move by the deltas the batch emits. No board-specific messages.
- **Undo.** The toast offers undo for the batch's transaction. A single card on a status field goes through `saveField`, so a status that asks for logged time (ADR-0059) still asks.
- **Phones and the keyboard.**
  - Every card has a "Move to…" menu with the columns, plus "Other…" for an `entity` or `multi_entity` field. "Other…" opens the link picker, so a task can go to a person who has no column yet.
  - On a phone, a long press opens the menu (second PR); the button works everywhere.

### Column headers and load (second PR)

- Each header shows its card count.
- For a column field linking to the workload model's person type (ADR-0064), the header also shows the load: tasks and the sum of the bid field.
- The counts and sums come from the aggregate engine (`POST /api/aggregate` with `groupBy: [field]`, ADR-0048). It groups multi-value fields by element and drops fields the reader cannot see, so a reader without the bid field sees counts only.

### Saved views

- `layout.board` holds the board config, saved with the other layout keys (ADR-0021 amendment).
  - Shape: `{ field: string | null, lanes: string | null, collapsed: string[] }`.
  - `collapsed` holds column keys: choice keys, `type:id` for links, `""` for the empty column.
- **What the server checks.** `field` and `lanes` must be fields the author can see.
- **What a reader gets.** A reader who cannot see one of them gets the board without it. Without `field`, the page offers the field chooser.
- **What the client cleans.** `normalizeConfig` drops a field that is not a board field type any more.

### Limits and speed

- **Record limit.** The board loads the view whole up to `BOARD_LIMIT` (5,000 records, the grouping limit). Past it, it says so and asks for a narrower filter rather than showing part of the data.
- **Cards per column are windowed** (the `Windowed` list the table uses), so a column of 3,000 cards draws only the cards in view.
- **Measured.** `tools/bench/src/board.ts`; the numbers are in `docs/benchmarks/`.

## Consequences

- A board is the table's data drawn another way: filters, the Filters panel, saved views, the warm view cache and realtime need no new code.
- Boards over more than 5,000 records need a narrower filter. If studios need larger boards, option 2 can be added behind the same page.
- The first board of a large filter loads its records once (25 requests of 200). Later visits use the warm view and the browser's store (ADR-0046, ADR-0057).
- No new server endpoint: moves use `/api/batch` and `/api/undo`, which `coreline batch` and `coreline undo` already cover. `layout.board` goes through `coreline views create|update --definition`.

## Amendment, 2026-12-22: load, swimlanes and long press (second PR)

### Column load

- **When.** The page's type is the task model's type (ADR-0058), the column field is an `entity` or `multi_entity` that links to the workload model's person type (ADR-0064), and the reader can see the bid field. Otherwise nothing is asked and heads show the card count only. The server already drops a workload model, or a field, the reader cannot see (`workloadFor`, the reader's schema).
- **What.** Open tasks (status not in `workload.model.tasks.closed`) and their summed bid per column, from one `POST /api/aggregate` with `groupBy: [field]` over the page's filter (`loadQuery`, `columnLoads` in `lib/board.js`). A duration bid counts in days of `hoursPerDay`, as the workload grid does. The head shows "20.5 d · 10": load, then the card count; hover gives the open task count.
- **Live.** `createStaleWatch` on the type and filter, as the grid's summaries (ADR-0048). A known answer stays drawn while it is read again. A failed read says so in the board's notice line, with Retry; the cards stay.
- **Not capacity.** The workload model has no per-person capacity: capacity is per week, five days less leave and bookings (ADR-0064). A board has no date range, so the head shows load in days, not a percentage. Load against capacity stays in the Workload page; showing this week's load per person here would need `/api/workload` per board and is left for the owner to ask for.

### Swimlanes

- `layout.board.lanes` names a second board field; a "Lanes" picker sits beside "Columns by". The lanes are that field's columns (`boardColumns`), so choice lanes come in the list's order, the empty lane first, and a multi-value lane field puts a card in each of its lanes.
- **Layout.** The column heads make a sticky row on top; each lane is a band with a sticky title, its count and a collapse toggle, then one cell per column, the same columns in the same order. Cells are windowed and capped in height (28 rem); only lanes near the viewport draw cards.
- **Collapsed lanes** are saved as `layout.board.collapsedLanes` (lane keys). The server checks it as a list of strings, and a reader who cannot see the lane field gets it empty with `lanes` null.
- **Moving across lanes.** A drop in another lane's cell writes the lane field too, in the same update of the same batch (`moveOps(field, cards, to, { field, to })`), so one undo. Other lanes take a card only when the reader may edit the lane field; otherwise cells of other lanes are not targets. "Move to…" lists the columns of the card's lane, then the other lanes.

### Long press

- A touch resting 500 ms on a card, moving less than 10 px, opens "Move to…" (`contextmenu` also opens it, whichever comes first). The tap that ends it neither selects nor follows the link. A touch that moves stays a scroll.

### CLI

- `coreline board TYPE --by FIELD [--project ID] [--filter JSON] [--lanes FIELD] [--load]` prints the columns with counts, lanes with per-column counts, and with `--load` each column's open tasks and bid. It uses `/api/aggregate` only; `--load` needs the workload model on that type.

## Amendment, 2026-12-22: weekly capacity and empty lanes (third PR)

Decided by the orchestrator on the owner's behalf, after Jira, Asana and Linear practice: a board's people columns say whether a person can take more this week, and a board hides what holds nothing unless asked.

### This week's capacity in people column heads

- **What.** Under the existing load line ("20.5 d · 10"), each person column shows "This week: 3.5 / 5 d": that person's used days in the current week against their capacity. Used and capacity come from the workload grid (ADR-0064) unchanged: task bids spread over their working days and shared by assignees, bookings, leave taken off five working days; used is the larger of task days and bookings, as the grid counts it.
- **Which week.** The current week, Monday to Sunday, in the viewer's time zone (the Workload page's choice; the studio calendar's working days come from `@coreline/shared` on the server).
- **All projects.** The week counts the person's tasks in every project the reader may read, not only the board's project or filter: the question is whether this person has room, and their other projects fill the same week. The hover says "all projects".
- **Colour.** Under 100 % neutral (muted), 100–120 % warning (bold, the workload grid's amber underline), above 120 % danger (`--ct-danger`). Work in a week with no capacity left (all leave) is danger. There is no warning colour token; the amber is the one the workload grid's "full" cells use.
- **Hover** lists what is counted: used of capacity, task days, bookings, leave.
- **Who sees it.** Only a reader the server gives the workload model to (`workloadFor`: the model's types and fields visible to them), with a task model that has start and end, on the task type, with columns by a field linking to the person type. Otherwise nothing is asked and the line is not drawn. `/api/workload` reads under the reader's permissions, as before (rule 3).
- **One request.** `POST /api/workload { from: Monday, weeks: 1, people: [column ids], timeZone }` for every person with a column (`weekQuery` in `lib/board.js`), at most the server's 500 people; columns past 500 show no week line. No new endpoint.
- **Live.** Two `createStaleWatch` on the task type and the booking type without filter (as the Workload page), so a change in any project refreshes it at most once a second. A known answer stays drawn while it is read again. A failed read says so in the board's notice line with Retry; cards and load stay.
- **CLI.** `coreline board ... --load` adds `weekOf` and per person column `week: { used, capacity, tasks, booked, leave, level }`; `--week DATE` picks another week and `--tz ZONE` the zone.
- This replaces "Not capacity" in the second PR's amendment.

### Empty swimlanes hidden by default

- Lanes with no card are not drawn unless "Show empty lanes" is on (a checkbox in the board toolbar, shown while there are lanes). It is saved as `layout.board.showEmptyLanes` (boolean, default false); the server refuses any other type, like the other layout keys.
- "Move to… › Lane" still lists every lane, the empty ones too, so a card can go to an empty lane from the menu or a phone without turning the toggle on.
- When every lane is empty, the notice line says so and points at the toggle.

### Columns stay whole

- Status and choice columns keep every visible value of the field, even with no card, so a card can be dropped there (unchanged from the first PR; a hidden choice still shows only while a record holds it). The link field's empty column ("Unassigned") stays first.

### Measured

`tools/bench/src/board.ts`, `docs/benchmarks/2026-12-22-board-capacity.md`: on 100k tasks with dates and 600 bookings, the week of 60 people columns reads in 80 ms p95 (budget 150 ms); hiding empty lanes costs 0.6 ms.
