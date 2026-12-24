# ADR-0070: Query fields

- Status: accepted
- Date: 2026-12-16

## Context

ShotGrid has **query fields**: an administrator defines a field on a type, and its value is computed from records that link to it. Examples: a shot's task count, the sum of its tasks' bids, the latest version's status, "Anim status" (a pivot). The owner wants them now.

The parity plan had skipped them ("Skipped on purpose": summary columns that anyone adds to a view instead). That gives no shared definition, no filter and no sort. ADR-0020 recorded the gap: "Filtering on a summary needs a stored computed field (later)".

What already exists:
- **Summary columns (ADR-0020, `apps/server/src/data/columns.ts`).** `count`, `count_distinct`, `sum`, `avg`, `min`, `max`, `breakdown`, `list` and `latest` of the records of a type whose link `via` points at the row, with any filter. They are computed for a page, with the reader's permissions, and refreshed after `columns_stale`.
- **Path filters and path sorts (ADR-0048)**, with realtime resends of reordered views.

Constraints:
- **Rule 1, schema is data.** A query field is defined in the admin panel and stored as field metadata.
- **Rule 3.** Only records the reader may see count, and only fields the reader may see are summarized. A value must never reveal hidden records, neither shown nor through the order of a sort or the result of a filter.
- **Rule 4.** Filters on query fields must work in the shared filter language: compiled to SQL on the server, evaluated in JavaScript on clients.
- **Rule 6.** Grids that filter or sort by a query field stay within the budgets.

## Options considered

1. **Materialized values.** Values are stored in a column and kept current by the write path, with events. Reads, filters and sorts are as fast as for any stored field.
   - A stored count includes every child, so it is wrong for any reader with a row condition on the child type (rule 3).
   - A per-reader copy is not possible. A per-role copy multiplies storage and writes.
   - Every child write cascades to its parents and journals events nobody made. One task edit becomes a shot event: the journal fills with derived changes, and realtime deltas double.
2. **Computed on read, as SQL expressions.** The value is a correlated subquery over the child type, under the reader's row condition, used in the select list, the WHERE and the ORDER BY of the same statement.
   - It is permission-aware by construction and costs nothing on writes.
   - The cost is paid on reads. It is bounded by an index on the link (see Performance).
3. **Option 2 now, a materialized cache later where it pays.** For example, one studio-wide value used only for readers with no row condition on the child type.

## Decision

Option 2, keeping option 3 open. The same expression that computes a value for display filters and sorts by it, so the three always agree for each reader.

### Definition (schema is data)

A query field is a field of the parent type with `storage = "query"` and a definition in its settings:

```json
{ "query": { "type": "task", "via": "entity", "op": "count", "field": "bid", "filter": { ... }, "sort": [ ... ] } }
```

- **`type`** is the child type. **`via`** is the child's link field to the parent. It may be a single link (with several targets allowed) or a multi link (a person's tasks through `assignees`). It must be stored in a column with its index (a fast filter): otherwise every value would scan the child table.
- **`op`**: `count`, `sum`, `avg`, `min`, `max`, `latest`. `breakdown`, `list` and `count_distinct` stay summary columns: their values are not scalars that a filter or a sort can use.
- **`field`**: the child field summarized. It is not needed for `count`. It must be stored, not another query field: no nesting in this version, so no cycles.
- **`filter`**: any filter on the child type, in the one filter language, with paths and relative dates. It must not use query fields.
- **`sort`**: for `latest`, which child comes first. The default is newest first by creation.
- **The field's type is derived, not chosen:**
  - `count` is a whole number;
  - `sum` and `avg` are numbers;
  - `min`, `max` and `latest` take the summarized field's type, settings included (a status list, enum values, link targets, decimals).

  So everything that works by field type works unchanged: display, formatting, filter operators in the shared language and their JavaScript evaluation, sort order, and the column and filter pickers.
- **Read-only.** Writes to a query field are refused (400), in batches and imports alike.
- **Validated on save:**
  - the child type and `via` exist, and `via` targets the parent;
  - `field` suits `op`;
  - `filter` and `sort` validate against the child type.

  A field that a query field uses (`via`, `field`, a field in `filter` or `sort`) cannot be retired or have its type changed while the query field exists. The error names the query field.
