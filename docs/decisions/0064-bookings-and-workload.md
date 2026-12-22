# ADR-0064: Bookings and workload

- Status: accepted
- Date: 2026-12-14

## Context

Stage 12 of `docs/plans/shotgrid-parity.md` (B5): producers need to see who is overbooked. The plan asks for:

- a `booking` type: a person on a project, or on leave, from a date to a date, at a percentage;
- a **workload view**: people × weeks, from task bids, dates and bookings, with overbooking highlighted. A click on a cell lists its tasks.

What exists:

- people (a `person` type with a department);
- tasks with assignees, a bid in days, and start and end dates (`tasks.model`, ADR-0058).

Nothing books people or totals their load.

Rule 1 applies: the booking type and the fields the workload reads are schema data, named by a setting. No code may name `booking`, `person`, `assignees` or `bid`.

The computation has to happen on the server. It spans every task of every person in a range, more than a page of rows, and it must respect the reader's permissions (rule 3).

## Options considered

1. **Compute the workload in the client** from `/api/query` pages. Many pages per view, permissions applied record by record, and the same work repeated by the CLI. Rejected.
2. **Store weekly load rows**, updated by a job. Fast reads, but a second source of truth to keep in step with every task and booking change, and it is per reader only if it is stored per role. Rejected for now. It can come later as a cache behind the same endpoint if a studio's size needs it.
3. **A read endpoint** that computes the grid from tasks and bookings under the reader's permissions, with the fields named by a setting. Chosen.

## Decision

### The booking type is schema data

The starter schema (`templates/production-schema.json`) gains a studio-wide type `booking`, so a leave is not tied to a project. Its fields:

- `person`: a link to `person`, required;
- `on_project`: a link to `project`, empty for leave and other time off (the key `project` is the built-in field of project-scoped types);
- `kind`: a choice, `project` (default) or `leave`;
- `from` and `to`: dates, inclusive;
- `percent`: a number, the share of each working day, default 100;
- `note`: text.

New servers get it through the starter. Existing servers import it (`coreline schema import`) and set the workload model (below). `docs/STATUS.md` says how.

### The workload model is a setting: `workload.model`

A studio setting, public to signed-in users like `tasks.model` (screens are drawn from it):

```json
{ "person": "person", "group": "department",
  "tasks": { "assignees": "assignees", "bid": "bid", "closed": ["fin", "omt"] },
  "bookings": { "type": "booking", "person": "person", "project": "on_project", "kind": "kind", "leave": ["leave"],
                "from": "from", "to": "to", "percent": "percent" },
  "hoursPerDay": 8 }
```

- `person`: the type whose records are the rows.
- `group`: an optional link field on it, to group and filter the rows (a department).
- `tasks`:
  - the task type, start and end come from `tasks.model`;
  - `assignees` is a link or multi link from the task to the person type;
  - `bid` is a number field (days) or a duration field (seconds, counted at `hoursPerDay` per day);
  - `closed` lists values of `tasks.model.status` whose tasks no longer count (done, omitted). Without a status in the task model they are skipped.
- `bookings`:
  - may be null;
  - `kind` and `leave` say which bookings take time away (leave);
  - without `kind`, a booking with no project is leave.
- **Checked against the schema when saved**, as `tasks.model` is (field types, link targets, closed values). A change to `tasks.model` alone is checked against the stored workload model too.
- **What a reader gets:** the setting filtered on the server. It is null when they may not see the person type or the task type. `bookings` is null when they may not see the booking type or one of its required fields.

### Computing the grid: `POST /api/workload`

`{ from: "YYYY-MM-DD", weeks: 1..26, project?: id, people?: [ids], group?: id, timeZone? }`:

- **Weeks:**
  - they start on Monday;
  - `from` is moved back to its Monday;
  - working days are Monday to Friday; there are no calendars yet (ADR-0059 has the same limit).
- **Tasks:**
  - the tasks the reader may see that are assigned to the rows' people and overlap the range;
  - in a project when `project` is given;
  - date-time ends are read in `timeZone`.
  - A task's bid is spread evenly over the working days from its start to its end, and shared equally between its assignees.
  - A task with only one date counts on that day.
  - A task without dates is listed as **unscheduled** per person, outside the weeks, whatever weeks are shown. A dated task without a bid adds no load.
  - Date-time bounds are a day wider than the range in UTC, and days outside the range are clipped after they are read in `timeZone`.
- **Bookings:**
  - those the reader may see, for the rows' people, overlapping the range;
  - project bookings in a project when `project` is given; leave always.
  - A booking counts `percent / 100` of each working day it covers. Leave lowers the capacity; project bookings are the planned allocation.
