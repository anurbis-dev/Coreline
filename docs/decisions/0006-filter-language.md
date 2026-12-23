# ADR-0006: Filter language

- Status: accepted
- Date: 2026-10-27

## Context

One filter language serves the API, saved views, permission rules, and realtime subscriptions (AGENTS.md rule 4). The server compiles it to SQL; the web client and the agent evaluate it in JavaScript to decide whether a changed record belongs in an open view. If the two disagree, a view shows a record that the server would not return, or a permission rule leaks data. Fields can live in a real column or in JSONB (ADR-0001), so the language must not know about storage.

## Options considered

1. **ShotGrid-style arrays** (`["sg_status_list", "is", "ip"]`). Compact but positional, hard to validate and extend.
2. **JSON tree with named keys.** Verbose but self-describing, easy to validate, version, and build in a UI.
3. **A text query language** (`status = ip AND ...`). Pleasant to type, but needs a parser in two places and is a poor fit for UI builders.

## Decision

Option 2. A filter is plain JSON:

```json
{ "and": [
  { "field": "status", "op": "in", "value": ["ip", "rev"] },
  { "field": "entity:shot.sequence", "op": "is", "value": "sq010" },
  { "not": { "field": "assignees", "op": "contains", "value": { "type": "person", "id": 7 } } }
] }
```

- Nodes: `{ "and": [...] }`, `{ "or": [...] }`, `{ "not": node }`, and conditions `{ field, op, value }`. An empty `and` matches everything; an empty `or` matches nothing.
- `field` is a path of field keys separated by dots. Every segment except the last must be a single-entity link. A link that can point to several entity types names the type in the segment: `entity:shot`.
- Operators depend on the field type:
  - every type: `is_null`, `is_not_null`
  - text, long text, URL: `is`, `is_not`, `in`, `not_in`, `contains`, `not_contains`, `starts_with`, `ends_with`
  - number, percent, duration, date, date-time: `is`, `is_not`, `in`, `not_in`, `gt`, `gte`, `lt`, `lte`, `between` (inclusive)
  - checkbox: `is`, `is_not`
  - enum, status: `is`, `is_not`, `in`, `not_in`
  - entity: `is`, `is_not`, `in`, `not_in` with `{ type, id }` values
  - multi-entity, tags: `contains`, `not_contains`, `contains_any`
- **Null semantics, the same on both sides:** an empty value (missing, `null`, empty list) never satisfies a positive comparison (`is`, `in`, `gt`, `contains`, ...). `is_not`, `not_in`, `not_contains` are exact complements of their positive forms, so they do match empty values ("status is not Final" includes tasks with no status). `not` is the exact complement of its child. A path through an empty link resolves to an empty value.
- Text comparisons: `is`, `in`, `starts_with`, `ends_with` are case-sensitive; `contains` and `not_contains` are case-insensitive. Dates are `YYYY-MM-DD` strings, date-times are ISO 8601 UTC strings; both compare chronologically.
- Validation against the schema happens before evaluation or compilation: unknown field, wrong operator for the type, or wrong value shape is an error with a path to the offending node.
- `packages/shared` holds the types, the validator, the JavaScript evaluator, and the shared test cases (a dataset plus filters plus expected ids). The SQL compiler lives in `apps/server` and must pass the same cases against PostgreSQL in CI.
- The SQL compiler pushes `not` down to the leaves (De Morgan), so indexes stay usable for positive conditions and negated leaves are written null-safe. Values are always bound as parameters, never concatenated.

Out of scope for now, added as needed: paths through multi-entity links, filters on fields of linked records' links in realtime (the evaluator needs those records in its cache).

## Consequences

- The UI filter builder, permission rules, and saved views all store the same JSON.
- Realtime and the agent can evaluate a view locally, provided they cache the linked records a path touches.
- Case-insensitive matching can differ for non-ASCII letters between PostgreSQL collations and JavaScript; shared tests cover ASCII and Cyrillic, other scripts are a known gap.