- **Journaled** like every schema change (rule 2): creating, editing and deleting a query field writes the `schema` event and moves the versions of the parent type and the child type (ADR-0060). Values themselves write no events: they are not stored.

`FieldDef` in `packages/shared` gets an optional `computed: true`. Write validation refuses values for such fields, and clients render them read-only. `StorageResolver.field` returns a third kind, `{ kind: "query", spec }`.

### Values on read

- **One expression per field and reader.** It is compiled from the definition with the reader's access (the compile layer receives it, as `prepare` does for row conditions):

  ```sql
  (SELECT count(*) FROM e_task c
    WHERE c.f_entity_id = t.id [AND c.f_entity_type = 'shot'] AND c.deleted_at IS NULL
      AND <reader's row condition on task> AND <the field's filter>)
  ```

  - A multi link reads `c.f_assignees @> jsonb_build_array(jsonb_build_object('type', $t, 'id', t.id))`, served by its GIN index.
  - `latest` is `ORDER BY <sort> LIMIT 1`.
- **Permissions (rule 3):**
  - The query field is a field of the parent type, so field visibility on the parent applies to it as to any field.
  - Only child records the reader may view count: the type permission, and the row condition compiled into the subquery.
  - If the reader may not see the child type, or the summarized field, or a field the filter or sort uses, the value is null for that reader. A schema-level field must not fail a whole query for one reader.
  - Filters and sorts use the same per-reader expression. So an order or a filter result never reflects hidden records: a value can only differ between readers the way their visible records differ.
- **Where values appear.** In `fields` of records read through `/api/query`, `/api/records` and record-by-id reads, like any visible field. Each query field is computed only for the page being returned.
- **Filters and sorts.**
  - The compile layer substitutes the expression wherever the field is named: own fields, and paths that end on a query field of a linked record (`entity:shot.task_count`).
  - Keyset paging works as for path sorts: the cursor carries the value.
  - Group counts and summaries (ADR-0048) refused query fields in the first version (400). Since 2026-12-21 they take them: see the amendment below.

### Realtime (rule 5)

- **Deltas of the parent type carry no query field values.** Computing them per subscriber on every write would be the cost option 1 avoids. A client keeps the value it has.
- **The view's read types (ADR-0060) include each visible query field's dependency types:**
  - the child type;
  - the types its filter and sort paths go through;
  - the types the reader's row condition on the child type goes through.

  A change to one of them that the reader may see sends `columns_stale` with those types (ADR-0020, the same throttle); changes to hidden records send nothing, so notices reveal no hidden activity, and a reader who may not see the child type gets none at all. An edit of a row itself names that row (its delta carries no value). The client then re-reads its visible rows' query fields (`/api/columns` gains a `{ field: key }` spec for that).
- **A view filtered or sorted by a query field** is sent again (`view`, its ids in the new order, as for a path sort, ADR-0048) after a visible change of these types, at most once a second per view, so membership and order stay right without re-running every view on every write. Its own records' changes are judged in SQL, since a record carries no query field values.
- **Clients evaluate filters (rule 4)** with the value they hold, as for any field. Between a child change and the refresh, a client-side check can be one step behind the server. The server's resend corrects it.

### Performance (rule 6)

- **A page of 100 rows:** one indexed lookup per row and field. It must add under 20 ms per query field on the benchmark dataset (100k tasks on 12,500 shots).
- **Filtering or sorting a whole type by a query field:** one lookup per parent row, so the work grows with the number of child links read. The budget is that of a filter: **under 150 ms server-side** for shots by task count, and by latest task status with a step filter, on the same dataset, measured in `tools/bench` before the filter and sort PR merges.
  - If it does not fit, the compiler switches to one grouped pass over the children, joined to the parents (`LEFT JOIN (SELECT via, count(*) … GROUP BY via)`), when a statement reads the whole set.
  - If that does not fit either, option 3 comes next, for readers without a row condition on the child type.
- **The `via` index is required** (see Definition), so no query field reads a child table without one.

### CLI (ADR-0012)

- `coreline schema add-field TYPE KEY --label L --query '{"type":"task","via":"entity","op":"count"}'`, and `schema update-field TYPE KEY --query JSON`. No `--type`: the type is derived.
- Values show in `coreline query` and `coreline get` output. `--filter` and `--sort` accept query fields.

### Delivery