- **Per person and week:**
  - `capacity`: working days minus leave days;
  - `taskDays`: the share of task bids;
  - `booked`: project booking days;
  - `load = max(taskDays, booked) / capacity`.
  - The cell is **overbooked** when `load > 1`, or when bookings and leave together pass the working days.
- **The answer** is `{ weeks: [monday...], people: [{ id, name, group, unscheduled: { count, days }, weeks: [{ capacity, taskDays, booked, leave, load, over, tasks: [{ id, days }] }] }], truncated }`.
  - `tasks` in a cell are the tasks behind its `taskDays`, at most 50 per cell, so a click lists them without another read.
  - At most 500 people and 20,000 tasks per request; `truncated` says when the limit cut the answer.
- **Permissions:** everything runs under the reader's permissions (rule 3). A task or booking the reader may not see does not count, so two readers may see different loads. That is the honest answer: the view shows what they may know.

### CLI (ADR-0012)

`coreline workload [--from DATE] [--weeks N] [--project ID] [--people 1,2] [--group ID]` prints the grid as JSON. `coreline settings set workload.model=JSON` sets the model.

### Web

A **Workload** page: studio-wide at `/workload`, from a top-bar link next to People, shown when the reader gets the model; and one project's at `/projects/:id/workload`, chosen with the page's project filter. A project-bar entry can come with the project bar's configuration. The week, number of weeks and group are kept in the address. The page has:

- people as rows, grouped by `group`;
- weeks as columns, with the start week and number of weeks chosen on the page;
- each cell shows the load as a bar and a percentage, overbooked cells red, leave shaded;
- a click on a cell opens the list of its tasks (with days) and bookings, each a link.

Desktop first. On a phone the grid scrolls sideways with the names pinned.

## Consequences

- Workload works on any schema the setting can describe. A studio without bookings still gets the task load.
- The load is computed on every read. Measured on the benchmark data (`tools/bench`), it must stay within the read budget of `docs/ARCHITECTURE.md`. If it does not, the stored weekly rows of option 2 come behind the same endpoint.
- Leave and bookings are ordinary records: filtered, grouped, exported, journaled and undone like everything else.
- Not done: working calendars and holidays, part-time capacity per person (a field on the person could feed `capacity` later), hours instead of days in the grid.

## Amendment (2026-12-15): how the grid reads its tasks

Measured for the first time on the benchmark (`tools/bench/src/workload.ts`: 100k tasks in a project, 200k in all, 300 people, 3,000 bookings; `docs/benchmarks/2026-12-15-workload.md`), the per-read computation was far outside the read budget. 300 people over 12 weeks took 1.3 s p95. It was also wrong at that scale: the grid read at most 20,000 tasks, and 12 weeks of such a studio overlap about 45,000, so the response came back `truncated`.

The causes, and what changes:

- **Whole records, page by page.** The tasks were read through `/api/query`'s code: every field, permissions per field, in pages of 1,000, to use five values of each.
  - Now one statement reads only id, assignee ids, bid, start and end (day numbers) under the same `prepare` (filter and the reader's row conditions). A field hidden from the reader reads as none, as before.
  - Rows come as arrays.
  - The limit is 200,000 tasks (`MAX_TASKS`); bookings keep 20,000 (`MAX_BOOKINGS`).
- **"Assigned to any of these 300 people" in the filter language.** It tests every person against every row: 4 s on its own.
  - With a list of people (a group, or people asked for), the assignee ids are compared with one array overlap per row, links to other types left out.
  - Without one (everyone the reader sees), the tasks are not narrowed in SQL at all; the grid already drops other people's shares.
- **Walking every day of every task.** Each week in range now takes its share by the working days it holds, counted without walking the days (bookings the same).

What stays: the endpoint, its request and its response, the rules of ADR-0064 (Monday weeks, working days, shares, leave), and computing on every read. Results after the change (p95):

| Request | Before | After |
|---|---|---|
| 300 people, 12 weeks | 1,324 ms (truncated) | 258 ms |
| 300 people, 26 weeks | 1,536 ms (truncated) | 437 ms |
| 100k-task project, 12 weeks | 1,409 ms (truncated) | 149 ms |
| One department, 12 weeks | 243 ms | 155 ms (p50 94 ms) |
| 300 people, 4 weeks | 1,371 ms (truncated) | 159 ms |

Details kept from before:

- **Sharing.** A bid is shared by every assignee, of any type, as before; only people get a share.
- **Unassigned tasks** are not read, since they place no load.
- **Truncation.** The read is ordered by id, so a cut grid keeps the same tasks on every read.
- **Time zones.** A time zone is checked once, so an unknown one is refused (400) rather than failing in the database.

**Still over 150 ms: a whole studio's grid.** What is left is proportional to the tasks in range, because each cell lists its tasks (up to 50). The next step, if this view must be faster, changes the response:

- the cells' sums come from one SQL aggregation;
- a cell's tasks are read when it is opened.

That is a product choice (the cell popover would wait for its tasks), so it is not taken here. Stored weekly rows (option 2) are not needed yet.

## Amendment (2026-12-22): the grid carries sums, a cell's tasks are read when it is opened

The owner chose the response change left open on 2026-12-15. Measured again on 500 people and 200,000 tasks (`docs/benchmarks/2026-12-22-workload-cells.md`), a whole studio over 26 weeks took 431 ms p95 on the server and close to a second to draw in the browser.

**The response.**

- `POST /api/workload` cells hold `capacity`, `taskDays`, `booked`, `leave`, `load`, `over` and `count` (the tasks with work in the week). They no longer list their tasks. The board's weekly line (ADR-0073) reads the same fields and is unchanged.
- `POST /api/workload/cell` `{ week, person, project?, timeZone? }` returns one person's week under the same rules and permissions:
  - `cell`: the same sums as the grid's cell;
  - `tasks`: `{ id, name, projectId, days }`, most days first, at most 500, `more` for the rest; `name` is null when the reader cannot see the name field;
  - `bookings`: the person's bookings that week as records the reader may see.
  - It is 404 when the reader cannot see the person.
- CLI: `coreline workload --cell PERSON [--from DATE] [--project ID] [--tz ZONE]`.

**The grid's shape, for other readers** (the board's weekly line, a dashboard heatmap). `POST /api/workload` takes `{ from, weeks (1–26), project?, people?, group?, timeZone? }` and answers:

