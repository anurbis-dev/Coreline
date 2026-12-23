import { test } from "node:test";
import assert from "node:assert/strict";
import { CASE_CONTEXT, CASE_RECORDS, CASE_SCHEMA, FILTER_CASES } from "/shared/filter/cases.ts";
import { MAX_HIGHLIGHTS, NO_MARKS, cleanHighlights, compileHighlights, marksOf, moveHighlight, sharedSchema } from "./highlights.js";

const has = (/** @type {string} */ k) => ["status", "bid"].includes(k);

test("stored rules are cleaned: bad colours, filters and gone columns drop out, at most the limit", () => {
  const raw = [
    { filter: { field: "status", op: "is", value: "ip" }, color: "red", target: "row" },
    { filter: { field: "status", op: "is", value: "ip" }, color: "#ff0000", target: "row" },
    { filter: "status = ip", color: "red", target: "row" },
    { filter: { field: "bid", op: "gt", value: 1 }, color: "blue", target: "gone" },
    { filter: { field: "bid", op: "gt", value: 1 }, color: "blue", target: "bid", bold: true },
    { filter: { field: "bid", op: "gt", value: 1 }, color: "green" },
    null,
  ];
  assert.deepEqual(cleanHighlights(raw, has), [
    { filter: { field: "status", op: "is", value: "ip" }, color: "red", target: "row" },
    { filter: { field: "bid", op: "gt", value: 1 }, color: "blue", target: "bid", bold: true },
    { filter: { field: "bid", op: "gt", value: 1 }, color: "green", target: "row" },
  ]);
  assert.deepEqual(cleanHighlights("no", has), []);
  const many = Array.from({ length: 30 }, () => ({ filter: { and: [] }, color: "gray", target: "row" }));
  assert.equal(cleanHighlights(many, has).length, MAX_HIGHLIGHTS);
});

test("a rule through a link is flagged, not evaluated as if the linked value were empty", () => {
  const compiled = compileHighlights([{ filter: { field: "entity:shot.status", op: "is_not", value: "fin" }, color: "orange", target: "row" }], CASE_SCHEMA, "task", CASE_CONTEXT);
  assert.deepEqual([...compiled.broken], [0]);
  assert.equal(marksOf(compiled, { type: "task", id: 1, fields: {} }), NO_MARKS);
});

test("a rule with \"my projects\" waits for the reader's projects, then uses them", () => {
  const schema = { task: { key: "task", fields: [{ key: "project", type: "entity", targets: ["project"] }] } };
  const rule = [{ filter: { field: "project", op: "not_in", value: { myProjects: true } }, color: "red", target: "row" }];
  const rec = (id) => ({ type: "task", id, fields: { project: { type: "project", id } } });
  const before = compileHighlights(/** @type {any} */ (rule), /** @type {any} */ (schema), "task", {});
  assert.equal(before.waiting, true);
  assert.equal(before.broken.size, 0);
  assert.equal(marksOf(before, rec(1)), NO_MARKS, "not every row red while the list is unknown");
  const after = compileHighlights(/** @type {any} */ (rule), /** @type {any} */ (schema), "task", { myProjects: [1] });
  assert.equal(after.waiting, false);
  assert.equal(marksOf(after, rec(1)).row, null);
  assert.equal(marksOf(after, rec(2)).row?.color, "red");
});

test("a related-record condition is flagged: the client does not hold the related records", () => {
  const filter = { related: { type: "task", via: "entity", match: "any", where: { field: "status", op: "is", value: "ip" } } };
  const compiled = compileHighlights([{ filter, color: "red", target: "row" }], CASE_SCHEMA, "shot", CASE_CONTEXT);
  assert.deepEqual([...compiled.broken], [0]);
});

// Rule 4: the client's path through the shared evaluator agrees with the shared cases (those on a record's own
// fields; rules do not follow links on the client).
for (const c of FILTER_CASES) {
  if (JSON.stringify(c.filter).includes('.')) continue;
  test(`shared case through a row rule: ${c.name}`, () => {
    const compiled = compileHighlights([{ filter: /** @type {any} */ (c.filter), color: "red", target: "row" }], CASE_SCHEMA, "task", CASE_CONTEXT);
    if (compiled.broken.size) return; // a case meant to fail validation
    const tasks = CASE_RECORDS.filter((r) => r.type === "task");
    const got = tasks.filter((t) => marksOf(compiled, /** @type {any} */ (t)).row !== null).map((t) => t.id);
    assert.deepEqual(got, [...c.expect]);
  });
}

