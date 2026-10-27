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

Out of scope for now, added as needed: relative dates ("in the last 7 days", "today"), `me` (current user), paths through multi-entity links, filters on fields of linked records' links in realtime (the evaluator needs those records in its cache).

## Consequences

- The UI filter builder, permission rules, and saved views all store the same JSON.
- Realtime and the agent can evaluate a view locally, provided they cache the linked records a path touches.
- Case-insensitive matching can differ for non-ASCII letters between PostgreSQL collations and JavaScript; shared tests cover ASCII and Cyrillic, other scripts are a known gap.
