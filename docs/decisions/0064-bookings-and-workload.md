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
