import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePath, pathChoices, resolvePath } from "./field-paths.js";

const field = (/** @type {string} */ key, /** @type {string} */ type, extra = {}) => ({ key, label: key[0].toUpperCase() + key.slice(1), type, builtin: false, required: false, filterable: true, unique: false, description: "", ...extra });
const schema = /** @type {any} */ ({
  version: 1,
  statusLists: {},
  entityTypes: [
    { key: "task", label: "Task", fields: [field("status", "status"), field("entity", "entity", { label: "Link", targets: ["shot", "asset"] }), field("step", "entity", { targets: ["step"] }), field("tags", "tags")] },
    { key: "shot", label: "Shot", fields: [field("code", "text"), field("sequence", "entity", { targets: ["sequence"] }), field("off", "text", { enabled: false })] },
    { key: "asset", label: "Asset", fields: [field("code", "text")] },
    { key: "sequence", label: "Sequence", fields: [field("code", "text"), field("status", "status")] },
    { key: "step", label: "Step", fields: [field("name", "text")] },
  ],
});

test("paths are read segment by segment, with the type of a polymorphic link", () => {
  assert.deepEqual(parsePath("entity:shot.sequence.status"), [{ key: "entity", type: "shot" }, { key: "sequence" }, { key: "status" }]);
});

test("a path resolves to its final field and a readable label", () => {
  const p = resolvePath(schema, "task", "entity:shot.sequence.status");
  assert.equal(p?.field.key, "status");
  assert.equal(p?.owner.key, "sequence");
  assert.equal(p?.label, "Link ▸ Shot ▸ Sequence ▸ Status");
  assert.equal(p?.hops, 2);
  assert.equal(resolvePath(schema, "task", "entity:shot.sequence")?.label, "Link ▸ Shot ▸ Sequence");
  assert.equal(resolvePath(schema, "task", "step.name")?.label, "Step ▸ Name");
  assert.equal(resolvePath(schema, "task", "status")?.label, "Status");
});

test("paths the client cannot follow resolve to null", () => {
  assert.equal(resolvePath(schema, "task", "entity.code"), null, "a polymorphic link needs its type");
  assert.equal(resolvePath(schema, "task", "entity:person.name"), null, "not a target");
  assert.equal(resolvePath(schema, "task", "tags.x"), null, "only single links are followed");
  assert.equal(resolvePath(schema, "task", "entity:shot.off"), null, "switched off");
  assert.equal(resolvePath(schema, "task", "nope"), null);
  assert.equal(resolvePath(schema, "task", "entity:shot"), null, "a type hint is not a field");
});

test("the picker offers fields, and the way into linked types", () => {
  const top = pathChoices(schema, schema.entityTypes[0], "", 0);
  const link = top.find((c) => c.field.key === "entity");
  assert.deepEqual(link?.next?.map((n) => n.path), ["entity:shot", "entity:asset"]);
  assert.deepEqual(top.find((c) => c.field.key === "step")?.next?.map((n) => n.path), ["step"]);
  const deeper = pathChoices(schema, schema.entityTypes[1], "entity:shot", 1);
  assert.deepEqual(deeper.map((c) => c.path), ["entity:shot.code", "entity:shot.sequence"]);
  // No further than the hop limit.
  assert.equal(pathChoices(schema, schema.entityTypes[1], "x.y.z", 3).find((c) => c.field.key === "sequence")?.next, undefined);
});
