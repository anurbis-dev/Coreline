import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateFilter, resolveRelative, validateFilter } from "./index.ts";
import { CASE_CONTEXT } from "./cases.ts";
import { CASE_RECORDS, CASE_SCHEMA, FILTER_CASES, RELATED_CASES } from "./cases.ts";
import type { EntityRecord } from "../schema.ts";

const byKey = new Map(CASE_RECORDS.map((r) => [`${r.type}:${r.id}`, r]));
const lookup = (type: string, id: number): EntityRecord | undefined => byKey.get(`${type}:${id}`);
const tasks = CASE_RECORDS.filter((r) => r.type === "task");

for (const c of FILTER_CASES) {
  test(`shared case: ${c.name}`, () => {
    const v = validateFilter(c.filter, CASE_SCHEMA, "task", CASE_CONTEXT);
    assert.ok(v.ok, JSON.stringify(!v.ok && v.errors));
    const got = tasks.filter((t) => evaluateFilter(v.filter, t, lookup)).map((t) => t.id);
    assert.deepEqual(got, c.expect);
  });
}

/** Live records of `type` whose `via` points at `parent` (a list holding it, for a multi link). */
const relatedOf = (type: string, via: string, parent: { type: string; id: number }): EntityRecord[] =>
  CASE_RECORDS.filter((r) => {
    if (r.type !== type) return false;
    const v = r.fields[via];
    const isParent = (x: unknown) => typeof x === "object" && x !== null && (x as { type?: unknown }).type === parent.type && (x as { id?: unknown }).id === parent.id;
    return Array.isArray(v) ? v.some(isParent) : isParent(v);
  });

for (const c of RELATED_CASES) {
  test(`shared related case: ${c.name}`, () => {
    const v = validateFilter(c.filter, CASE_SCHEMA, c.type, { ...CASE_CONTEXT, related: true });
    assert.ok(v.ok, JSON.stringify(!v.ok && v.errors));
    const got = CASE_RECORDS.filter((r) => r.type === c.type && evaluateFilter(v.filter, r, lookup, relatedOf)).map((r) => r.id);
    assert.deepEqual(got, c.expect);
  });
}

test("related case names are unique", () => {
  assert.equal(new Set(RELATED_CASES.map((c) => c.name)).size, RELATED_CASES.length);
});

test("related nodes are refused unless the caller allows them", () => {
  const v = validateFilter({ related: "task.entity", match: "any" }, CASE_SCHEMA, "shot");
  assert.equal(v.ok, false);
  if (!v.ok) assert.match(v.errors[0]!.message, /not allowed here/);
  // Also nested inside a group.
  const nested = validateFilter({ and: [{ field: "code", op: "is", value: "x" }, { related: "task.entity", match: "any" }] }, CASE_SCHEMA, "shot");
  assert.equal(nested.ok, false);
});

const invalidRelated: Array<[string, unknown, string, string]> = [
  ["no dot", { related: "task", match: "any" }, "/related", "<type>.<link field>"],
  ["unknown type", { related: "nope.entity", match: "any" }, "/related", "unknown entity type"],
  ["unknown link", { related: "task.nope", match: "any" }, "/related", "unknown field"],
  ["not a link", { related: "task.name", match: "any" }, "/related", "not a link"],
  ["link to another type", { related: "task.assignees", match: "any" }, "/related", "not a link"],
  ["both match and count", { related: "task.entity", match: "any", count: { op: "is", value: 1 } }, "", "either"],
  ["neither match nor count", { related: "task.entity" }, "", "either"],
  ["bad match", { related: "task.entity", match: "most" }, "/match", "expected"],
  ["bad count op", { related: "task.entity", count: { op: "between", value: 1 } }, "/count/op", "expected"],
  ["negative count", { related: "task.entity", count: { op: "is", value: -1 } }, "/count/value", "whole number"],
  ["fractional count", { related: "task.entity", count: { op: "is", value: 1.5 } }, "/count/value", "whole number"],
  ["huge count", { related: "task.entity", count: { op: "lt", value: 1e21 } }, "/count/value", "whole number"],
  ["extra keys", { related: "task.entity", match: "any", foo: 1 }, "", "unknown keys"],
  ["where checked against the related type", { related: "task.entity", match: "any", where: { field: "code", op: "is", value: "x" } }, "/where/field", "unknown field"],
];
for (const [name, filter, at, message] of invalidRelated) {
  test(`rejects related: ${name}`, () => {
    const v = validateFilter(filter, CASE_SCHEMA, "shot", { related: true });
    assert.equal(v.ok, false);
    if (!v.ok) {
      assert.equal(v.errors[0]?.at, at, JSON.stringify(v.errors));
      assert.ok(v.errors[0]!.message.includes(message), v.errors[0]!.message);
    }
  });
}

