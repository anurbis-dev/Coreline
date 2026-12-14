import { test } from "node:test";
import assert from "node:assert/strict";
import { copiedFields, draftOf, draftOps, draftProblems, hasCycle } from "./template-editor.js";

const f = (/** @type {string} */ key, /** @type {string} */ type) => ({ key, label: key, type, required: false, filterable: true, unique: false, builtin: false, description: "" });
const itemType = /** @type {any} */ ({ key: "item", fields: [f("template", "entity"), f("name", "text"), f("step", "entity"), f("upstream", "multi_entity"), f("order", "number"), f("bid", "number"), f("priority", "enum"), f("note", "text")] });
const taskType = /** @type {any} */ ({ key: "task", fields: [f("name", "text"), f("bid", "number"), f("priority", "enum"), f("note", "longtext")] });
const types = { template: "tpl", item: "item", step: "step" };

test("the fields an item carries over are those the task shares by key and type", () => {
  assert.deepEqual(copiedFields(itemType, taskType).map((x) => x.key), ["bid", "priority"]);
});

test("records become a draft in item order, with links by item", () => {
  const d = draftOf(
    { type: "tpl", id: 1, version: 3, fields: { name: "Shot", entity_type: "shot", auto: true, projects: [{ type: "project", id: 2 }] } },
    [
      { type: "item", id: 11, version: 1, fields: { name: "Anim", step: { type: "step", id: 5 }, order: 2, upstream: [{ type: "item", id: 10 }], bid: 3 } },
      { type: "item", id: 10, version: 1, fields: { name: "Layout", step: { type: "step", id: 1 }, order: 1 } },
    ],
    copiedFields(itemType, taskType),
    "asset",
  );
  assert.equal(d.entityType, "shot");
  assert.deepEqual(d.projects, [2]);
  assert.deepEqual(d.items.map((i) => [i.key, i.name, i.step, i.upstream, i.extra.bid]), [
    ["10", "Layout", 1, [], null],
    ["11", "Anim", 5, ["10"], 3],
  ]);
});

test("problems: names, a condition that is not a filter object, links that go round", () => {
  const base = draftOf(null, [], [], "shot");
  assert.deepEqual(draftProblems(base).map((p) => p.key), ["templateAdmin.needName"]);
  const items = [
    { key: "a", id: null, version: null, name: "A", step: null, upstream: ["b"], extra: {} },
    { key: "b", id: null, version: null, name: "", step: null, upstream: ["a"], extra: {} },
  ];
  assert.equal(hasCycle(items), true);
  assert.deepEqual(draftProblems({ ...base, name: "T", condition: "[1]", items }).map((p) => p.key), ["templateAdmin.needItemName", "templateAdmin.badCondition", "templateAdmin.cycle"]);
});

test("a new template: one batch, new items created after the items they wait for", () => {
  const d = {
    ...draftOf(null, [], [], "shot"),
    name: "Shot",
    items: [
      { key: "n2", id: null, version: null, name: "Anim", step: 5, upstream: ["n1"], extra: { bid: 2 } },
      { key: "n1", id: null, version: null, name: "Layout", step: 1, upstream: [], extra: {} },
    ],
  };
  const ops = /** @type {any[]} */ (draftOps(d, null, types));
  assert.deepEqual(ops.map((o) => [o.op, o.ref ?? o.id]), [
    ["create", "template"],
    ["create", "item-n1"],
    ["create", "item-n2"],
  ]);
  assert.deepEqual(ops[2].fields.upstream, [{ type: "item", ref: "item-n1" }]);
  assert.equal(ops[2].fields.order, 1, "order is the place in the editor");
  assert.deepEqual(ops[1].fields.template, { type: "tpl", ref: "template" });
});

test("an existing template: updates with versions, removed items deleted, links to new items", () => {
  const before = draftOf({ type: "tpl", id: 1, version: 3, fields: { name: "Shot", entity_type: "shot" } }, [{ type: "item", id: 10, version: 4, fields: { name: "Old" } }, { type: "item", id: 11, version: 2, fields: { name: "Keep" } }], [], "shot");
  const d = { ...before, items: [{ ...before.items[1], upstream: ["n1"] }, { key: "n1", id: null, version: null, name: "New", step: null, upstream: [], extra: {} }] };
  const ops = /** @type {any[]} */ (draftOps(d, before, types));
  assert.deepEqual(ops.map((o) => [o.op, o.ref ?? o.id, o.version]), [
    ["update", 1, 3],
    ["create", "item-n1", undefined],
    ["update", 11, 2],
    ["delete", 10, 4],
  ]);
  assert.deepEqual(ops[2].fields.upstream, [{ type: "item", ref: "item-n1" }]);
  const noSteps = /** @type {any[]} */ (draftOps(d, before, { ...types, step: null }));
  assert.equal("step" in noSteps[2].fields, false, "without a step type, items keep their steps");
});
