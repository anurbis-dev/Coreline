import { test } from "node:test";
import assert from "node:assert/strict";
import { linkedColumns, linkFilter, linkingFields, needsProjectSchema, recordHref } from "./record-paths.js";

const schema = {
  entityTypes: [
    { key: "project", projectScoped: false, fields: [] },
    { key: "shot", projectScoped: true, fields: [{ key: "project", type: "entity", builtin: true, targets: ["project"] }] },
    { key: "task", projectScoped: true, fields: [{ key: "entity", type: "entity", builtin: false, targets: ["shot", "asset"] }, { key: "name", type: "text", builtin: false }] },
    { key: "version", projectScoped: true, fields: [{ key: "shots", type: "multi_entity", builtin: false, targets: ["shot"] }, { key: "stereo_pair", type: "entity", builtin: false, enabled: false, targets: ["shot"] }] },
    { key: "off", projectScoped: true, enabled: false, fields: [{ key: "shot", type: "entity", builtin: false, targets: ["shot"] }] },
  ],
};

test("a project-scoped record opens inside the project when one is known", () => {
  assert.equal(recordHref(schema, { type: "shot", id: 5 }, 2), "/projects/2/shot/5");
  assert.equal(recordHref(schema, { type: "shot", id: 5 }), "/data/shot/5");
  assert.equal(recordHref(schema, { type: "project", id: 2 }, 2), "/data/project/2");
});

test("types linking to a type come from the schema; built-in links, switched-off types and switched-off fields do not count", () => {
  assert.deepEqual(linkingFields(schema, "shot").map((x) => `${x.type.key}.${x.field.key}`), ["task.entity", "version.shots"]);
  assert.deepEqual(linkingFields(schema, "project"), []);
});

test("the link filter fits the field's operators", () => {
  const ref = { type: "shot", id: 5 };
  assert.deepEqual(linkFilter({ key: "entity", type: "entity" }, ref), { field: "entity", op: "is", value: ref });
  assert.deepEqual(linkFilter({ key: "shots", type: "multi_entity" }, ref), { field: "shots", op: "contains", value: ref });
});

test("a project's record needs the schema of its project", () => {
  assert.equal(needsProjectSchema({ entityTypes: [] }, 2), true, "the studio-wide schema");
  assert.equal(needsProjectSchema({ project: 3, entityTypes: [] }, 2), true, "another project's");
  assert.equal(needsProjectSchema({ project: 2, entityTypes: [] }, 2), false);
  assert.equal(needsProjectSchema({ entityTypes: [] }, null), false, "a studio-wide record");
  assert.equal(needsProjectSchema({ entityTypes: [] }, undefined), false);
});

test("a studio-wide record's tab of project records names the project first (ADR-0095)", () => {
  const task = {
    key: "task",
    label: "Task",
    labelPlural: "Tasks",
    projectScoped: true,
    displayField: "name",
    fields: /** @type {import("./schema.js").Field[]} */ ([
      { key: "project", type: "entity", builtin: true, label: "project", required: false, filterable: true },
      { key: "name", type: "text", label: "Name", required: false, filterable: true },
      { key: "assignees", type: "multi_entity", label: "Assigned to", required: false, filterable: true },
      { key: "status", type: "status", label: "Status", required: false, filterable: true },
      { key: "notes", type: "longtext", label: "Notes", required: false, filterable: false },
      { key: "off", type: "text", label: "Off", required: false, filterable: true, enabled: false },
      { key: "due", type: "date", label: "Due", required: false, filterable: true },
    ]),
  };
  const link = /** @type {import("./schema.js").Field} */ (task.fields[2]);
  const keys = (/** @type {{ key: string }[]} */ list) => list.map((f) => f.key);
  assert.deepEqual(keys(linkedColumns(/** @type {any} */ (task), link, { studioWide: true })), ["project", "status", "due"]);
  assert.deepEqual(keys(linkedColumns(/** @type {any} */ (task), link, { studioWide: false })), ["status", "due"]);
  // A studio-wide linking type has no project to show.
  assert.deepEqual(keys(linkedColumns(/** @type {any} */ ({ ...task, projectScoped: false }), link, { studioWide: true })), ["status", "due"]);
});