test("related nodes nest at most three levels", () => {
  const tree = { node: { key: "node", fields: [{ key: "parent", type: "entity" as const, targets: ["node"] }] } };
  const level = (where?: object): object => ({ related: "node.parent", match: "any", ...(where ? { where } : {}) });
  assert.equal(validateFilter(level(level(level())), tree, "node", { related: true }).ok, true);
  const four = validateFilter(level(level(level(level()))), tree, "node", { related: true });
  assert.equal(four.ok, false);
  if (!four.ok) assert.equal(four.errors[0]!.at, "/where/where/where");
});

test("evaluating a related node without a lookup throws", () => {
  const v = validateFilter({ related: "task.entity", match: "any" }, CASE_SCHEMA, "shot", { related: true });
  assert.ok(v.ok);
  assert.throws(() => evaluateFilter(v.filter, CASE_RECORDS.find((r) => r.type === "shot")!, lookup), /lookup/);
});

test("case names are unique", () => {
  assert.equal(new Set(FILTER_CASES.map((c) => c.name)).size, FILTER_CASES.length);
});

const invalid: Array<[string, unknown, string]> = [
  ["unknown field", { field: "nope", op: "is", value: 1 }, "/field"],
  ["operator not for type", { field: "status", op: "gt", value: "ip" }, "/op"],
  ["wrong value type", { field: "bid", op: "is", value: "3" }, "/value"],
  ["empty in list", { field: "status", op: "in", value: [] }, "/value"],
  ["between needs two values", { field: "bid", op: "between", value: [1] }, "/value"],
  ["null op takes no value", { field: "status", op: "is_null", value: "x" }, "/value"],
  ["bad date", { field: "due", op: "is", value: "2026-13-45" }, "/value"],
  ["datetime must be UTC", { field: "started_at", op: "is", value: "2026-10-20T09:00:00+03:00" }, "/value"],
  ["link to wrong type", { field: "entity", op: "is", value: { type: "person", id: 1 } }, "/value"],
  ["polymorphic link needs a type in a path", { field: "entity.code", op: "is", value: "x" }, "/field"],
  ["path through non-link", { field: "name.code", op: "is", value: "x" }, "/field"],
  ["path through multi-entity", { field: "assignees.name", op: "is", value: "x" }, "/field"],
  ["type hint on last segment", { field: "status:shot", op: "is", value: "ip" }, "/field"],
  ["unknown keys", { field: "status", op: "is", value: "ip", extra: 1 }, ""],
  ["and with extra keys", { and: [], or: [] }, ""],
  ["and not an array", { and: {} }, "/and"],
  ["not an object", [1, 2], ""],
  ["empty contains text", { field: "name", op: "contains", value: "" }, "/value"],
  ["unknown calendar unit as a bound", { field: "due", op: "lt", value: { unit: "fortnight" } }, "/value"],
  ["calendar bound with extra keys", { field: "due", op: "lt", value: { unit: "day", n: 3 } }, "/value"],
  ["calendar bound on a number", { field: "bid", op: "lt", value: { unit: "day" } }, "/value"],
  ["between a period and garbage", { field: "due", op: "between", value: [{ unit: "day" }, 5] }, "/value"],
];

for (const [name, filter, at] of invalid) {
  test(`rejects: ${name}`, () => {
    const v = validateFilter(filter, CASE_SCHEMA, "task");
    assert.equal(v.ok, false);
    if (!v.ok) assert.equal(v.errors[0]?.at, at, JSON.stringify(v.errors));
  });
}

test("reports errors inside nested nodes with their location", () => {
  const v = validateFilter({ and: [{ field: "status", op: "is", value: "ip" }, { not: { field: "x", op: "is", value: 1 } }] }, CASE_SCHEMA, "task");
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.errors[0]?.at, "/and/1/not/field");
});

