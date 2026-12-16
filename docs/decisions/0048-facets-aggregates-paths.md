# ADR-0048: Facet counts, aggregates, and sorting by link paths

- Status: accepted
- Date: 2026-12-02

## Context

Stages 2 to 4 of `docs/plans/shotgrid-parity.md` need three things from the server:

- **F1, the Filters panel.** Value counts for any field, including:
  - multi-value fields (`multi_entity`, `tags`, `multi_enum`);
  - fields through links ("Link ▸ Shot ▸ Sequence");
  - date and number ranges.
  
  Each section counts with the panel's other sections applied but not its own. All open sections load in one round, and counts stay live.
- **F2, deep fields.** Sorting and grouping by a link path, and a realtime signal for path columns that does not fire on every event of a burst.
- **F3, summaries.** Count, sum, average, min, max, earliest / latest, status breakdown and "% in status". These are computed over the whole filtered set, both for the totals and per group.

Today `/api/group-counts` groups by one field of the type itself, only for single-value types, one field per request. There is no aggregate endpoint, and sorting takes only the type's own fields.

Rules that apply: permissions in the query layer on every path (rule 3), one filter language (rule 4), deltas only (rule 5), budgets (rule 6).

## Options considered

1. **Counts and summaries on the client** from loaded records. No server work, but wrong as soon as the grid holds only a window of a big result. Rejected: summaries must cover the whole result (F3).
2. **Separate endpoints**: a richer `group-counts`, a new `aggregate`, each with its own SQL. Two code paths for the same counting, which would drift (null handling, multi-value elements, hidden hops).
3. **One aggregation engine** (`apps/server/src/data/aggregate.ts`) that compiles a request into one SQL statement. Its pieces are `GROUP BY GROUPING SETS`, one `UNION ALL` part per section, and left joins per link hop under the reader's row conditions. `/api/group-counts` and `/api/aggregate` are thin routes over it, and so will be later charts and overview widgets.

## Decision

Option 3.

### Filter language additions (rule 4, both implementations)

`in`, `contains_any`, `between` and the relative date operators already exist (ADR-0006 and its amendment). The panel needs one more thing:

- **Relative bounds for comparisons.** `gt`, `gte`, `lt`, `lte` and `between` on `date` and `datetime` fields accept a calendar period `{ "unit": "day|week|month|year", "offset"?: n }` instead of a fixed value. The period is the same as for `in_calendar`, counted from the current one, with weeks starting on Monday:
  - `lt` means before the period starts ("overdue" is `{ "field": "due", "op": "lt", "value": { "unit": "day" } }`, before today);
  - `gte` means from its start;
  - `gt` means after its end;
  - `lte` means up to its end;
  - `between [a, b]` means from the start of `a` to the end of `b`. Fixed and relative ends can be mixed.
  
  Like the other relative dates, bounds are resolved to fixed values when the filter is validated, in the reader's time zone. So the SQL compiler and the JavaScript evaluator compare against the same values, and role rules refuse them.
- **Period ends of date-times are exclusive starts.** A date-time period ends where the next one starts: `gt` end becomes `gte` next start, `lte` end becomes `lt` next start, and `in_calendar` on a date-time becomes `gte` start and `lt` next start. Stored date-times keep microseconds while JavaScript compares milliseconds, so an inclusive "last millisecond" end could make the two sides disagree on a value such as `23:59:59.9995`. This also changes the existing `in_calendar` for date-times. Dates keep inclusive ends.

The panel compiles its state to plain filters:
- value lists become `in` / `contains_any`, plus `is_null` for "(none)"; a checkbox section becomes `is` (or an `or` of both values);
- ranges become `between` / `gte` / `lt`, fixed or relative;
- text becomes `contains`.

Nothing new is needed for the presets: today is `in_calendar` with `day`, this week is `in_calendar` with `week`, the next 7 days are `in_next`, the last 7 days are `in_last`, no date is `is_null`, and overdue is `lt` with `{ unit: "day" }`, ANDed with the status condition the studio means by "not final".

### The aggregation engine

