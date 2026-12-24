import { test } from "node:test";
import assert from "node:assert/strict";
import { OPERATORS_BY_TYPE } from "../../../../packages/shared/src/filter/types.ts";
import { FIELD_TYPES } from "../../../../packages/shared/src/schema.ts";
import { validateFilter } from "../../../../packages/shared/src/filter/validate.ts";
import { cleanFilter, defaultValue, formatInput, isComplete, isMyProjects, parseInput, takesMyProjects, valueKind } from "./filter-editor.js";

test("every operator of every field type has a value kind", () => {
  for (const type of FIELD_TYPES) {
    for (const op of OPERATORS_BY_TYPE[type]) assert.ok(valueKind(type, op).kind, `${type} ${op}`);
  }
});

test("default values of relative dates are valid filters in the shared language", () => {
  const schema = {
    task: {
      key: "task",
      fields: [{ key: "due", type: /** @type {const} */ ("date"), filterable: true, label: "Due", required: false }],
    },
  };
  for (const op of ["in_last", "in_next", "in_calendar", "not_in_calendar"]) {
    const value = defaultValue(valueKind("date", op));
    const result = validateFilter({ field: "due", op, value }, /** @type {any} */ (schema), "task");
    assert.equal(result.ok, true, op);
  }
});

test("input text becomes typed values and back", () => {
  assert.equal(parseInput("number", " 4.5 "), 4.5);
  assert.equal(parseInput("number", "x"), null);
  assert.equal(parseInput("bool", "false"), false);
  assert.deepEqual(parseInput("link", "shot:12"), { type: "shot", id: 12 });
  assert.deepEqual(parseInput("link", "me"), { me: true });
  assert.equal(parseInput("text", "  "), null);
  assert.equal(formatInput("link", { type: "shot", id: 12 }), "shot:12");
  assert.equal(formatInput("link", { me: true }), "me");
  const iso = /** @type {string} */ (parseInput("datetime", "2026-11-01T10:30"));
  assert.match(iso, /^2026-1[01]-\d\dT\d\d:30:00\.000Z$/);
  assert.equal(formatInput("datetime", iso), "2026-11-01T10:30");
});

test("a duration condition takes what people type and shows it back the same way", () => {
  assert.equal(valueKind("duration", "gt").kind === "scalar" && valueKind("duration", "gt").input, "duration");
  assert.equal(parseInput("duration", "1h 30m"), 5400);
  assert.equal(parseInput("duration", "90"), 5400, "a plain number is minutes");
  assert.equal(parseInput("duration", "1:30:00"), 5400);
  assert.equal(parseInput("duration", "later"), null);
  assert.equal(formatInput("duration", 5400), "1h 30m");
  assert.equal(parseInput("duration", formatInput("duration", 3723)), 3723);
});

test("cleaning drops incomplete conditions and empty groups", () => {
  /** @type {Record<string, string>} */
  const types = { status: "status", due: "date", bid: "number" };
  const filter = {
    and: [
      { field: "status", op: "in", value: [] },
      { field: "due", op: "is_null", value: undefined },
      { or: [{ field: "bid", op: "between", value: [1, null] }] },
      { search: "hero" },
      { field: "entity.code", op: "contains", value: "sq010" },
    ],
  };
  assert.deepEqual(cleanFilter(filter, (f) => types[f]), {
    and: [{ field: "due", op: "is_null" }, { search: "hero" }, { field: "entity.code", op: "contains", value: "sq010" }],
  });
  assert.equal(cleanFilter({ and: [] }, () => "text"), null);
  assert.equal(isComplete({ field: "bid", op: "between", value: [1, 2] }, "number"), true);
});

test("my projects stands in for a whole list value on project links and a project's id", () => {
  assert.deepEqual(parseInput("link", "myProjects"), { myProjects: true });
  assert.equal(formatInput("link", { myProjects: true }), "myProjects");
  assert.equal(isMyProjects({ myProjects: true }), true);
  assert.equal(isMyProjects({ myProjects: true, type: "project" }), false);
  assert.equal(isMyProjects([{ myProjects: true }]), false);
  assert.equal(isComplete({ field: "project", op: "in", value: { myProjects: true } }, "entity"), true);
  assert.equal(isComplete({ field: "id", op: "not_in", value: { myProjects: true } }, "number"), true);
  assert.equal(takesMyProjects("in") && takesMyProjects("not_in"), true);
  assert.equal(takesMyProjects("contains_any"), false);
  assert.equal(isComplete({ field: "shows", op: "contains_any", value: { myProjects: true } }, "multi_entity"), false, "the validator refuses it outside in / not in");
  assert.deepEqual(cleanFilter({ and: [{ field: "id", op: "in", value: { myProjects: true } }] }, () => "number"), { and: [{ field: "id", op: "in", value: { myProjects: true } }] });
  assert.equal(cleanFilter({ and: [{ field: "shows", op: "contains_any", value: { myProjects: true } }] }, () => "multi_entity"), null);
  const schema = { project: { key: "project", fields: [{ key: "id", type: /** @type {const} */ ("number"), filterable: true, label: "Id", required: false }] } };
  assert.equal(validateFilter({ field: "id", op: "in", value: { myProjects: true } }, /** @type {any} */ (schema), "project", { myProjects: [3] }).ok, true);
});
