import { test } from "node:test";
import assert from "node:assert/strict";
import { followPath, parsePath, pathChoices, pathStarts, resolvePath } from "./field-paths.js";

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

test("following a path reads each linked record, and stops at an empty, wrong or deleted link", async () => {
  /** @type {Record<string, any>} */
  const db = {
    "shot:1": { type: "shot", id: 1, version: 3, fields: { sequence: { type: "sequence", id: 7 } } },
    "sequence:7": { type: "sequence", id: 7, version: 9, fields: { status: "ip" } },
    "shot:2": { type: "shot", id: 2, version: 1, fields: { sequence: { type: "sequence", id: 8 } } },
    "sequence:8": { type: "sequence", id: 8, version: 2, deleted: true, fields: {} },
  };
  /** @type {string[]} */
  const asked = [];
  const fetch = async (/** @type {string} */ t, /** @type {number} */ id) => (asked.push(`${t}:${id}`), db[`${t}:${id}`]);
  const task = (/** @type {any} */ entity) => ({ type: "task", id: 1, version: 1, fields: { entity } });
  assert.equal((await followPath(task({ type: "shot", id: 1 }), "entity:shot.sequence.status", fetch))?.id, 7);
  assert.deepEqual(asked, ["shot:1", "sequence:7"]);
  assert.equal((await followPath(task({ type: "shot", id: 1 }), "entity:shot.status", fetch))?.version, 3);
  assert.equal(await followPath(task(null), "entity:shot.status", fetch), null, "empty link");
  assert.equal(await followPath(task({ type: "asset", id: 1 }), "entity:shot.status", fetch), null, "another type");
  assert.equal(await followPath(task({ type: "shot", id: 2 }), "entity:shot.sequence.status", fetch), null, "deleted on the way");
  assert.equal(pathStarts(task({ type: "shot", id: 1 }), "entity:shot.status"), true);
  assert.equal(pathStarts(task({ type: "asset", id: 1 }), "entity:shot.status"), false);
  assert.equal(pathStarts(task(null), "entity:shot.status"), false);
});

test("a computed link (a query field's latest record, ADR-0097) is shown but not followed", () => {
  const withLatest = /** @type {any} */ ({
    ...schema,
    entityTypes: schema.entityTypes.map((/** @type {any} */ t) => (t.key === "shot" ? { ...t, fields: [...t.fields, field("latest", "entity", { targets: ["sequence"], computed: true })] } : t)),
  });
  const shot = withLatest.entityTypes.find((/** @type {any} */ t) => t.key === "shot");
  assert.equal(resolvePath(withLatest, "shot", "latest.code"), null);
  assert.equal(resolvePath(withLatest, "shot", "latest")?.field.key, "latest");
  const choice = pathChoices(withLatest, shot, "", 0).find((c) => c.field.key === "latest");
  assert.ok(choice);
  assert.equal(choice.next, undefined);
});
