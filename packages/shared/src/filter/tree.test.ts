import { test } from "node:test";
import assert from "node:assert/strict";
import { isTreeKey, isTreeTick, parseTree, treeCondition, treeKey, treeNodeCondition } from "./tree.ts";
import { FILTER_CASES } from "./cases.ts";

test("a tree key reads as levels top first, the leaf's type as a scope", () => {
  const t = parseTree("entity:shot>sequence>episode");
  assert.deepEqual(t, {
    key: "entity:shot>sequence>episode",
    fields: ["entity:shot.sequence.episode", "entity:shot.sequence", "entity"],
    leafType: "shot",
    scope: { field: "entity", op: "type_is", value: "shot" },
  });
  assert.deepEqual(parseTree("sequence>episode")?.fields, ["sequence.episode", "sequence"]);
  assert.equal(parseTree("sequence>episode")?.scope, null);
  // A leaf reached through a hop keeps the hop's type in every level's path.
  assert.deepEqual(parseTree("task.entity:shot>sequence")?.fields, ["task.entity:shot.sequence", "task.entity"]);
  assert.equal(treeKey("entity:asset", ["asset_type"]), "entity:asset>asset_type");
});

test("malformed tree keys are refused", () => {
  for (const key of ["status", "a>", ">a", "a>b:c", "a>b>c>d>e", "A>b", "a..b>c", "a b>c"]) assert.equal(parseTree(key), null, key);
  assert.equal(isTreeKey("entity:shot.sequence"), false);
  assert.equal(isTreeKey("entity:shot>sequence"), true);
});

test("a node's condition: a value at its level; none carries the scope", () => {
  const t = parseTree("entity:shot>sequence")!;
  assert.deepEqual(treeNodeCondition(t, 1, { type: "shot", id: 1 }), { field: "entity", op: "is", value: { type: "shot", id: 1 } });
  assert.deepEqual(treeNodeCondition(t, 0, null), { and: [{ field: "entity", op: "type_is", value: "shot" }, { field: "entity:shot.sequence", op: "is_null" }] });
  const plain = parseTree("sequence>episode")!;
  assert.deepEqual(treeNodeCondition(plain, 0, null), { field: "sequence.episode", op: "is_null" });
});

test("ticks compile to one condition, values of a level in one in", () => {
  const t = parseTree("entity:shot>status")!;
  assert.equal(treeCondition(t, []), null);
  assert.equal(treeCondition(t, [{ level: 5, value: 1 }, "x", null]), null);
  assert.deepEqual(treeCondition(t, [{ level: 0, value: null }]), FILTER_CASES.find((c) => c.name === "tree none under a typed leaf")?.filter);
  const seq = parseTree("entity:shot>sequence")!;
  assert.deepEqual(
    treeCondition(seq, [
      { level: 0, value: "sq02" },
      { level: 1, value: { type: "shot", id: 1 } },
      { level: 1, value: { type: "shot", id: 2 } },
    ]),
    FILTER_CASES.find((c) => c.name === "tree nodes of two levels")?.filter,
  );
  assert.equal(isTreeTick(seq, { level: 2, value: 1 }), false);
  assert.equal(isTreeTick(seq, { level: 1 }), false);
});

test("a checkbox level takes is, not in, for Yes and No", () => {
  const t = parseTree("entity:shot>done")!;
  assert.deepEqual(treeCondition(t, [{ level: 0, value: true }, { level: 0, value: false }]), { or: [{ field: "entity:shot.done", op: "is", value: true }, { field: "entity:shot.done", op: "is", value: false }] });
});
