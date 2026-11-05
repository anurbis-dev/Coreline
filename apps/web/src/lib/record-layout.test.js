import { test } from "node:test";
import assert from "node:assert/strict";
import { TAB_ACTIVITY, TAB_FIELDS, defaultLayouts, headerCandidates, linkTab, moveItem, normalizeLayouts } from "./record-layout.js";

const field = (key, type = "text", builtin = false) => ({ key, type, builtin });
const type = { key: "shot", displayField: "code", fields: [field("id", "number", true), field("code"), field("status", "status"), field("sequence", "entity"), field("cut_in", "number"), field("description", "longtext")] };
const tasks = linkTab("task", "entity");

test("the header offers plain fields, not the name, status, long text or system fields", () => {
  assert.deepEqual(headerCandidates(type).map((f) => f.key), ["sequence", "cut_in"]);
});

test("the default view has activity, linking types and all fields", () => {
  const { views, active } = defaultLayouts(type, [tasks]);
  assert.equal(active, "default");
  assert.deepEqual(views[0].tabs, [TAB_ACTIVITY, tasks, TAB_FIELDS]);
  assert.deepEqual(views[0].headerFields, ["sequence", "cut_in"]);
});

test("a stored layout follows the schema", () => {
  const saved = {
    active: "mine",
    views: [
      { id: "default", name: null, headerFields: ["gone", "cut_in"], tabs: [TAB_ACTIVITY] },
      { id: "mine", name: "Mine", headerFields: ["sequence"], tabs: ["link:gone:x"] },
      { name: "no id" },
    ],
  };
  const out = normalizeLayouts(saved, type, [tasks]);
  assert.equal(out.active, "mine");
  assert.equal(out.views.length, 2);
  assert.deepEqual(out.views[0].headerFields, ["cut_in"]);
  // A new linking type appears in the default view.
  assert.deepEqual(out.views[0].tabs, [TAB_ACTIVITY, tasks]);
  // A view left with no tab gets the default's.
  assert.ok(out.views[1].tabs.length > 0);
});

test("damaged values fall back and a missing default comes back", () => {
  assert.equal(normalizeLayouts("x", type, []).active, "default");
  const out = normalizeLayouts({ active: "gone", views: [{ id: "a", name: "A", headerFields: [], tabs: [TAB_FIELDS] }] }, type, []);
  assert.equal(out.active, "default");
  assert.equal(out.views[0].id, "default");
});

test("items move by one place inside the list", () => {
  assert.deepEqual(moveItem(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveItem(["a", "b", "c"], "b", 1), ["a", "c", "b"]);
  const list = ["a", "b"];
  assert.equal(moveItem(list, "a", -1), list);
  assert.equal(moveItem(list, "z", 1), list);
});
