import { test } from "node:test";
import assert from "node:assert/strict";
import { groupRows } from "./grouping.js";

const records = {
  1: { seq: "B", status: "ip" },
  2: { seq: "A", status: "ip" },
  3: { seq: "B", status: "app" },
  4: { seq: null, status: "ip" },
  5: { seq: "A", status: "app" },
};
const valueOf = (id, field) => {
  const v = records[id][field];
  return { key: v ?? "", label: v ?? "—" };
};
const ids = [1, 2, 3, 4, 5];

test("one level: groups sorted by label, empty last, rows keep the server's order", () => {
  const rows = groupRows(ids, [{ field: "seq", dir: "asc" }], valueOf, {});
  assert.deepEqual(rows.map((r) => (r.kind === "group" ? `${r.label}:${r.count}` : r.id)), ["A:2", 2, 5, "B:2", 1, 3, "—:1", 4]);
});

test("descending keeps empty last", () => {
  const rows = groupRows(ids, [{ field: "seq", dir: "desc" }], valueOf, {});
  assert.deepEqual(rows.filter((r) => r.kind === "group").map((r) => r.label), ["B", "A", "—"]);
});

test("nesting, with paths and depths", () => {
  const rows = groupRows(ids, [{ field: "seq", dir: "asc" }, { field: "status", dir: "asc" }], valueOf, {});
  const groups = rows.filter((r) => r.kind === "group");
  assert.deepEqual(groups.slice(0, 3).map((r) => [r.depth, r.label]), [[0, "A"], [1, "app"], [1, "ip"]]);
  assert.equal(groups[1].path, "/seq=A/status=app");
});

test("a collapsed group hides its rows and keeps counting row numbers", () => {
  const rows = groupRows(ids, [{ field: "seq", dir: "asc" }], valueOf, { "/seq=A": true });
  assert.deepEqual(rows.map((r) => (r.kind === "group" ? r.label : r.id)), ["A", "B", 1, 3, "—", 4]);
  assert.equal(rows[0].collapsed, true);
  assert.equal(rows[2].index, 2);
});

test("no rules give the plain list", () => {
  const rows = groupRows([7, 8], [], valueOf, {});
  assert.deepEqual(rows, [{ kind: "record", id: 7, index: 0 }, { kind: "record", id: 8, index: 1 }]);
});

test("a group carries every record in it, nested and collapsed groups included (ADR-0075)", () => {
  const rows = groupRows(ids, [{ field: "seq", dir: "asc" }, { field: "status", dir: "asc" }], valueOf, { "/seq=B": true });
  const groups = rows.filter((r) => r.kind === "group");
  assert.deepEqual(groups.map((g) => [g.path, g.ids]), [
    ["/seq=A", [2, 5]],
    ["/seq=A/status=app", [5]],
    ["/seq=A/status=ip", [2]],
    ["/seq=B", [1, 3]],
    ["/seq=", [4]],
    ["/seq=/status=ip", [4]],
  ]);
});