- `weeks`: the Mondays shown, as dates;
- `people`: `{ id, name, group, unscheduled: { count, days }, weeks }` in the order asked, `weeks` a cell per week;
- each cell `{ capacity, taskDays, booked, leave, load, over, count }`: days, `load` a ratio (1 is a full week, null when there is no capacity), `over` a boolean;
- `truncated`: true when more tasks matched than are summed.

A heatmap colours `load` per cell and opens a cell with `/api/workload/cell`. These fields are stable; new fields may be added.

**How the grid is read.**

- **Tasks as one text.** The tasks' values (assignees, sharers, bid, start and end relative to the first Monday) come back as one `string_agg` text, built by PostgreSQL's parallel workers. A scanner reads it character by character and adds each task to the sums at once, with no object per task. Row-by-row results cost more to send and parse than the grid's arithmetic.
- **Tasks without dates** come in the same text and are counted as unscheduled.
- **Bookings** are read beside the tasks: two pool connections per read.
- **The text is capped**: the statement reads at most the task limit plus one row.
- **Sums** go into flat arrays, a slot per person and week, as whole millionths of a day. The database hands tasks over in no fixed order, and floating sums in another order could round a cell to another hundredth from one read to the next.
- **A few people** (50 or fewer: a cell, the board's columns, a small group) are found through the assignee index first: a containment test per person on a multi-link (GIN), the column on a single link.
- **A cut grid** (more than 200,000 tasks) still keeps the first tasks by id: a second, ordered statement reads them.

**Rejected, with measurements:**

- **The whole aggregation in SQL**, as the 2026-12-15 note expected: 250 to 450 ms. A row per task, person and week costs more in PostgreSQL than the JavaScript sums.
- **Stored weekly rows** (option 2): still not needed.

**The page.** It drew all 13,000 cells of a whole studio, which took 820 to 980 ms in Chromium. Now:

- the grid scrolls inside the page;
- only rows near the view are drawn (row heights measured once, spacers around them), so about 50 rows are in the page;
- rows still in range are kept while scrolling, so a focused cell stays focused.

A redraw (live changes, other choices) keeps the scroll position, and row heights are measured again when they change (zoom, a narrower window).

A cell's popover shows the grid's sums at once and "Loading tasks…" until the cell read answers; a failed read says so with Try again.

**Result (p95, server, JSON included):**

| Request | Before | After |
|---|---|---|
| Whole studio, 26 weeks | 431 ms | 122 to 130 ms |
| Whole studio, 12 weeks | 231 ms | 82 ms |
| One project, 26 weeks | 239 ms | 71 ms |
| One department | 116 ms | 72 to 92 ms |
| A cell | — | 27 to 39 ms |

The answer is a third of its size, and drawing the grid takes 35 to 65 ms.

**Holidays** (ADR-0071 amendment). The sums count working days with the studio's holidays: the shared `workdaysBetween` for a task's whole span, and prefix sums over the range for weeks and capacity. The cell read uses the same holidays. None of the calendar is computed in SQL, so a change of holidays needs no change here.
