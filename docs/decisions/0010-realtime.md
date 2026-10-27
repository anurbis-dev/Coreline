# ADR-0010: Realtime views over WebSocket

- Status: accepted
- Date: 2026-10-27

## Context

M3: a change must reach other clients in under 300 ms, clients apply deltas by key (AGENTS.md rule 5), a client catches up after a dropped connection without reloading, and 500 subscribers must work. Every delta passes the reader's permissions (rule 3). The journal (ADR-0007) gives a total order: commit order equals `seq` order, so "everything up to `seq` N" is a consistent cut.

## Decision

### Protocol

One WebSocket per client at `/api/ws`, authenticated like HTTP (session cookie or Bearer token at upgrade). A cookie is accepted only when the page's `Origin` is the same host. The session is re-checked every minute and on permission changes; a socket whose session ended (sign-out, expiry, deactivation) is closed with code 4401. JSON messages:

- client: `sub { sub, type, filter?, sort? }`, `unsub { sub }`, `ping`;
- server: `hello { seq, schemaVersion }`, `view { sub, seq, ids }` (the full ordered id list of the view at `seq`), `delta { seq, changes: [{ sub, op: "upsert" | "remove", record? , id }] }`, `reload { sub?, reason }`, `schema { version }`, `error { sub?, message }`, `pong`.

A view is ids only (rule: views store lists of ids; records live in the client's normalized cache). Records come with upserts, or from `POST /api/query` by id for the initial fill. Views are capped at 100,000 ids; a larger view gets an `error` asking the client to narrow it.

### Consistent start

`sub` runs the view's id query in a `REPEATABLE READ` transaction and reads `journal_counter.seq` in the same snapshot. Because commits happen in `seq` order, the ids reflect exactly the events up to that `seq`; the server then applies every later event to the view. No event is missed or applied twice.

### Delta pipeline

- One `LISTEN events` connection per server process. On notification, read events after the last processed `seq` in order, in batches.
- Per batch: load the changed records once (full rows), plus linked records needed by filter paths, then decide membership for each subscription **in memory with the shared JavaScript evaluator** (the reason the filter language has one). The row condition from the reader's permissions is evaluated the same way and the record is stripped to the reader's visible fields.
- For each changed record and subscription: matches now → `upsert` (and the id joins the view); does not match but the id is in the view → `remove`. Nothing is sent about records the reader never had in the view.
- Views whose filter goes through a link path (`entity.sequence`) also depend on the linked type: when such records change, the view's id query is re-run and the difference is sent as upserts and removes.
- Permission changes send `reload` to the affected user's views; schema changes send `schema` and `reload`.
- Each subscription keeps its id set in memory (a `Set`); 100,000 ids cost a few MB, typical views are far smaller.

### Catch-up

After a dropped connection the client re-subscribes each view with `since: N` (the last `seq` it applied). The server sends the new id list (`view`) plus upserts for records in the view changed after `N`, so the client refetches nothing else. If more than 10,000 events happened since `N`, the server answers `reload` instead.

## Consequences

- The in-memory evaluation must agree with SQL; the shared filter cases already guarantee this, and the realtime tests compare deltas with fresh queries.
- One server process holds all subscriptions of its clients. Several server processes each listen and evaluate independently (fan-out through PostgreSQL notifications); Redis is only needed at a much larger scale (roadmap "Scale").
- Sorting is the client's job: it inserts upserted ids using the sort fields in the record (the server includes sort fields in upserts).
