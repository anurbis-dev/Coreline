// Shared filter test cases (ADR-0006). The JavaScript evaluator and the server's SQL compiler
// must return exactly `expect` (task ids) for every case. Add a case here when a bug is found.

import type { EntityRecord, Schema } from "../schema.ts";
import type { Filter } from "./types.ts";

export const CASE_SCHEMA: Schema = {
  project: { key: "project", fields: [{ key: "name", type: "text" }] },
  person: { key: "person", fields: [{ key: "name", type: "text" }] },
  shot: {
    key: "shot",
    fields: [
      { key: "project", type: "entity", targets: ["project"] },
      { key: "code", type: "text" },
      { key: "sequence", type: "text" },
      { key: "cut_in", type: "number" },
      { key: "status", type: "status" },
    ],
  },
  asset: {
    key: "asset",
    fields: [
      { key: "project", type: "entity", targets: ["project"] },
      { key: "code", type: "text" },
      { key: "asset_type", type: "enum" },
    ],
  },
  task: {
    key: "task",
    fields: [
      { key: "project", type: "entity", targets: ["project"] },
      { key: "name", type: "text" },
      { key: "notes", type: "longtext" },
      { key: "status", type: "status" },
      { key: "entity", type: "entity", targets: ["shot", "asset"] },
      { key: "assignees", type: "multi_entity", targets: ["person"] },
      { key: "due", type: "date" },
      { key: "started_at", type: "datetime" },
      { key: "bid", type: "number" },
      { key: "approved", type: "checkbox" },
      { key: "tags", type: "tags" },
    ],
  },
};

const ref = (type: string, id: number) => ({ type, id });
const rec = (type: string, id: number, fields: Record<string, unknown>): EntityRecord => ({ type, id, fields });

export const CASE_RECORDS: readonly EntityRecord[] = [
  rec("project", 1, { name: "Moon" }),
  rec("project", 2, { name: "Sun" }),
  rec("person", 1, { name: "Ann" }),
  rec("person", 2, { name: "Boris" }),
  rec("person", 3, { name: "Chen" }),
  rec("shot", 1, { project: ref("project", 1), code: "sh010", sequence: "sq01", cut_in: 1001, status: "ip" }),
  rec("shot", 2, { project: ref("project", 1), code: "sh020", sequence: "sq01", cut_in: 1009, status: "fin" }),
  rec("shot", 3, { project: ref("project", 1), code: "sh030", sequence: "sq02", status: null }),
  // A shot with no tasks (related-record cases, ADR-0087).
  rec("shot", 4, { project: ref("project", 1), code: "sh040", sequence: "sq02", status: "wtg" }),
  rec("asset", 1, { project: ref("project", 1), code: "hero", asset_type: "char" }),
  rec("asset", 2, { project: ref("project", 2), code: "Ship", asset_type: "prop" }),
  rec("task", 1, {
    project: ref("project", 1), name: "Anim sh010", notes: "Fix the arm pop", status: "ip", entity: ref("shot", 1),
    assignees: [ref("person", 1)], due: "2026-11-01", started_at: "2026-10-20T09:00:00Z", bid: 3, approved: false, tags: ["anim", "urgent"],
  }),
  rec("task", 2, {
    project: ref("project", 1), name: "Comp sh010", notes: "ПРАВКИ по свету", status: "rev", entity: ref("shot", 1),
    assignees: [ref("person", 2), ref("person", 3)], due: "2026-11-15", started_at: "2026-10-25T23:59:59.999500Z", bid: 1.5, approved: true, tags: ["comp"],
  }),
  rec("task", 3, {
    project: ref("project", 1), name: "Anim sh020", status: "fin", entity: ref("shot", 2),
    assignees: [ref("person", 1)], due: "2026-10-01", bid: 5, approved: true, tags: [],
  }),
  rec("task", 4, {
    project: ref("project", 1), name: "Model hero", notes: "100% done_ish", status: "ip", entity: ref("asset", 1),
    assignees: [], due: null, bid: 0, approved: false,
  }),
  rec("task", 5, { project: ref("project", 2), name: "model Ship", status: null, entity: ref("asset", 2), bid: null, approved: false, tags: ["urgent"] }),
  rec("task", 6, { project: ref("project", 1), name: "Layout sh030", status: "wtg", entity: ref("shot", 3), assignees: [ref("person", 3)], approved: false }),
  rec("task", 7, { project: ref("project", 1), name: "Orphan task", status: "wtg", entity: null, approved: false }),
];

