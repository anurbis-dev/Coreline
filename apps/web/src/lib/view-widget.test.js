import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRowChanges, cellValue, rowsSpec, viewHref } from "./view-widget.js";

const row = (id, version, fields, columns) => ({ type: "shot", id, version, fields, ...(columns ? { columns } : {}) });
/** @type {import("./view-widget.js").ViewAnswer} */
const answer = {
  view: { id: 5, name: "Shots", entityType: "shot", project: 2 },
  columns: [{ key: "code" }, { key: "sequence.code", path: "sequence.code" }],
  records: [row(1, 1, { code: "a" }, { "sequence.code": "sq1" }), row(2, 1, { code: "b" })],
  nextCursor: null,
  filter: { field: "status", op: "is", value: "ip" },
};

test("cells: own fields from the record, linked paths from its columns (ADR-0074)", () => {
  assert.equal(cellValue(answer.records[0], answer.columns[0]), "a");
  assert.equal(cellValue(answer.records[0], answer.columns[1]), "sq1");
  assert.equal(cellValue(answer.records[1], answer.columns[1]), null);
});

test("Open view: the page's project, else the view's, else the studio grid", () => {
  assert.equal(viewHref(answer.view, 7, { projectScoped: true }), "/projects/7/shot?v=5");
  assert.equal(viewHref(answer.view, null, { projectScoped: true }), "/projects/2/shot?v=5");
  assert.equal(viewHref({ ...answer.view, project: null }, null, { projectScoped: true }), "/data/shot?v=5");
  assert.equal(viewHref(answer.view, 7, { projectScoped: false }), "/data/shot?v=5");
});

test("live rows: the view's filter narrowed to the shown rows; changes applied by key", () => {
  assert.deepEqual(rowsSpec(answer), { type: "shot", filter: { and: [answer.filter, { field: "id", op: "in", value: [1, 2] }] } });
  assert.equal(rowsSpec({ ...answer, records: [] }), null);
  assert.equal(rowsSpec(answer, "Asia/Tokyo")?.timeZone, "Asia/Tokyo", "relative dates in the read's zone");
  assert.deepEqual(rowsSpec({ ...answer, filter: null })?.filter, { field: "id", op: "in", value: [1, 2] });
  const up = applyRowChanges(answer, [{ op: "upsert", id: 1, record: row(1, 2, { code: "A" }) }, { op: "upsert", id: 9, record: row(9, 1, { code: "z" }) }]);
  assert.equal(up.changed, true);
  assert.deepEqual(up.answer.records[0], row(1, 2, { code: "A" }, { "sequence.code": "sq1" }), "computed columns kept");
  assert.equal(up.answer.records.length, 2, "rows not shown are not added");
  assert.equal(answer.records[0].fields.code, "a", "the old answer is not changed");
  assert.equal(applyRowChanges(answer, [{ op: "upsert", id: 1, record: row(1, 0, { code: "old" }) }]).changed, false, "an older version is ignored");
  const gone = applyRowChanges(answer, [{ op: "remove", id: 2 }]);
  assert.deepEqual([gone.removed, gone.answer.records.map((r) => r.id)], [true, [1]]);
});
