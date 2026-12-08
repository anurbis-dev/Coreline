import { test } from "node:test";
import assert from "node:assert/strict";
import { clearedFilters, countConditions, facetCondition, nextSort, readGridState, viewFilter, writeGridState } from "./grid-state.js";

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
  assert.deepEqual(readGridState(writeGridState({ q: "", filter: null, sort: [], view: 12 })), { q: "", filter: null, sort: [], view: 12 }, "the saved view");
  assert.deepEqual(readGridState("?v=abc"), { q: "", filter: null, sort: [] });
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

test("quick filters survive the address and become conditions", () => {
  const facets = { status: ["ip", "rev"], step: [{ type: "step", id: 1 }, null] };
  const state = readGridState(writeGridState({ q: "", filter: null, facets, sort: [] }));
  assert.deepEqual(state.facets, facets);
  assert.equal(writeGridState({ q: "", filter: null, facets: { status: [] }, sort: [] }), "");
  assert.deepEqual(viewFilter({ q: "", filter: null, facets, sort: [] }, null), {
    and: [
      { field: "status", op: "in", value: ["ip", "rev"] },
      { or: [{ field: "step", op: "in", value: [{ type: "step", id: 1 }] }, { field: "step", op: "is_null" }] },
    ],
  });
  assert.deepEqual(facetCondition("a", [null]), { field: "a", op: "is_null" });
  // Checkboxes: "is" per value, "or" when both are ticked.
  assert.deepEqual(facetCondition("done", [true]), { field: "done", op: "is", value: true });
  assert.deepEqual(facetCondition("done", [true, false, null]), { or: [{ field: "done", op: "is", value: true }, { field: "done", op: "is", value: false }, { field: "done", op: "is_null" }] });
});

test("a page's own condition is always part of the view filter", () => {
  const mine = { field: "assignees", op: "contains", value: { me: true } };
  assert.deepEqual(viewFilter({ q: "", filter: null, sort: [] }, null, mine), mine);
});

test("clearing filters drops ticks and conditions, keeps the search and the sort", () => {
  const state = { q: "lay", sort: [{ field: "due", dir: /** @type {const} */ ("asc") }], filter: { field: "a", op: "is", value: 1 }, facets: { status: ["ip"] } };
  assert.deepEqual(clearedFilters(state), { q: "lay", sort: [{ field: "due", dir: "asc" }], filter: null });
});
