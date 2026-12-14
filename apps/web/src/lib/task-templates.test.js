import { test } from "node:test";
import assert from "node:assert/strict";
import { applySummary, templateTypeFor, templatesHere, templatesOf } from "./task-templates.js";

test("template records as choices", () => {
  const list = templatesOf([{ id: 3, fields: { name: "Shot standard", auto: true } }, { id: 4, fields: { name: "", projects: [{ type: "project", id: 2 }] } }]);
  assert.deepEqual(list, [
    { id: 3, name: "Shot standard", auto: true, projects: [] },
    { id: 4, name: "#4", auto: false, projects: [2] },
  ]);
  assert.deepEqual(templatesHere(list, 1).map((x) => x.id), [3], "a template for another project is not offered");
  assert.deepEqual(templatesHere(list, 2).map((x) => x.id), [3, 4]);
});

test("templates are offered for the types the task links to, when the reader sees the template type", () => {
  const schema = /** @type {any} */ ({ entityTypes: [{ key: "task", fields: [{ key: "entity", targets: ["shot"] }] }, { key: "task_template", fields: [] }, { key: "task_template_item", fields: [] }] });
  const model = /** @type {any} */ ({ type: "task", link: "entity", name: "name", templates: { type: "task_template", itemType: "task_template_item" } });
  assert.equal(templateTypeFor(schema, model, "shot"), "task_template");
  assert.equal(templateTypeFor(schema, model, "version"), null);
  assert.equal(templateTypeFor(schema, { ...model, templates: null }, "shot"), null);
  assert.equal(templateTypeFor({ entityTypes: [schema.entityTypes[0]] }, model, "shot"), null, "hidden template type");
  assert.equal(templateTypeFor(schema, { ...model, name: null }, "shot"), null, "the server needs the name field");
});

test("what an apply did", () => {
  assert.deepEqual(applySummary({ tx: 9, created: 4, skipped: [] }, 2), { key: "templates.applied", params: { count: 4 } });
  assert.deepEqual(applySummary({ tx: 9, created: 4, skipped: [{ id: 2, reason: "no template applies" }] }, 2), { key: "templates.appliedSome", params: { count: 4, skipped: 1 } });
  assert.deepEqual(applySummary({ tx: null, created: 0, skipped: [{ id: 1, reason: "nothing missing" }] }, 1), { key: "templates.nothingMissing", params: { count: 1 } });
  assert.deepEqual(applySummary({ tx: null, created: 0, skipped: [{ id: 1, reason: "no template applies" }] }, 1), { key: "templates.noneApply", params: { count: 1 } });
  assert.deepEqual(applySummary({ tx: null, created: 0, skipped: [{ id: 1, reason: "nothing missing" }, { id: 2, reason: "not found" }] }, 2), { key: "templates.nothingMissingSome", params: { count: 1 } });
});
