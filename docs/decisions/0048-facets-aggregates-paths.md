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
- **Multi-value fields** group by element (`DISTINCT` elements of the list). A record counts once in each of its values, and a record with an empty list counts once under `null`. Group sets that contain such a level are computed in their own `UNION ALL` part, so the totals and the levels above it still count each record once. Without multi-value levels, all levels are one `GROUPING SETS` pass.
- **Buckets.**
  - `date` and `datetime` take `day`, `week` (Monday), `month` or `year`. A group's value is the first day of its period, `"YYYY-MM-DD"`. Date-times are counted in the request's `timeZone`, which defaults to UTC.
  - Number types take `{ "width": w }`. A group's value is the lower bound, `floor(v / w) * w`.
  - A `datetime` can only be grouped with a bucket; `longtext`, files and images cannot be grouped.
- **Order and limits.** Groups come ordered by value, ascending, with empty last (or by count with `order: "count"` in the facet form). Each level is cut at `limit` groups, and `truncated` says so.
- **Values come back in the form records carry them:**
  - links as `{ type, id }`;
  - dates as `"YYYY-MM-DD"`;
  - date-times as ISO instants;
  - numbers as numbers.
- **One statement per request.** Every section and group set is a part of one SQL statement, so a panel with 10 sections costs one round trip and one connection.

### `POST /api/group-counts` (F1)

- **The old form** `{ type, field, filter? }` → `{ groups }` keeps working. It now also takes `bucket` and `timeZone`, and accepts every groupable field and path.
- **The batch form** is `{ type, filter?, timeZone?, sections: [{ key?, field, bucket?, selection?, order?, limit? }] }` → `{ sections: { key: { groups: [{ value, count }], total, truncated } } }`.
  - `selection` is the section's own clause, the values ticked in it, as a filter.
  - Section *i* counts the records matching `filter` and the `selection` of every **other** section. That is the ShotGrid rule: a section's counts ignore its own ticks.
  - `total` is the number of records the section counted, each once. It is not the sum of the groups, which differs for multi-value fields.
  - At most 20 sections. `limit` defaults to 200 and is at most 1,000.

### Default sections as data (F1)

The panel (docked on the right, owner's correction) shows a default set of basic fields per type, and people add and remove sections; their list is page and view config. The default set is the studio setting `ui.filterSections`: `{ "<type key>": [{ "field": "<path>", "bucket"? }] }`, at most 20 per type. Administrators edit it like other settings (ADR-0015). Every signed-in user reads it through `GET /api/ui-settings`, limited to the types and fields they may see. A type without an entry gets the client's ranking (status, links, choices, people, tags).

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
| `breakdown` | status, enum, checkbox, text, entity, multi-value | `[{ value, count }]`, by value, at most 100 values per group |
| `percent` | status, enum, checkbox; `values` required | share of the group's records whose value is one of `values`, 0 to 100 |

Hidden records are never counted, and hidden fields cannot be aggregated or grouped (rule 3).

### Sorting by a link path (F2)

- `sort` in `/api/query`, realtime views and saved views accepts a path (`{ "field": "entity:shot.sequence.code" }`).
- Each hop is a correlated subquery under the reader's row condition. A hidden or missing hop sorts as empty, last when ascending.
- The final field must be sortable, as for own fields.
- The page cursor carries the path values, so keyset paging stays exact.

### Grouping by a link path (F2)

Server-side, `group-counts` and `aggregate` take paths, as described above. Client-side grouping of loaded rows reads path columns (ADR-0020) and needs no server change.

### Realtime (rule 5)

- **Path sorts.** A view sorted through a path depends on the hop types. A change there sends the existing `columns_stale { types }` notice, and the client re-sorts with fresh column values.
- **Throttled `columns_stale`.** It is sent at most once per second per subscription. The first notice goes out at once. Later ones within the second are merged (types and ids united) and sent when it ends. So a burst of task edits refreshes the page once.
- **`aggregates_stale` (new).**
  - A subscription can ask for it with `aggregates: { paths?: [...] }`. The server then sends `{ t: "aggregates_stale", sub }`, throttled the same way, when any record of the type, or of a type reached through the filter's or the given paths, changes.
  - This includes records outside the view, since panel counts cover more than the current selection.
  - The notice carries no data. The client re-runs its `group-counts` / `aggregate` request, which applies permissions as usual.

### CLI (ADR-0012)

- `coreline group-counts TYPE FIELD [--bucket B] [--filter F] [--time-zone TZ]`;
- `coreline group-counts TYPE --section JSON ...`;
- `coreline aggregate TYPE --agg FIELD:OP[:VALUES] ... [--group PATH[:BUCKET]] ... [--filter F]`;
- `coreline query --sort PATH[:desc]`, which accepts paths.

## Consequences

- One code path counts for the panel, group headers, the summary row and later charts and overview widgets, so null handling, multi-value elements and hidden hops behave the same everywhere.
- **Budgets** (ARCHITECTURE.md, the plan): 10 sections on a 100k-row project under 150 ms on fast-filter fields, and an aggregate grouped by one field on 100k tasks under 300 ms. They are measured by `tools/bench` (`npm run facets` there) and recorded in `docs/benchmarks/`. Non-indexed (JSONB) fields and paths are slower on big projects, and the picker should say so.
- **Path sorts** cost a subquery per row and hop. They are fine at project scale, but not indexed, and a stored computed field is the way out if one is ever needed at 10M rows.
- **The `aggregates_stale` notice is coarse:** any change of the type wakes every panel on it, at most once a second. Each wake costs one statement per client, which is acceptable for a studio's number of open panels. Revisit with per-field dependencies if it shows up in measurements.