/** Relative dates in the cases are counted from Wednesday 2026-10-28 12:00 UTC. */
export const CASE_CONTEXT = { now: Date.parse("2026-10-28T12:00:00Z"), timeZone: "UTC" } as const;

export interface FilterCase {
  name: string;
  filter: Filter;
  expect: readonly number[];
}

export const FILTER_CASES: readonly FilterCase[] = [
  // Combinators
  { name: "empty and matches all", filter: { and: [] }, expect: [1, 2, 3, 4, 5, 6, 7] },
  { name: "empty or matches none", filter: { or: [] }, expect: [] },
  { name: "and", filter: { and: [{ field: "status", op: "is", value: "ip" }, { field: "bid", op: "gt", value: 1 }] }, expect: [1] },
  { name: "or", filter: { or: [{ field: "status", op: "is", value: "fin" }, { field: "bid", op: "is", value: 0 }] }, expect: [3, 4] },
  { name: "not is complement including empty", filter: { not: { field: "status", op: "is", value: "ip" } }, expect: [2, 3, 5, 6, 7] },
  { name: "double not", filter: { not: { not: { field: "status", op: "is", value: "ip" } } }, expect: [1, 4] },
  {
    name: "not over and (De Morgan)",
    filter: { not: { and: [{ field: "status", op: "is", value: "ip" }, { field: "approved", op: "is", value: false }] } },
    expect: [2, 3, 5, 6, 7],
  },
  {
    name: "not over or with gt keeps empty bids",
    filter: { not: { or: [{ field: "bid", op: "gt", value: 2 }, { field: "status", op: "is", value: "rev" }] } },
    expect: [4, 5, 6, 7],
  },
  // Status and enum
  { name: "status is", filter: { field: "status", op: "is", value: "ip" }, expect: [1, 4] },
  { name: "status is_not includes empty", filter: { field: "status", op: "is_not", value: "fin" }, expect: [1, 2, 4, 5, 6, 7] },
  { name: "status in", filter: { field: "status", op: "in", value: ["ip", "rev"] }, expect: [1, 2, 4] },
  { name: "status not_in includes empty", filter: { field: "status", op: "not_in", value: ["ip", "rev", "fin"] }, expect: [5, 6, 7] },
  { name: "status is_null", filter: { field: "status", op: "is_null" }, expect: [5] },
  { name: "status is_not_null", filter: { field: "status", op: "is_not_null" }, expect: [1, 2, 3, 4, 6, 7] },
  // Text
  { name: "text is is case-sensitive", filter: { field: "name", op: "is", value: "anim sh010" }, expect: [] },
  { name: "text is exact", filter: { field: "name", op: "is", value: "Anim sh010" }, expect: [1] },
  { name: "text contains is case-insensitive", filter: { field: "name", op: "contains", value: "MODEL" }, expect: [4, 5] },
  { name: "text contains treats % and _ literally", filter: { field: "notes", op: "contains", value: "% done_" }, expect: [4] },
  { name: "text contains does not match wildcard", filter: { field: "notes", op: "contains", value: "a_m" }, expect: [] },
  { name: "text contains cyrillic case-insensitive", filter: { field: "notes", op: "contains", value: "правки" }, expect: [2] },
  { name: "text not_contains includes empty", filter: { field: "notes", op: "not_contains", value: "fix" }, expect: [2, 3, 4, 5, 6, 7] },
  { name: "text starts_with", filter: { field: "name", op: "starts_with", value: "Anim" }, expect: [1, 3] },
  { name: "text ends_with", filter: { field: "name", op: "ends_with", value: "sh010" }, expect: [1, 2] },
  { name: "text in", filter: { field: "name", op: "in", value: ["Model hero", "Orphan task"] }, expect: [4, 7] },
  { name: "longtext is_null", filter: { field: "notes", op: "is_null" }, expect: [3, 5, 6, 7] },
  // Numbers
  { name: "number gt", filter: { field: "bid", op: "gt", value: 1.5 }, expect: [1, 3] },
  { name: "number gte", filter: { field: "bid", op: "gte", value: 1.5 }, expect: [1, 2, 3] },
  { name: "number lt excludes empty", filter: { field: "bid", op: "lt", value: 2 }, expect: [2, 4] },
  { name: "number lte zero", filter: { field: "bid", op: "lte", value: 0 }, expect: [4] },
  { name: "number between inclusive", filter: { field: "bid", op: "between", value: [1.5, 3] }, expect: [1, 2] },
  { name: "number is zero is not empty", filter: { field: "bid", op: "is", value: 0 }, expect: [4] },
  { name: "number is_not includes empty", filter: { field: "bid", op: "is_not", value: 3 }, expect: [2, 3, 4, 5, 6, 7] },
  { name: "number in", filter: { field: "bid", op: "in", value: [0, 5] }, expect: [3, 4] },
  // Dates
  { name: "date lt", filter: { field: "due", op: "lt", value: "2026-11-01" }, expect: [3] },
  { name: "date between", filter: { field: "due", op: "between", value: ["2026-11-01", "2026-11-30"] }, expect: [1, 2] },
  { name: "date is_null", filter: { field: "due", op: "is_null" }, expect: [4, 5, 6, 7] },
  { name: "datetime gt", filter: { field: "started_at", op: "gt", value: "2026-10-20T09:00:00Z" }, expect: [2] },
  { name: "datetime is with milliseconds", filter: { field: "started_at", op: "is", value: "2026-10-20T09:00:00.000Z" }, expect: [1] },
  { name: "datetime between", filter: { field: "started_at", op: "between", value: ["2026-10-01T00:00:00Z", "2026-10-25T00:00:00Z"] }, expect: [1] },
  // Checkbox
  { name: "checkbox is true", filter: { field: "approved", op: "is", value: true }, expect: [2, 3] },
  { name: "checkbox is false", filter: { field: "approved", op: "is", value: false }, expect: [1, 4, 5, 6, 7] },
  // Entity links
  { name: "entity is", filter: { field: "entity", op: "is", value: { type: "shot", id: 1 } }, expect: [1, 2] },
  { name: "entity is respects type", filter: { field: "entity", op: "is", value: { type: "asset", id: 1 } }, expect: [4] },
  { name: "entity in", filter: { field: "entity", op: "in", value: [{ type: "shot", id: 2 }, { type: "asset", id: 2 }] }, expect: [3, 5] },
  { name: "entity is_not includes empty", filter: { field: "entity", op: "is_not", value: { type: "shot", id: 1 } }, expect: [3, 4, 5, 6, 7] },
  { name: "entity is_null", filter: { field: "entity", op: "is_null" }, expect: [7] },
  { name: "project is", filter: { field: "project", op: "is", value: { type: "project", id: 2 } }, expect: [5] },
  // Paths through links
  { name: "path to shot field", filter: { field: "entity:shot.sequence", op: "is", value: "sq01" }, expect: [1, 2, 3] },
  { name: "path ignores other link types", filter: { field: "entity:asset.code", op: "is", value: "hero" }, expect: [4] },
  { name: "path negative includes unlinked", filter: { field: "entity:shot.sequence", op: "is_not", value: "sq01" }, expect: [4, 5, 6, 7] },
  { name: "path is_null includes unlinked and empty", filter: { field: "entity:shot.status", op: "is_null" }, expect: [4, 5, 6, 7] },
  // Tree sections (ADR-0094) compile to these: "none" at a level carries the leaf's type, and two levels' nodes are OR-ed.
  { name: "tree none under a typed leaf", filter: { and: [{ field: "entity", op: "type_is", value: "shot" }, { field: "entity:shot.status", op: "is_null" }] }, expect: [6] },
  { name: "tree nodes of two levels", filter: { or: [{ field: "entity:shot.sequence", op: "is", value: "sq02" }, { field: "entity", op: "in", value: [{ type: "shot", id: 1 }, { type: "shot", id: 2 }] }] }, expect: [1, 2, 3, 6] },
  { name: "path number gt", filter: { field: "entity:shot.cut_in", op: "gt", value: 1001 }, expect: [3] },
  { name: "two-hop path", filter: { field: "entity:asset.project.name", op: "is", value: "Sun" }, expect: [5] },
  { name: "path contains", filter: { field: "entity:asset.code", op: "contains", value: "SHIP" }, expect: [5] },
  // Multi-entity and tags
  { name: "multi_entity contains", filter: { field: "assignees", op: "contains", value: { type: "person", id: 1 } }, expect: [1, 3] },
  {
    name: "multi_entity contains_any",
    filter: { field: "assignees", op: "contains_any", value: [{ type: "person", id: 2 }, { type: "person", id: 3 }] },
    expect: [2, 6],
  },
  { name: "multi_entity not_contains includes empty", filter: { field: "assignees", op: "not_contains", value: { type: "person", id: 1 } }, expect: [2, 4, 5, 6, 7] },
  { name: "multi_entity is_null covers empty list", filter: { field: "assignees", op: "is_null" }, expect: [4, 5, 7] },
  { name: "multi_entity is_not_null", filter: { field: "assignees", op: "is_not_null" }, expect: [1, 2, 3, 6] },
  { name: "tags contains", filter: { field: "tags", op: "contains", value: "urgent" }, expect: [1, 5] },
  { name: "tags contains is exact per tag", filter: { field: "tags", op: "contains", value: "urg" }, expect: [] },
  { name: "tags contains_any", filter: { field: "tags", op: "contains_any", value: ["comp", "anim"] }, expect: [1, 2] },
  { name: "tags is_null covers empty list", filter: { field: "tags", op: "is_null" }, expect: [3, 4, 6, 7] },

  // Relative dates (ADR-0006 amendment), counted from CASE_CONTEXT
  { name: "date in the last 30 days", filter: { field: "due", op: "in_last", value: { n: 30, unit: "day" } }, expect: [3] },
  { name: "date in the next week", filter: { field: "due", op: "in_next", value: { n: 1, unit: "week" } }, expect: [1] },
  { name: "date in next calendar month", filter: { field: "due", op: "in_calendar", value: { unit: "month", offset: 1 } }, expect: [1, 2] },
  { name: "date not in next calendar month includes empty", filter: { field: "due", op: "not_in_calendar", value: { unit: "month", offset: 1 } }, expect: [3, 4, 5, 6, 7] },
  { name: "date-time in the last 7 days", filter: { field: "started_at", op: "in_last", value: { n: 7, unit: "day" } }, expect: [2] },
  { name: "date-time in this calendar week (Monday start)", filter: { field: "started_at", op: "in_calendar", value: { unit: "week" } }, expect: [] },
  { name: "date-time in last calendar week", filter: { field: "started_at", op: "in_calendar", value: { unit: "week", offset: -1 } }, expect: [1, 2] },
  { name: "date-time in this year", filter: { field: "started_at", op: "in_calendar", value: { unit: "year" } }, expect: [1, 2] },
  // Calendar periods as comparison bounds (ADR-0048), counted from CASE_CONTEXT
  { name: "date before today (overdue)", filter: { field: "due", op: "lt", value: { unit: "day" } }, expect: [3] },
  { name: "date from the start of this week", filter: { field: "due", op: "gte", value: { unit: "week" } }, expect: [1, 2] },
  { name: "date after this month", filter: { field: "due", op: "gt", value: { unit: "month" } }, expect: [1, 2] },
  { name: "date up to the end of next week", filter: { field: "due", op: "lte", value: { unit: "week", offset: 1 } }, expect: [1, 3] },
  { name: "date between a period and a fixed date", filter: { field: "due", op: "between", value: [{ unit: "month", offset: -1 }, "2026-11-01"] }, expect: [1, 3] },
  { name: "date not before today includes empty", filter: { not: { field: "due", op: "lt", value: { unit: "day" } } }, expect: [1, 2, 4, 5, 6, 7] },
  { name: "date-time before this week", filter: { field: "started_at", op: "lt", value: { unit: "week" } }, expect: [1, 2] },
  { name: "date-time before the start of three days ago", filter: { field: "started_at", op: "lt", value: { unit: "day", offset: -3 } }, expect: [1] },
  // Task 2 started in the last microseconds of last week, past its last millisecond.
  { name: "date-time after last week", filter: { field: "started_at", op: "gt", value: { unit: "week", offset: -1 } }, expect: [] },
  { name: "date-time up to the end of last week", filter: { field: "started_at", op: "lte", value: { unit: "week", offset: -1 } }, expect: [1, 2] },
  // Link types
  { name: "link type is", filter: { field: "entity", op: "type_is", value: "shot" }, expect: [1, 2, 3, 6] },
  { name: "link type is one of", filter: { field: "entity", op: "type_is", value: ["asset"] }, expect: [4, 5] },
  { name: "link type is not includes empty", filter: { field: "entity", op: "type_is_not", value: "shot" }, expect: [4, 5, 7] },
  { name: "multi link has a link of type", filter: { field: "assignees", op: "type_is", value: "person" }, expect: [1, 2, 3, 6] },
  { name: "link type through a path", filter: { field: "entity:shot.project", op: "type_is", value: "project" }, expect: [1, 2, 3, 6] },
  // Search: every part, case-insensitive, in any of the fields
  { name: "search all parts", filter: { search: "anim sh0" }, expect: [1, 3] },
  { name: "search is case-insensitive, any order", filter: { search: "SHIP model" }, expect: [5] },
  { name: "search through a link", filter: { search: "sh020 anim", fields: ["name", "entity:shot.code"] }, expect: [3] },
  { name: "search a link only", filter: { search: "sq02", fields: ["entity:shot.sequence"] }, expect: [6] },
  { name: "empty search matches all", filter: { search: "  " }, expect: [1, 2, 3, 4, 5, 6, 7] },
  { name: "search inside groups", filter: { and: [{ search: "sh010" }, { or: [{ field: "status", op: "is", value: "rev" }, { field: "bid", op: "gt", value: 2 }] }] }, expect: [1, 2] },
];