test("rejects unknown entity type and excessive nesting", () => {
  assert.equal(validateFilter({ and: [] }, CASE_SCHEMA, "nope").ok, false);
  let deep: unknown = { field: "status", op: "is_null" };
  for (let i = 0; i < 40; i++) deep = { not: deep };
  assert.equal(validateFilter(deep, CASE_SCHEMA, "task").ok, false);
});

test("me resolves to the user's linked record, or to nothing", () => {
  const filter = { field: "assignees", op: "contains", value: { me: true } };
  const run = (me: { type: string; id: number } | null) => {
    const v = validateFilter(filter, CASE_SCHEMA, "task", { me });
    assert.ok(v.ok);
    return tasks.filter((t) => evaluateFilter(v.filter, t, lookup)).map((t) => t.id);
  };
  assert.deepEqual(run({ type: "person", id: 1 }), [1, 3]);
  assert.deepEqual(run(null), []);
  assert.deepEqual(run({ type: "shot", id: 1 }), [], "a linked record of another type matches nothing");
  const inList = validateFilter({ field: "entity", op: "in", value: [{ me: true }, { type: "shot", id: 2 }] }, CASE_SCHEMA, "task", { me: { type: "shot", id: 1 } });
  assert.ok(inList.ok);
  assert.deepEqual(tasks.filter((t) => evaluateFilter(inList.filter, t, lookup)).map((t) => t.id), [1, 2, 3]);
  // The reader may not see the link's target type at all: `me` still works and matches nothing.
  const hiddenTargets = { ...CASE_SCHEMA, task: { key: "task", fields: CASE_SCHEMA.task!.fields.map((f) => (f.key === "assignees" ? { ...f, targets: [] } : f)) } };
  const noTargets = validateFilter(filter, hiddenTargets, "task", { me: { type: "person", id: 1 } });
  assert.ok(noTargets.ok, JSON.stringify(!noTargets.ok && noTargets.errors));
  assert.deepEqual(tasks.filter((t) => evaluateFilter(noTargets.filter, t, lookup)).map((t) => t.id), []);
  const notOnText = validateFilter({ field: "name", op: "is", value: { me: true } }, CASE_SCHEMA, "task");
  assert.equal(notOnText.ok, false);
});

test("relative dates follow the reader's time zone and calendar", () => {
  const now = Date.parse("2026-10-28T20:00:00Z"); // already Thursday the 29th in Tokyo
  assert.deepEqual(resolveRelative("in_calendar", { unit: "day" }, "date", now, "UTC"), ["2026-10-28", "2026-10-28"]);
  assert.deepEqual(resolveRelative("in_calendar", { unit: "day" }, "date", now, "Asia/Tokyo"), ["2026-10-29", "2026-10-29"]);
  // A Tokyo day starts at 15:00 UTC the day before.
  assert.deepEqual(resolveRelative("in_calendar", { unit: "day" }, "datetime", now, "Asia/Tokyo"), ["2026-10-28T15:00:00.000Z", "2026-10-29T14:59:59.999Z"]);
  // Across a daylight-saving change: Berlin's last October Sunday has 25 hours.
  assert.deepEqual(resolveRelative("in_calendar", { unit: "day", offset: -3 }, "datetime", now, "Europe/Berlin"), ["2026-10-24T22:00:00.000Z", "2026-10-25T22:59:59.999Z"]);
  assert.deepEqual(resolveRelative("in_calendar", { unit: "month", offset: -1 }, "date", now, "UTC"), ["2026-09-01", "2026-09-30"]);
  assert.deepEqual(resolveRelative("in_last", { n: 1, unit: "month" }, "date", Date.parse("2026-03-31T12:00:00Z"), "UTC"), ["2026-02-28", "2026-03-31"]);
  assert.deepEqual(resolveRelative("in_calendar", { unit: "week" }, "date", now, "UTC"), ["2026-10-26", "2026-11-01"]);
});