- **Input.** One or more *queries* over one entity type. Each has a filter (validated and compiled exactly as for `/api/query`, with the reader's row condition), up to 3 group levels, and up to 20 aggregates.
- **Group levels and aggregate fields** are field paths in the filter syntax (`entity:shot.sequence.status`). Hops go through single links only; a multi-value field may be the last segment.
- **Hops.** Each hop is a `LEFT JOIN LATERAL` to the linked record under the reader's row condition for that type (rule 3). A hop to a deleted or hidden record gives null, as path columns do (ADR-0020). Fields must be visible to the reader, otherwise the request is invalid.
- **Multi-value fields** group by element. Lists hold no duplicates (the write path drops them), so a record counts once in each of its values, and a record with an empty list counts once under `null`. Group sets that contain such a level are computed in their own SQL part, so the totals and the levels above it still count each record once. Without multi-value levels, all levels are one `GROUPING SETS` pass.
- **Native columns.** Values are grouped, ordered and cut on their native SQL columns (a link is two: id and type) and turned into JSON once per group. Building JSON per row (`jsonb_build_object`) and ordering JSON cost more than the grouping itself.
- **Buckets.**
  - `date` and `datetime` take `day`, `week` (Monday), `month` or `year`. A group's value is the first day of its period, `"YYYY-MM-DD"`. Date-times are counted in the request's `timeZone`, which defaults to UTC.
  - Number types take `{ "width": w }`. A group's value is the lower bound, `floor(v / w) * w`.
  - A `datetime` can only be grouped with a bucket; `longtext`, files and images cannot be grouped.
- **Order and limits.** Groups come ordered by value, ascending, with empty last (or by count with `order: "count"`). The first level is cut at `limit` groups; a nested level at `limit` groups under each kept parent, and groups whose parent was cut are dropped. Ordering by count works with one level only: with nested levels, the cut of children would need their parents' order in SQL, and without it every child of every parent would come back. `truncated` says something was cut.
- **Lists aggregated and grouped.** A list that is both a group level and the field of a `breakdown` or `count_distinct` is unnested twice, so a group's records still show their other elements (the "urgent" group's tasks also count their "vfx" tag).
- **The final link of a path** is a field value like any other: a link from a visible record to a record the reader may not see is shown (as `/api/query` shows it); only fields read *through* a hidden record are empty.
- **Values come back in the form records carry them:**
  - links as `{ type, id }`;
  - dates as `"YYYY-MM-DD"`;
  - date-times as ISO instants;
  - numbers as numbers.
- **Parts run side by side.** Each nested `groupBy` and each facet (panel section) is its own SQL part: at project scale the cost is hashing rows into groups, not reading them, so one pass with many grouping sets is no faster than separate passes (measured), while separate parts run on separate connections, at most 4 at once per request. They share one snapshot (`pg_export_snapshot` in a read-only repeatable-read transaction), so totals and sections agree when writes happen meanwhile. With a single client (inside a transaction) the parts are one `UNION ALL` statement.
- **No JIT.** The server's connections run with `jit = off`. Planner estimates for set-returning functions (100 rows per list) pushed these statements over `jit_above_cost`, and compiling cost 20 to 40 ms per statement for nothing; requests here are short.

### `POST /api/group-counts` (F1)

- **The old form** `{ type, field, filter? }` → `{ groups }` keeps working. It now also takes `bucket` and `timeZone`, accepts every groupable field and path, returns up to 5,000 groups and says `truncated` when there were more.
- **The batch form** is `{ type, filter?, timeZone?, sections: [{ key?, field, bucket?, selection?, order?, limit? }] }` → `{ sections: { key: { groups: [{ value, count }], total, truncated } } }`.
  - `selection` is the section's own clause, the values ticked in it, as a filter.
  - Section *i* counts the records matching `filter` and the `selection` of every **other** section. That is the ShotGrid rule: a section's counts ignore its own ticks.
  - `total` is the number of records the section counted, each once. It is not the sum of the groups, which differs for multi-value fields.
  - At most 20 sections. `limit` defaults to 200 and is at most 1,000.
  - Sections whose effective filter is the same are one query of the engine (facets), so their total and filter are computed once.

### Default sections as data (F1)