## Amendment (2026-10-28): relative dates, link types, search

Added at the owner's request: the filter must be as flexible as ShotGrid's. Groups already nest `and`, `or`, and `not` to any depth, with any conditions inside and between groups.

- **Relative dates** on date and date-time fields:
  - `in_last` / `in_next` take `{ n, unit }` with unit `day`, `week`, `month`, or `year`;
  - `in_calendar` takes `{ unit, offset }`: `offset` 0 is this week or month, -1 the previous one, 1 the next one;
  - each has a `not_` form, which includes empty values like other negatives.
  
  Bounds:
  - The validator turns them into fixed `between` ranges, so SQL and JavaScript compare the same bounds.
  - Ranges are counted from a given moment in the reader's time zone (`timeZone` on queries and view subscriptions; default UTC).
  - Weeks start on Monday.
  - Months clamp to the last day (31 March minus a month is 28 February).
  
  Where they apply:
  - A realtime view keeps the range it started with; clients re-subscribe to move it, for example daily.
  - Role rules may not use relative dates, because they are compiled once and cached.
- **Link type:** `type_is` / `type_is_not` with a type key or a list:
  - on an entity link, the link's type;
  - on a multi link, whether it holds a link of that type.
- **Search node** `{ "search": "sh01 anim", "fields"?: [...] }`: every whitespace-separated part must appear, case-insensitively, in at least one of the fields. The default fields are the type's own text, URL, and email fields; paths through links are allowed (`"entity:shot.code"`). It is shorthand, expanded at validation into `and` / `or` of `contains`, so it nests inside groups and needs no separate SQL or JavaScript implementation. There are at most 10 parts.
- **Choice values in filters** must be among the field's choices; an unknown value is a validation error.


## Amendment (2026-12-02): calendar periods as comparison bounds (ADR-0048)

For the Filters panel's date presets and ranges:

- `gt`, `gte`, `lt`, `lte` and `between` on date and date-time fields take a calendar period `{ unit, offset? }` (as `in_calendar`) in place of a fixed value:
  - `lt` means before the period starts ("overdue": `{ "field": "due", "op": "lt", "value": { "unit": "day" } }`);
  - `gte` means from its start;
  - `gt` means after its end;
  - `lte` means up to its end;
  - `between [a, b]` means from the start of `a` to the end of `b`, and fixed and relative ends may be mixed.
- They are resolved by the validator like the other relative dates: in the reader's time zone, never in role rules.
- On date-times a period ends where the next one starts, exclusive (`gt` end is `gte` next start, `lte` end is `lt` next start; `in_calendar` is `gte` start and `lt` next start). Stored date-times keep microseconds and JavaScript compares milliseconds, so an inclusive last-millisecond end could make SQL and JavaScript disagree.

## Amendment (2026-12-23): related records (ADR-0087)

A node over the records of another type that link to the record, for automation conditions:

```json
{ "related": "task.entity", "match": "any" | "all" | "none", "where"?: <filter on task> }
{ "related": "task.entity", "count": { "op": "is|is_not|gt|gte|lt|lte", "value": 3 }, "where"?: <filter on task> }
```

- `related` is `<type>.<link>`: a single or multi link of that type that can point at the record's type. Live records only.
- `all` needs at least one related record (a shot with no tasks is not "all tasks Final"); `none` and `count` 0 hold for a record with none.
- `where` is validated against the related type; related nodes nest at most 3 deep.
- **Accepted only where the caller allows it** (`ValidationContext.related`); everywhere else (views, realtime, role rules, templates, query fields) the validator refuses it, since those places evaluate filters where related records are not at hand.
- JavaScript: `evaluateFilter(filter, record, lookup, related)` takes a `RelatedLookup` (`(type, via, parent) => records`); without one a related node throws. SQL: `EXISTS` / `NOT EXISTS` / a counted subquery on the link (the query fields' shape, ADR-0070), with the reader's row condition on the related type when one is given. Shared cases: `RELATED_CASES` in `cases.ts`, run by both.