1. **Server and CLI:**
   - meta: storage kind, validation, references, derived type;
   - values on read with permissions; filters and sorts in the compile layer;
   - refusal of writes and of grouping;
   - realtime dependencies and resends;
   - tests (the same values through value, filter and sort, for a reader with a row condition, with hidden fields, for JSONB and column parents);
   - the benchmark.
2. **Web:**
   - Admin → Schema: a query field form (child type, link, operation, field, filter with the shared filter builder, sort for latest);
   - read-only cells in the grid and on the record page;
   - sort and filter through the existing pickers, which already go by field type;
   - refresh after `columns_stale`;
   - i18n, mobile and screenshots.

## Consequences

- One definition serves the grid, the record page, filters, sorts, saved views, role layouts and the CLI, with the reader's permissions everywhere.
- Summary columns (ADR-0020) stay for ad hoc summaries and for the non-scalar operations. A query field is a named, shared, filterable one.
- Writes stay cheap. Reads that filter or sort by a query field cost a lookup per row: that is the measured trade-off. The fallbacks are written above in order.
- No value history: a query field has no events of its own. Its history is the history of the child records.
- The parity plan's "Skipped on purpose" line on query fields is replaced by a pointer to this ADR.
- **Measured** (`docs/benchmarks/2026-12-16-query-fields.md`, 100k tasks on 12,500 shots):
  - a page of 100 with three query fields: +3 ms;
  - filters: 5–47 ms;
  - sorts: 46–136 ms;
  - a sort under a row condition: at the 150 ms limit.

  The grouped pass, tried by hand, cuts that case to 9 ms but does not help sums. It stays the first fallback, to switch on for whole-set sorts under a row condition if they show up as slow.
- **The grouped pass is on (2026-12-21)** for whole-set sorts when the reader's row condition on the child type is selective: it keeps at most a tenth of the child rows, counted with a cap one row past that share, since a JSONB condition has no statistics (`selectiveTypes`, kept 5 minutes). There, one grouped read of the reader's children, starting from the rows in scope, replaces the lookup per row: an artist's sorts go from 158–174 ms to 17–28 ms p95, sums included. A condition that keeps most rows (a producer's project) and readers without a condition keep the lookup per row, unchanged from before. Report: `docs/benchmarks/2026-12-21-query-fields-grouped.md`.

## Amendment (2026-12-24): the latest record itself

`latest` without `field` returns the latest child record as a link (derived type `entity`). See ADR-0097.

## Amendment (2026-12-21): grouping and summaries over query fields

The aggregation engine (ADR-0048) groups by and summarizes query fields:
- group counts, which feed filter-panel sections and group headers in the grid;
- column summaries and the summary row;
- group by in the grid;
- charts.

Each engine part reads the value with the reader's own expression, the one shown, filtered and sorted by, so a count never includes records the reader may not see (rule 3). Three details:

- **Through a link** (tasks by their shot's task count), a missing or hidden linked record gives no value, not a count of 0. The engine counts records per link value first (ADR-0048), so each linked record's value is worked out once.
- **Selective row conditions.** A reader whose row condition on the child type is selective gets the grouped pass in the engine too: one grouped read of their children, starting from the rows in scope, the same rule as for sorts. Without a row condition, a lookup per record stays. One grouped read of all children was measured and helped only "latest".
- **Realtime and the counts cache.** Counts cached for panels, and `aggregates_stale` notices, depend on the types a section or filter over a query field counts: its child type and what its filter reads.

**Measured** (`docs/benchmarks/2026-12-21-query-fields-grouping.md`, 100k tasks on 12,500 shots; p95):

| Request | p95 | Budget |
|---|---|---|
| Count section | 42 ms | 150 ms |
| Count section, tasks through their shot | 65–69 ms | 150 ms |
| Artist's count section | 12 ms | 150 ms |
| Artist's summary row | 8 ms | 300 ms |
| "Latest" section | 100–134 ms | 150 ms |
| Summary row with sums | 126–153 ms | 300 ms |
| Group by a count, with sums | 115–130 ms | 300 ms |

A sum section beside two other sections sits around the panel budget (p50 99 ms; p95 111, 139 and 193 ms in three runs). Sum and "latest" sections are the heavy kind, like non-indexed fields, and studio default sections should keep to counts.
