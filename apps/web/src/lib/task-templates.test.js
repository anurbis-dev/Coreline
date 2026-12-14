import { test } from "node:test";
import assert from "node:assert/strict";
import { applySummary, templateTypeFor, templatesOf } from "./task-templates.js";

test("template records as choices", () => {
  assert.deepEqual(templatesOf([{ id: 3, fields: { name: "Shot standard", auto: true } }, { id: 4, fields: { name: "" } }]), [
    { id: 3, name: "Shot standard", auto: true },
    { id: 4, name: "#4", auto: false },
  ]);
});

test("templates are offered for the types the task links to, when the reader sees the template type", () => {
  const schema = /** @type {any} */ ({ entityTypes: [{ key: "task", fields: [{ key: "entity", targets: ["shot"] }] }, { key: "task_template", fields: [] }] });
  const model = /** @type {any} */ ({ type: "task", link: "entity", templates: { type: "task_template", itemType: "task_template_item" } });
  assert.equal(templateTypeFor(schema, model, "shot"), "task_template");
  assert.equal(templateTypeFor(schema, model, "version"), null);
  assert.equal(templateTypeFor(schema, { ...model, templates: null }, "shot"), null);
  assert.equal(templateTypeFor({ entityTypes: [schema.entityTypes[0]] }, model, "shot"), null, "hidden template type");
});

test("what an apply did", () => {
  assert.deepEqual(applySummary({ tx: 9, created: 4, skipped: [] }, 2), { key: "templates.applied", params: { count: 4, records: 2 } });
  assert.deepEqual(applySummary({ tx: null, created: 0, skipped: [{ id: 1, reason: "nothing missing" }] }, 1), { key: "templates.nothingMissing", params: { count: 1 } });
});