/** A related-record case (ADR-0087): the filter is on `type`, and `expect` lists ids of that type. */
export interface RelatedCase {
  name: string;
  type: string;
  filter: Filter;
  expect: readonly number[];
}

/** Shared cases for related nodes; validated with `related: true`. Tasks per shot: 1 → 1 (ip), 2 (rev); 2 → 3 (fin); 3 → 6 (wtg); 4 → none. */
export const RELATED_CASES: readonly RelatedCase[] = [
  { name: "any related matches", type: "shot", filter: { related: "task.entity", match: "any", where: { field: "status", op: "is", value: "ip" } }, expect: [1] },
  { name: "all related match", type: "shot", filter: { related: "task.entity", match: "all", where: { field: "status", op: "in", value: ["ip", "rev"] } }, expect: [1] },
  { name: "all needs at least one related record", type: "shot", filter: { related: "task.entity", match: "all", where: { field: "status", op: "is", value: "fin" } }, expect: [2] },
  { name: "none related matches includes records with none", type: "shot", filter: { related: "task.entity", match: "none", where: { field: "status", op: "is", value: "ip" } }, expect: [2, 3, 4] },
  { name: "none without a filter means no related records", type: "shot", filter: { related: "task.entity", match: "none" }, expect: [4] },
  { name: "any without a filter means some related record", type: "shot", filter: { related: "task.entity", match: "any" }, expect: [1, 2, 3] },
  { name: "all with a negated filter", type: "shot", filter: { related: "task.entity", match: "all", where: { not: { field: "status", op: "is", value: "fin" } } }, expect: [1, 3] },
  { name: "not over a related node", type: "shot", filter: { not: { related: "task.entity", match: "any", where: { field: "status", op: "is", value: "ip" } } }, expect: [2, 3, 4] },
  { name: "not over all", type: "shot", filter: { not: { related: "task.entity", match: "all", where: { field: "status", op: "is", value: "fin" } } }, expect: [1, 3, 4] },
  { name: "count is zero", type: "shot", filter: { related: "task.entity", count: { op: "is", value: 0 } }, expect: [4] },
  { name: "count gte", type: "shot", filter: { related: "task.entity", count: { op: "gte", value: 2 } }, expect: [1] },
  { name: "count of matching lt", type: "shot", filter: { related: "task.entity", count: { op: "lt", value: 1 }, where: { field: "status", op: "is_not", value: "fin" } }, expect: [2, 4] },
  { name: "count is_not", type: "shot", filter: { related: "task.entity", count: { op: "is_not", value: 1 } }, expect: [1, 4] },
  { name: "related with the record's own fields", type: "shot", filter: { and: [{ field: "status", op: "is", value: "ip" }, { related: "task.entity", match: "all", where: { field: "status", op: "in", value: ["ip", "rev"] } }] }, expect: [1] },
  { name: "related inside or", type: "shot", filter: { or: [{ field: "status", op: "is", value: "wtg" }, { related: "task.entity", match: "any", where: { field: "status", op: "is", value: "fin" } }] }, expect: [2, 4] },
  { name: "related filter with a path", type: "shot", filter: { related: "task.entity", match: "any", where: { field: "entity:shot.code", op: "is", value: "sh020" } }, expect: [2] },
  { name: "a multi-target link counts only its own type", type: "asset", filter: { related: "task.entity", count: { op: "gte", value: 2 } }, expect: [] },
  { name: "a multi-target link reaches its records", type: "asset", filter: { related: "task.entity", match: "any" }, expect: [1, 2] },
  { name: "through a multi link", type: "person", filter: { related: "task.assignees", match: "any", where: { field: "status", op: "is", value: "ip" } }, expect: [1] },
  { name: "count through a multi link", type: "person", filter: { related: "task.assignees", count: { op: "gte", value: 2 } }, expect: [1, 3] },
  {
    name: "nested related",
    type: "project",
    filter: { related: "shot.project", match: "any", where: { related: "task.entity", match: "any", where: { field: "status", op: "is", value: "fin" } } },
    expect: [1],
  },
];
