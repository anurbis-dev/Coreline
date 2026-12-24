# ADR-0090: Favourites and recent records

- Status: accepted
- Date: 2026-12-23

## Context

People jump between a handful of projects and records all day (gap audit 2026-12-22, row 17). The project switcher
remembered the last five projects in the browser only, so a second tab, a laptop or a phone started from nothing, and
nothing remembered the records a person opened. Linear has favourites (any issue, project or view) in the sidebar and a
"recent" list in its command menu; Jira stars projects, boards and filters and lists "Recent" in its search before any
text is typed; Asana has favourites in the sidebar and recents in search. All of them keep both per person on the
server, so they follow the person between devices, and none shows a recent item the person can no longer open.

Constraints: realtime means deltas (rule 5), so a star set in one tab shows in another without a reload; permissions on
every read path (rule 3), so a record the reader lost access to is never shown, not even by name; every change of shared
state writes an event (rule 2); recording a recent must cost nothing visible when a record opens.

## Options considered

1. Keep both in the browser (local storage). Free and instant, but per device, which is the problem being solved.
2. Store them in the person's saved settings (one JSON document). One row, but every star rewrites the whole document,
   concurrent tabs overwrite each other, and filtering by permissions means parsing the document on every read.
3. Two small per-person tables, read through the query layer, changes pushed on the person's own realtime channel.

## Decision

Option 3 (migration 0039).

- **Favourites** (`favourites`: person, entity type, record id, starred at). Any record can be starred, as in Linear and
  Asana; projects are the main use (the project switcher lists starred projects first, by name). At most 500 per person,
  counted on what the person sees: at the limit, the oldest star of a record they can no longer see (hidden, trashed,
  purged) is dropped to make room (named in the event as `dropped`); with all 500 visible the star is refused with a
  message, so the table stays bounded and a person is never blocked by stars they cannot find. Starring needs the record to be visible (404 otherwise, like a follow);
  removing a star always succeeds and says nothing about the record. A star is a choice the person makes and keeps, so it
  is journaled as a `_favourite` event (like `_follow`, rule 2) and visible in the administrator's journal.
- **Recents** (`recents`: person, entity type, record id, opened at). A record is recorded when the person opens its
  page or picks it in a list (the inspector, the list pane, My Tasks, the phone sheet), not when a list shows its first
  row by itself, and a project when they enter it; once per open (the client records it 1.5 s after the open and not if
  it was closed before, so flicking through rows records nothing). Opening it again moves it to the top. At most 50 per person: the write
  deletes everything past the 50th in the same statement, so the table never grows. Recording needs the record to be
  visible. Recents are a read log, not a change to shared data: they are not journaled (that would put every record open
  in the journal, wake the realtime pump for every client, and turn a private convenience into an audit trail of who
  looked at what), and no other person, administrators included, can read them.
- **Reading, rule 3.** `GET /api/me/favourites` and `GET /api/me/recents` read the person's rows and then the records
  through `queryRecords` with the reader's access, one query per entity type. A record the reader can no longer see, a
  record in the trash, or a type that was retired is left out; nothing in the answer says that anything was left out.
  Rows of hidden records are kept, not deleted: a favourite of a project the person left comes back if they rejoin, and
  an old recent falls off the end on its own.
- **Realtime.** A change sends `pg_notify('personal', …)` with the person, the kind, the operation and the record. Every
  server process listens; the hub sends `{ t: "personal", kind, op: "upsert", item }` to that person's own sockets only,
  after reading the record with that socket's access (so a record hidden since is not sent), or
  `{ t: "personal", kind, op: "remove", type, id }`. Clients apply it by key; recents keep their own 50 cap.
- **Web.** One client store (`lib/personal-marks.js`): stored copy first, server behind it (ADR-0057), deltas from the
  socket. Star toggles in the project switcher, on the record page header and in the inspector header. The global search
  shows "Favourites" and "Recent" when the box is focused and empty (Jira and Linear behaviour), with a hint while they
  load and nothing at all when both are empty. The switcher's "Recent" projects now come from the server list (the
  browser list is read once as a fallback while the server list loads).
- **CLI** (ADR-0012): `coreline favourites`, `coreline favourite TYPE ID [--remove]`, `coreline recents [--limit N]`,
  `coreline recent TYPE ID`.

Not in this step: favourite saved views and dashboards (they are not records), ordering favourites by hand, and a
favourites section in the sidebar (Coreline has no sidebar; the switcher and search are where people look).

## Consequences

- Recording a recent is one indexed upsert plus one visibility read; reading the lists is one indexed read plus one
  query per entity type in them. Both are measured against the budgets in `docs/ARCHITECTURE.md` in
  `docs/benchmarks/2026-12-23-favourites-recents.md`, as is the time for a star to reach another tab.
- A record's name in either list is always the reader's current view of it, never a stored copy, so a rename shows and
  a hidden record cannot leak through an old name.
- Adding favourites of non-record things later needs a separate kind column, not a new table.