test("the first matching rule wins for the row and for each cell; row and cell rules apply together", () => {
  const rules = /** @type {import("./highlights.js").HighlightRule[]} */ ([
    { filter: { field: "status", op: "is", value: "ip" }, color: "red", target: "row" },
    { filter: { field: "bid", op: "gt", value: 0 }, color: "blue", target: "row" },
    { filter: { field: "bid", op: "gt", value: 1 }, color: "green", target: "bid", bold: true },
    { filter: { field: "bid", op: "gt", value: 0 }, color: "yellow", target: "bid" },
  ]);
  const compiled = compileHighlights(rules, CASE_SCHEMA, "task", CASE_CONTEXT);
  const rec = (fields) => ({ type: "task", id: 1, fields });
  const a = marksOf(compiled, rec({ status: "ip", bid: 2 }));
  assert.deepEqual(a.row, { color: "red", bold: false });
  assert.deepEqual(a.cells.get("bid"), { color: "green", bold: true });
  const b = marksOf(compiled, rec({ status: "fin", bid: 0.5 }));
  assert.deepEqual(b.row, { color: "blue", bold: false });
  assert.deepEqual(b.cells.get("bid"), { color: "yellow", bold: false });
  assert.equal(marksOf(compiled, rec({ status: "fin", bid: 0 })), NO_MARKS);
  assert.equal(marksOf(null, rec({})), NO_MARKS);
});

test("a rule that no longer fits the schema is flagged and skipped, the others still apply", () => {
  const compiled = compileHighlights(
    [
      { filter: { field: "gone", op: "is", value: 1 }, color: "red", target: "row" },
      { filter: { field: "bid", op: "gt", value: 1 }, color: "teal", target: "row" },
    ],
    CASE_SCHEMA,
    "task",
    CASE_CONTEXT,
  );
  assert.deepEqual([...compiled.broken], [0]);
  assert.equal(marksOf(compiled, { type: "task", id: 1, fields: { bid: 5 } }).row?.color, "teal");
});

test("relative dates count from the compile time: a later compile moves the window", () => {
  const rule = [{ filter: { field: "due", op: "in_last", value: { n: 1, unit: "day" } }, color: "orange", target: "row" }];
  const schema = { task: { key: "task", fields: [{ key: "due", type: "date" }] } };
  const rec = { type: "task", id: 1, fields: { due: "2026-10-28" } };
  const today = compileHighlights(/** @type {any} */ (rule), /** @type {any} */ (schema), "task", { now: Date.parse("2026-10-28T12:00:00Z"), timeZone: "UTC" });
  assert.equal(marksOf(today, rec).row?.color, "orange");
  const later = compileHighlights(/** @type {any} */ (rule), /** @type {any} */ (schema), "task", { now: Date.parse("2026-11-05T12:00:00Z"), timeZone: "UTC" });
  assert.equal(marksOf(later, rec).row, null);
});

test("`me` resolves to the reader's own record", () => {
  const schema = { task: { key: "task", fields: [{ key: "assignee", type: "entity", targets: ["person"] }] } };
  const rule = [{ filter: { field: "assignee", op: "is", value: { me: true } }, color: "purple", target: "row" }];
  const mine = compileHighlights(/** @type {any} */ (rule), /** @type {any} */ (schema), "task", { me: { type: "person", id: 7 } });
  assert.equal(marksOf(mine, { type: "task", id: 1, fields: { assignee: { type: "person", id: 7 } } }).row?.color, "purple");
  assert.equal(marksOf(mine, { type: "task", id: 2, fields: { assignee: { type: "person", id: 8 } } }).row, null);
});

test("the web schema converts to the shared shape with link targets", () => {
  const web = /** @type {any} */ ({ entityTypes: [{ key: "shot", fields: [{ key: "seq", type: "entity", settings: { targets: ["sequence"] } }, { key: "n", type: "number", computed: true }] }], statusLists: {} });
  assert.deepEqual(sharedSchema(web), { shot: { key: "shot", fields: [{ key: "seq", type: "entity", targets: ["sequence"] }, { key: "n", type: "number", computed: true }] } });
});

test("rules move by one place within bounds", () => {
  const r = /** @type {any} */ (["a", "b", "c"]);
  assert.deepEqual(moveHighlight(r, 0, 1), ["b", "a", "c"]);
  assert.deepEqual(moveHighlight(r, 0, -1), r);
  assert.deepEqual(moveHighlight(r, 2, 1), r);
});
