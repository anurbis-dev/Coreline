# ADR-0095: The person page as a shared record layout

- Status: accepted
- Date: 2026-12-24

## Context

Gap audit row #18 (`docs/plans/shotgrid-parity.md`): ShotGrid has a People app with a profile per person (their
tasks, bookings, time). Coreline already has every piece: the generic record page of the `person` type, a tab per
type linking to it (ADR-0034), shared layouts per project and role (ADR-0069), the workload grid (ADR-0064) and My
Tasks. The audit's advice was "rethink: a role layout for `person` with tasks, bookings and time tabs; no new page".

What a person's page looked like on a fresh starter server (`/data/person/:id`):

- ten tabs: Activity first, then every linking type in schema order (bookings, notes as author, to and cc,
  playlists, tasks as assignee and as reviewer, time logs, versions), most of them empty for most people;
- it opened on Activity, a stream of "created this task" items, not on the person's work;
- the task and time log tabs mixed records of every project with nothing to tell the projects apart.

The owner's decisions: build for administrators now and roles later (a role-specific layout must be addable without
rework); adjust toward the technically sounder solution; UI questions follow Jira / Asana / Linear practice.

Rules that apply: schema is data (no code may name `person`, `task` or `booking`), permissions on every path,
realtime deltas, i18n, mobile, honest UI states.

## Options considered

1. **A dedicated People page** (a profile screen with its own tabs and widgets).
   - Pros: free to design.
   - Cons: a second record page to keep in step with the first (fields, permissions, realtime, history, trash); code
     that names the person type, against rule 1. The audit already rejected it.
2. **Hardcode the person tabs in the web client** when the type is the workload model's person type.
   - Pros: no data.
   - Cons: a layout that an administrator cannot change; a second way to order tabs beside ADR-0069.
3. **A shared page layout for the person type, shipped as starter data** (ADR-0069 slot: studio-wide, everyone),
   plus two generic fixes to the record page that the person page shows up. Chosen.

## Decision

Option 3.

### The starter layout is data

`ensureStarterSetup` (ADR-0044) writes one record layout slot, from `STARTER_RECORD_LAYOUTS` in
`apps/server/src/setup/starter.ts`, as it writes the overview, filter sections and models:

```json
{ "person": { "headerFields": ["department", "email"],
              "tabs": ["link:task:assignees", "link:booking:person", "link:time_log:person", "activity", "fields"] } }
```

- **Slot:** `page`, studio-wide (`project` null), everyone (`role` null): the lowest slot in ADR-0069's
  resolution order, so any project or role layout set later wins over it. Roles later need no new code: a role slot
  is set from the page menu ("Shared layout for roles…") or `coreline layouts set person --kind page --role KEY`.
- **Cut to the schema:** a template without bookings or time logs keeps the tabs it has (`starterLayoutFor`); with no
  link tab left, nothing is written.
- **Checked and journaled** like a layout set by a person: `checkLayout` against the whole schema, a
  `_record_layout` event in the same transaction, with no actor (the starter's other writes have none either). The
  starter never overwrites a slot that holds a layout (`seedLayout`).
- **Why these tabs (Jira / Asana / Linear practice).** A profile in Linear opens on "Assigned" issues, Jira's on
  "Assigned to" and "Worked on", Asana's on the person's tasks; activity comes after work. A production profile adds
  what ShotGrid's People app shows: bookings and time. Reviewer tasks, notes, playlists and versions stay one click
  away: the page's tab editor ("Configure page appearance…") adds them for oneself, the shared layout for everyone.
- **Existing servers** do not run the starter again. An administrator applies the same layout from the page menu,
  or with `coreline layouts set person --kind page --layout '<the JSON above>'` (`docs/STATUS.md`).

### A record page opens on its layout's first tab

The page opened on Activity whatever the layout said. Now, until the person picks a tab, the page shows the first
tab of the layout in use (the shared one, or the person's own): a tab picked by hand stays while the inspector moves
between records, as before. For a type with no shared layout nothing changes: the default layout puts Activity first.

### Studio-wide records show the project in a tab of project records

On a record that belongs to no project (a person, a department), a tab of a project-scoped type lists records from
every project the reader may see. Its table now starts with a Project column (the built-in `project` link,
`linkedColumns` in `lib/record-paths.js`). Records of a project page and studio-wide linking types (bookings) are
unchanged.

### What is not done

- **No new data or server route.** The slot table, the reader's resolution, permissions (a reader sees only the tabs
  and fields they may see, ADR-0069) and the CLI already exist; no migration.
- **No per-tab columns or sort.** A tab still shows the type's first five fields, oldest first, up to 100 rows. A
  layout key for a tab's columns can come later if studios ask; it would be another optional key in the same layout.
- **No load summary on the page** (this week's load, as the workload grid computes it). The workload grid already
  links each row to the person's page; a header widget can come with the dashboards' widgets if wanted.

## Consequences

- A fresh server's person page is a profile: tasks, bookings, time, then activity; department and email in the header.
- Every record page whose shared or personal layout does not start with Activity now opens on that first tab.
- Role layouts for people (an artist's own profile, a producer's view) are a slot each, with no code change.
- The starter's journal holds one more event (`_record_layout`), read by the administrators' journal only.