test("relative date values, time zones, and where they are allowed are checked", () => {
  const bad = [
    { field: "due", op: "in_last", value: { n: -1, unit: "day" } },
    { field: "due", op: "in_last", value: { n: 3, unit: "fortnight" } },
    { field: "due", op: "in_calendar", value: { n: 3, unit: "week" } },
    { field: "bid", op: "in_last", value: { n: 3, unit: "day" } },
    { field: "entity", op: "type_is", value: "person" },
    { search: "x", fields: [] },
    { search: "a b c d e f g h i j k" },
    { search: "x", extra: 1 },
  ];
  for (const f of bad) assert.equal(validateFilter(f, CASE_SCHEMA, "task", CASE_CONTEXT).ok, false, JSON.stringify(f));
  assert.equal(validateFilter({ field: "due", op: "in_last", value: { n: 3, unit: "day" } }, CASE_SCHEMA, "task", { timeZone: "Mars/Olympus" }).ok, false);
  assert.equal(validateFilter({ field: "due", op: "in_last", value: { n: 3, unit: "day" } }, CASE_SCHEMA, "task", { relativeDates: false }).ok, false);
  assert.equal(validateFilter({ field: "due", op: "lt", value: { unit: "day" } }, CASE_SCHEMA, "task", { relativeDates: false }).ok, false, "calendar bounds are relative dates");
  assert.equal(validateFilter({ field: "due", op: "lt", value: { unit: "day" } }, CASE_SCHEMA, "task", { timeZone: "Mars/Olympus" }).ok, false);
  assert.equal(validateFilter({ search: "x" }, CASE_SCHEMA, "person").ok, true);
  assert.equal(validateFilter({ search: "x" }, { person: { key: "person", fields: [{ key: "n", type: "number" }] } }, "person").ok, false, "no text fields to search");
});

test("calendar bounds resolve in the reader's time zone", () => {
  // 2026-10-28 23:30 UTC is already 2026-10-29 in Tokyo: "before today" moves by a day.
  const now = Date.parse("2026-10-28T23:30:00Z");
  const at = (timeZone: string) => {
    const v = validateFilter({ field: "due", op: "lt", value: { unit: "day" } }, CASE_SCHEMA, "task", { now, timeZone });
    assert.ok(v.ok);
    return (v.filter as { value: unknown }).value;
  };
  assert.equal(at("UTC"), "2026-10-28");
  assert.equal(at("Asia/Tokyo"), "2026-10-29");
  const dt = validateFilter({ field: "started_at", op: "between", value: [{ unit: "day" }, { unit: "day" }] }, CASE_SCHEMA, "task", { now, timeZone: "Asia/Tokyo" });
  assert.ok(dt.ok);
  // A date-time period ends where the next one starts, exclusive, so microseconds compare the same everywhere.
  assert.deepEqual(
    (dt.filter as unknown as { children: Array<{ op: string; value: unknown }> }).children.map((c) => [c.op, c.value]),
    [["gte", "2026-10-28T15:00:00.000Z"], ["lt", "2026-10-29T15:00:00.000Z"]],
  );
  const cal = validateFilter({ field: "started_at", op: "in_calendar", value: { unit: "day" } }, CASE_SCHEMA, "task", { now, timeZone: "UTC" });
  assert.ok(cal.ok);
  assert.deepEqual(
    (cal.filter as unknown as { children: Array<{ op: string; value: unknown }> }).children.map((c) => [c.op, c.value]),
    [["gte", "2026-10-28T00:00:00.000Z"], ["lt", "2026-10-29T00:00:00.000Z"]],
  );
});

test("a computed link (a query field's latest record, ADR-0097) filters as a link but is no path hop", () => {
  const schema = {
    shot: { key: "shot", fields: [{ key: "latest", type: "entity" as const, targets: ["version"], computed: true }] },
    version: { key: "version", fields: [{ key: "code", type: "text" as const }] },
  };
  const ok = validateFilter({ field: "latest", op: "is", value: { type: "version", id: 2 } }, schema, "shot");
  assert.ok(ok.ok);
  const shot = { type: "shot", id: 1, fields: { latest: { type: "version", id: 2 } } };
  assert.equal(evaluateFilter(ok.filter, shot, () => undefined), true);
  const hop = validateFilter({ field: "latest.code", op: "is", value: "v1" }, schema, "shot");
  assert.ok(!hop.ok);
  assert.match(hop.errors[0]!.message, /computed link/);
});
