import { test } from "node:test";
import assert from "node:assert/strict";
import { type TabbedDefinition, addTab, moveTab, moveWidgetToTab, openTab, removeTab, renameTab, tabKey, tabsProblem, withTabWidgets, TabEditError, MAX_TAB_WIDGETS } from "./dashboard-tabs.ts";

const w = (key: string, follow?: string) => ({ key, ...(follow ? { follow: { source: follow, path: "" } } : {}) });

test("tabsProblem: none is fine; shape, keys, titles, membership, size, follows within a tab", () => {
  const widgets = [w("a"), w("b", "a"), w("c")];
  assert.equal(tabsProblem(undefined, widgets), null);
  assert.equal(tabsProblem([{ key: "one", title: "One", widgets: ["a", "b"] }, { key: "two", title: "Two", widgets: ["c"] }], widgets), null);
  assert.match(tabsProblem([], widgets)!, /1 to 10/);
  assert.match(tabsProblem([{ key: "One", title: "x", widgets: ["a", "b", "c"] }], widgets)!, /key of a-z/);
  assert.match(tabsProblem([{ key: "one", title: " ", widgets: ["a", "b", "c"] }], widgets)!, /title/);
  assert.match(tabsProblem([{ key: "one", title: "x", widgets: ["a", "b", "c"] }, { key: "one", title: "y", widgets: [] }], widgets)!, /used twice/);
  assert.match(tabsProblem([{ key: "one", title: "x", widgets: ["a", "b"] }], widgets)!, /"c" is in no tab/);
  assert.match(tabsProblem([{ key: "one", title: "x", widgets: ["a", "b", "c"] }, { key: "two", title: "y", widgets: ["c"] }], widgets)!, /two tabs/);
  assert.match(tabsProblem([{ key: "one", title: "x", widgets: ["a", "b", "c", "zz"] }], widgets)!, /"zz", which is not a widget/);
  assert.match(tabsProblem([{ key: "one", title: "x", widgets: ["a", "c"] }, { key: "two", title: "y", widgets: ["b"] }], widgets)!, /another tab/);
  assert.match(tabsProblem([{ key: "one", title: "x", widgets: ["a", "b", "c"], extra: 1 }], widgets)!, /unknown keys/);
  const many = Array.from({ length: MAX_TAB_WIDGETS + 1 }, (_, i) => w(`w${i}`));
  assert.match(tabsProblem([{ key: "one", title: "x", widgets: many.map((x) => x.key) }], many)!, /at most 20/);
  assert.match(tabsProblem(Array.from({ length: 11 }, (_, i) => ({ key: `t${i}`, title: "x", widgets: [] })), [])!, /1 to 10/);
});

test("openTab: the asked tab, else the first; without tabs every widget", () => {
  const d = { widgets: [w("a"), w("b"), w("c")], tabs: [{ key: "one", title: "One", widgets: ["c", "a"] }, { key: "two", title: "Two", widgets: ["b"] }] };
  assert.deepEqual(openTab(d, "two").widgets.map((x) => x.key), ["b"]);
  assert.equal(openTab(d, "nope").tab!.key, "one");
  assert.deepEqual(openTab(d, null).widgets.map((x) => x.key), ["a", "c"]);
  assert.deepEqual(openTab({ widgets: [w("a")] }, "one"), { tab: null, widgets: [w("a")] });
});

test("tabKey: from the title, unused", () => {
  assert.equal(tabKey("Delivery 2", []), "delivery_2");
  assert.equal(tabKey("Delivery", ["delivery"]), "delivery_2");
  assert.equal(tabKey("Освещение", []), "tab");
  assert.equal(tabKey("1st look", []), "st_look");
});

test("withTabWidgets: replaces one tab's widgets, keeps the others, renames a clashing new key", () => {
  const d = { widgets: [w("a"), w("b")], tabs: [{ key: "one", title: "One", widgets: ["a"] }, { key: "two", title: "Two", widgets: ["b"] }] };
  const next = withTabWidgets(d, "two", [w("b"), w("a")]);
  assert.deepEqual(next.tabs, [{ key: "one", title: "One", widgets: ["a"] }, { key: "two", title: "Two", widgets: ["b", "a_2"] }]);
  assert.deepEqual(next.widgets.map((x) => x.key), ["a", "b", "a_2"]);
  assert.equal(tabsProblem(next.tabs, next.widgets), null);
  assert.deepEqual(withTabWidgets({ widgets: [w("a")] }, null, [w("z")]).widgets, [w("z")]);
  // A removed widget leaves its tab's list.
  assert.deepEqual(withTabWidgets(d, "one", []).tabs![0]!.widgets, []);
});

test("addTab / renameTab / moveTab / removeTab", () => {
  const start: TabbedDefinition = { widgets: [w("a")] };
  const first = addTab(start, "Lighting", "Main");
  assert.equal(first.key, "lighting");
  assert.deepEqual(first.definition.tabs, [{ key: "main", title: "Main", widgets: ["a"] }, { key: "lighting", title: "Lighting", widgets: [] }]);
  assert.throws(() => addTab(first.definition, "  ", "Main"), TabEditError);
  assert.throws(() => addTab(first.definition, "X", "Main", "main"), TabEditError);
  const renamed = renameTab(first.definition, "main", "Overview");
  assert.equal(renamed.tabs![0]!.title, "Overview");
  const moved = moveTab(renamed, "lighting", -1);
  assert.deepEqual(moved.tabs!.map((t) => t.key), ["lighting", "main"]);
  assert.equal(moveTab(moved, "lighting", -1), moved);
  const removed = removeTab(moved, "main");
  assert.deepEqual(removed.widgets, []);
  assert.deepEqual(removed.tabs!.map((t) => t.key), ["lighting"]);
  assert.deepEqual(removeTab(removed, "lighting"), { widgets: [] });
});

test("moveWidgetToTab: after the target's widgets, place and crossing follows dropped", () => {
  const d = {
    widgets: [{ ...w("a"), grid: { x: 0, y: 0, w: 4, h: 3 } }, w("b", "a"), w("c")],
    tabs: [{ key: "one", title: "One", widgets: ["a", "b"] }, { key: "two", title: "Two", widgets: ["c"] }],
  };
  const r = moveWidgetToTab(d, "a", "two");
  assert.deepEqual(r.unlinked, ["b"]);
  assert.deepEqual(r.definition.tabs!.map((t) => t.widgets), [["b"], ["c", "a"]]);
  assert.equal("grid" in r.definition.widgets[0]!, false);
  assert.equal("follow" in r.definition.widgets[1]!, false);
  assert.equal(tabsProblem(r.definition.tabs, r.definition.widgets), null);
  assert.deepEqual(moveWidgetToTab(d, "c", "two").unlinked, []);
  assert.throws(() => moveWidgetToTab(d, "c", "nope"), TabEditError);
});
