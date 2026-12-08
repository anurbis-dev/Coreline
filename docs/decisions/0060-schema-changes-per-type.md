# ADR-0060: Schema changes invalidate per type

- Status: accepted
- Date: 2026-12-07

## Context

ADR-0057 stores views, records, link names and the schema in the browser and validates them with a cache epoch that holds `meta_version`. Every schema change has two coarse effects:

- In open tabs, the hub sends `reload` (code `schema`) for every subscription, and the client clears its whole store.
- `meta_version` is in the epoch, so the next page load of every person, in every browser, clears the whole store again.

While a studio sets up its schema (several changes an hour, all from the admin panel), the cache is empty most of the time, and the first frame after a reload comes from the network. ADR-0057 named this as "not covered yet".

A field added to `asset` cannot change a view of `note` records. Being precise only needs two answers: which types a schema change touched, and which types a view reads.

## Options considered

1. **Keep the coarse rule.** It is simple and correct, but it makes the cache useless during setup, which is when the owner tries the product.
2. **Derive the touched types from the journal on demand.** For each `schema` event, read its `changes` and map them to types. Old events would be mapped with today's schema (a status list's users may have changed since), so the mapping is not stable over time, and a server restart rescans the journal.
3. **A table of per-type versions, written with the schema event** (chosen). Each metadata write names the types it touches, and moves their version in the same transaction (rule 2). The hub and `/auth/me` read the table. A subscription's dependencies are already computed by the hub (filter and row-condition paths, linked columns, path sorts, aggregates), so the server can tell each view which types it reads.

## Decision

### Server

- Migration `0024_schema_type_versions.sql`: `schema_type_versions (entity_type text primary key, version bigint not null)`, filled with every existing type at the current `meta_version`.
- `schemaEvent(c, actorId, changes, types)` takes the touched types, or `"all"`, and sets their version to the new `meta_version` (inserting rows for new types) in the same transaction as the event. The parameter is required, so a new metadata write cannot forget it. Which writes touch which types:
  - a field (create, update, retire, restore, order) → its entity type;
  - an entity type (create, update, retire, restore) → that type;
  - a status list → the types with a status field on that list;
  - per-project type or field switches → the types they name; copying a project's switches → `"all"`.
- `bumpMetaVersion` alone (pipeline configuration saves, ADR-0031) moves `meta_version` but no type: it changes only the loaded schema document, not any record or view.
- The cache epoch drops `meta_version`, and becomes `<server version>:<permissions version>`. `GET /api/auth/me` also returns `metaVersion` and `typeVersions` (`{ [type]: version }`).
- The hub:
  - Each subscription's `types` is the view's type plus `dependsOn`, `columnTypes`, `sortTypes` and `aggregateTypes`. It is sent in the `view` message as `types`.
  - The schema event carries its touched types in `changes.types`. The hub moves its `typeVersions` by the events, in journal order, rather than reading the table, which may already hold a later change whose event the hub has not processed yet. An event without `types` (journaled before this ADR) reloads every view, as before. The touched types go out in `{ t: "schema", version, types, typeVersions }` (`version` is the metadata version). Only subscriptions whose `types` meet the touched types get `reload` with code `schema`, and the others keep their deltas. A review is reloaded when its record's type was touched.
  - Permission changes reload every subscription, as before.
- CLI: `coreline schema versions` prints the map (ADR-0012).

### Client

- The store's owner record keeps `typeVersions` and `metaVersion` next to the user and epoch. A stored view keeps the `types` its `view` message carried.
- `Store.dropTypes(types)` removes, in memory and in the database:
  - views whose `types` meet the touched types, and views stored without `types`;
  - those types' link names;
  - those types' record documents (`record:<type>:<id>`);
  - every `schema:*` document.
  It then records the new versions. In-flight writes started before the drop are not stored (the generation counter of ADR-0057).
- On page open, with the same epoch, `adopt` compares the stored `typeVersions` with the server's. Types whose versions differ, or which are present on only one side, are dropped before anything stored is drawn. A different `metaVersion` alone drops the `schema:*` documents only.
- A `schema` message with `types` calls `store.dropTypes(types)` and drops the idle warm views that meet them (`views.schemaChanged(types)`). A `reload` with code `schema` no longer clears the store, since the `schema` message already did. A `schema` message without `types` (an older server) keeps ADR-0057's behaviour of clearing everything.
- The in-memory schema is still loaded again on any schema change: one request.

## Consequences

- A schema change keeps every view that does not read a touched type warm in memory, live over the socket, and stored for the next page load.
- Rule 3 holds: a schema change never widens what a person may see (permissions are separate and still clear everything), and a view that reads a touched type is never drawn from data stored under the old schema.
- A metadata write that names too few types would show stale fields until the next change of that type. The required parameter and a test per kind of write guard this.
- Upgrading the server clears every browser's store once (the server version is in the epoch).
- Protocol additions (`types` on `view` and `schema`, `typeVersions` and `metaVersion` on `/auth/me`) are additive. The agent and the CLI may ignore them.