The panel (docked on the right, owner's correction) shows a default set of basic fields per type, and people add and remove sections; their list is page and view config. The default set is the studio setting `ui.filterSections`: `{ "<type key>": [{ "field": "<path>", "bucket"? }] }`, at most 20 per type. Administrators edit it like other settings (ADR-0015). Every signed-in user reads it through `GET /api/ui-settings`, limited to sections they can count (visible types and fields, groupable, a bucket that fits), without repeated keys; a type left with none is left out, so the client's ranking applies. A type without an entry gets the client's ranking (status, links, choices, people, tags).

### Counts cache (F1 budget)

Section counts are cached in the server process (`apps/server/src/data/counts-cache.ts`), per section:

- **Key:** the reader's fingerprint (schema version, visible types and fields, row conditions, linked record, projects), the type, the time zone, the section's effective filter (base and the other sections' selections), its field, bucket, limit and order. Readers with the same rules share entries; any difference in rules gives a different key (rule 3).
- **Validity:** an entry is used while no record of a type it depends on has changed since it was computed: the type, the types its filter and path go through, and the types the reader's row conditions go through, closed under row conditions. Each request reads the one-row journal counter and, when it moved, only the new journal rows by primary key, so "last change per type" needs no index and works with several server processes. A gap of more than 10,000 events, or a restored database, drops everything.
- **Age:** an entry is used for 60 s at most, so relative dates ("today", "last 7 days") move with time; a panel can show "today" up to a minute late around midnight.
- **Size:** 5,000 entries, least recently used dropped first; keys carry a short id per distinct rule set, not the rules themselves.
- **Restores:** a restored database is noticed when its journal counter is behind the cache's; one whose counter has already passed it is caught only by the 60 s age limit.
- Ticking a value changes the other sections' filters but not the ticked section's own, so its counts come from the cache.
- Only the batch form of `/api/group-counts` uses it; the one-field form and `/api/aggregate` count every time.

### `POST /api/aggregate` (F3)

`{ type, filter?, timeZone?, groupBy?: [path | { field, bucket? }], aggregates: [{ key?, op, field?, values? }], limit? }`

The response is `{ count, values: { key: value }, groups?: [{ by: [v1, ...], count, values }], truncated }`.
- `groups` holds a row per group at every level; a row's level is `by.length`. The client builds the tree.
- `limit` caps the groups per level: 1,000 by default, at most 5,000.

Operations by field type. Anything else is refused with 400.

| op | fields | value |
|---|---|---|
| `count` | none | records |
| `count_value`, `count_empty` | any groupable or multi-value field | records with / without a value |
| `count_distinct` | groupable and multi-value fields | distinct values (elements for lists) |
| `sum`, `avg` | number types | number, null when empty |
| `min`, `max` | number types, date, datetime, text | the value |
| `earliest`, `latest` | date, datetime | min / max |
| `breakdown` | status, enum, checkbox, text, entity, multi-value | `[{ value, count }]`, most common first, at most 100 values per group |
| `percent` | status, enum, checkbox; `values` required | share of the group's records whose value is one of `values`, 0 to 100 |

Hidden records are never counted, and hidden fields cannot be aggregated or grouped (rule 3).

### Sorting by a link path (F2)

- `sort` in `/api/query`, realtime views and saved views accepts a path (`{ "field": "entity:shot.sequence.code" }`); a saved view's `groupBy` may be a path too.
- Each hop is a correlated subquery under the reader's row condition. A hidden or missing hop sorts as empty, last when ascending.
- The final field must be sortable, as for own fields.
- The page cursor carries the path values, so keyset paging stays exact.

### Grouping by a link path (F2)

Server-side, `group-counts` and `aggregate` take paths, as described above. Client-side grouping of loaded rows reads path columns (ADR-0020) and needs no server change.

### Realtime (rule 5)

- **Path sorts.** A view sorted through a path depends on the hop types. When one of their records changes, the view is sent again (`view` with the ids in the new order), because deltas carry no order; clients already take a repeated `view` as the new list.
- **Throttled `columns_stale`.** It is sent at most once per second per subscription. The first notice goes out at once. Later ones within the second are merged (types and ids united) and sent when it ends. So a burst of task edits refreshes the page once.
- **`aggregates_stale` (new).**
  - A subscription can ask for it with `aggregates: { paths?: [...] }`. The server then sends `{ t: "aggregates_stale", sub }`, throttled the same way, when a record of the type, or of a type reached through the filter's or the given paths, changes.
  - This includes records outside the view, since panel counts cover more than the current selection, but only records the reader may see now (or a record of the view that just left it): a change to a hidden record sends nothing, so the timing of notices reveals nothing about hidden records (rule 3).
  - After a reconnect with `since`, or when changes came between the view's snapshot and the subscription, one notice is sent at once.
  - The notice carries no data. The client re-runs its `group-counts` / `aggregate` request, which applies permissions as usual.

### CLI (ADR-0012)

- `coreline group TYPE FIELD [--bucket B] [--filter F] [--tz TZ]` (also `group-counts`);
- `coreline group TYPE --section JSON ...`;
- `coreline aggregate TYPE --agg FIELD:OP[:VALUES] ... [--group PATH[:BUCKET]] ... [--filter F]`;
- `coreline query --sort PATH,-PATH`, which accepts paths;
- `coreline watch TYPE --aggregates '{"paths":[...]}'`, which prints `aggregates_stale` too.

## Consequences

- One code path counts for the panel, group headers, the summary row and later charts and overview widgets, so null handling, multi-value elements and hidden hops behave the same everywhere.
- **Budgets** (ARCHITECTURE.md, the plan): 10 sections on a 100k-row project under 150 ms on fast-filter fields, and an aggregate grouped by one field on 100k tasks under 300 ms. They are measured by `tools/bench` (`npm run facets` there) and recorded in `docs/benchmarks/2026-12-02-facets.md`. Summaries pass, and so do panel counts with anything ticked. Panel counts with nothing ticked on 100k tasks do not: 191 ms p95 for 6 default sections on the 4-vCPU sandbox. The cost is PostgreSQL hashing 100k rows once per section, about as much as the engine's SQL takes, so the gap is in the work itself. With the counts cache (see above), a panel opened again takes 0.1 ms, a refresh after a change to another type 1 ms, and a tick 80 ms p95, and a miss costs no measurable extra; only a cold panel with nothing ticked (the first open, or the first refresh after a task edit) stays at 150–176 ms p95 on 100k tasks. Next steps if that matters: fewer default sections on very large types, pre-aggregated counts. Non-indexed (JSONB) fields and paths are slower on big projects, and the picker should say so.
- **Path sorts** cost a correlated subquery per row and hop, repeated in the cursor condition. They are fine at project scale (a page reads its rows through the sort, a realtime view up to 100,000 ids), but not indexed; a stored computed field is the way out if one is ever needed at 10M rows. This is the written reason under rule 6: no existing budget measures path sorts, and own-field sorts are unchanged.
- **The `aggregates_stale` notice is coarse:** any change of the type wakes every panel on it, at most once a second. Each wake costs one statement per client, which is acceptable for a studio's number of open panels. Revisit with per-field dependencies if it shows up in measurements.

## Amendment (2026-12-16): counting per raw value; no pre-aggregated counts

The 10-section panel on 100k tasks was the remaining case over budget (`docs/benchmarks/2026-12-15-counts.md`). Most of its cost was work repeated per record: a bucket or a link hop computed 100,000 times over a few hundred distinct values. Count-only queries (the panel's kind) now count records per raw value before working on the values:

- **Date buckets** always: records are counted per date, and each date is bucketed once.
- **Number buckets** when PostgreSQL's planner statistics (`pg_stats.n_distinct`) say the stored column has at most a thousand values, or one per ten rows. Nearly distinct numbers, and numbers without statistics (JSONB fields), keep the per-row bucket: there the extra pass would cost about twice as much. The verdict per column is kept for 5 minutes.
- **Date-time buckets** keep the per-row bucket: their values are nearly all distinct.
- **Link hops** after the count, when they start from stored columns and no list in the same part is read through them: records are counted per link value, and each linked record is looked up once, under the same row condition as before.
- **Lists** (already counted per distinct list since 2026-12-15) are grouped as text: hashing jsonb costs more than printing it.

Queries with other aggregates keep the per-row path. A test checks that every pre-counted shape (date, number and nested buckets, one and two hops, a hidden hop, a cut by count) gives the same groups as the per-row path, for fields in columns and in JSONB.

Result on the 4-vCPU sandbox (`docs/benchmarks/2026-12-16-heavy-sections.md`): 10 sections with nothing ticked, 144 → 105 ms p95 on the same data, and the default panel 100 → 69 ms.

**Pre-aggregated counts were considered and rejected.** Stored counts would have to change with every write in its transaction, and they would hold only for one project's unfiltered panel. Under a filter, or for a reader with a row condition (ADR-0009), the panel would still count live, and stored counts must never include records hidden from the reader. The counts cache already answers a panel opened again in 0.1 ms. Fewer default sections on very large types stays available as data (`ui.filterSections`) but is not needed for the budget.
