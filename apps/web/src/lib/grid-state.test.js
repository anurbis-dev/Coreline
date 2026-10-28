import { test } from "node:test";
import assert from "node:assert/strict";
import { countConditions, nextSort, readGridState, viewFilter, writeGridState } from "./grid-state.js";

test("the state survives a trip through the address", () => {
  const state = {
    q: "sh010 anim",
    filter: { or: [{ field: "status", op: "is", value: "ip" }, { and: [{ field: "due", op: "in_last", value: { n: 7, unit: "day" } }] }] },
    sort: /** @type {const} */ ([{ field: "due", dir: "desc" }, { field: "name", dir: "asc" }]),
  };
  const search = writeGridState({ ...state, sort: [...state.sort] });
  assert.deepEqual(readGridState(search), state);
  assert.equal(writeGridState({ q: " ", filter: { and: [] }, sort: [] }), "");
  assert.deepEqual(readGridState("?f=%7Bbroken"), { q: "", filter: null, sort: [] });
});

test("the view filter adds the project and the search text", () => {
  const status = { field: "status", op: "is", value: "ip" };
  assert.equal(viewFilter({ q: "", filter: null, sort: [] }, null), undefined);
  assert.deepEqual(viewFilter({ q: "", filter: status, sort: [] }, null), status);
  assert.deepEqual(viewFilter({ q: " hero ", filter: status, sort: [] }, 2), {
    and: [{ field: "project", op: "is", value: { type: "project", id: 2 } }, status, { search: "hero" }],
  });
});

test("conditions are counted through groups", () => {
  assert.equal(countConditions({ and: [{ field: "a", op: "is_null" }, { or: [{ field: "b", op: "is_null" }, { not: { field: "c", op: "is_null" } }] }] }), 3);
  assert.equal(countConditions({ and: [] }), 0);
});

test("a header click cycles ascending, descending, none", () => {
  assert.deepEqual(nextSort([], "due"), [{ field: "due", dir: "asc" }]);
  assert.deepEqual(nextSort([{ field: "due", dir: "asc" }], "due"), [{ field: "due", dir: "desc" }]);
  assert.deepEqual(nextSort([{ field: "due", dir: "desc" }], "due"), []);
  assert.deepEqual(nextSort([{ field: "due", dir: "desc" }], "name"), [{ field: "name", dir: "asc" }]);
});
