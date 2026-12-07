import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SECTIONS, addableSections, changeSections, defaultSections, filterChips, panelSections } from "./filter-panel.js";

const field = (/** @type {string} */ key, /** @type {string} */ type, extra = {}) => ({ key, label: key[0].toUpperCase() + key.slice(1), type, builtin: false, required: false, filterable: true, unique: false, description: "", ...extra });
const type = /** @type {any} */ ({
  key: "task",
  fields: [
    field("name", "text"),
    field("priority", "enum"),
    field("entity", "entity"),
    field("step", "entity"),
    field("status", "status"),
    field("done", "checkbox"),
    field("assignees", "multi_entity"),
    field("created_by", "entity", { builtin: true }),
    field("stereo", "enum", { enabled: false }),
  ],
});
const keys = (/** @type {{ key: string }[]} */ list) => list.map((f) => f.key);

test("default sections: status, then links, then choices, then checkboxes; no system or switched-off fields", () => {
  assert.deepEqual(defaultSections(type), ["status", "entity", "step", "priority", "done"]);
  const many = { key: "x", fields: Array.from({ length: 12 }, (_, i) => field(`f${i}`, "enum")) };
  assert.equal(defaultSections(/** @type {any} */ (many)).length, DEFAULT_SECTIONS);
});

test("a person's own list wins; fields that are gone drop out", () => {
  assert.deepEqual(keys(panelSections(type, ["step", "gone", "stereo", "status"])), ["step", "status"]);
  assert.deepEqual(keys(panelSections(type, null)), defaultSections(type));
  assert.deepEqual(keys(panelSections(type, [])), []);
});

test("adding and removing sections", () => {
  assert.deepEqual(keys(addableSections(type, ["status"])), ["done", "entity", "priority", "step"]);
  assert.deepEqual(changeSections(type, null, { remove: "entity" }), ["status", "step", "priority", "done"]);
  assert.deepEqual(changeSections(type, ["status"], { add: "step" }), ["status", "step"]);
  assert.deepEqual(changeSections(type, ["status"], { add: "status" }), ["status"]);
  // "stereo" is switched off in this project: changing the list here keeps it for the projects that use it.
  assert.deepEqual(changeSections(type, ["status", "stereo", "step"], { remove: "step" }), ["status", "stereo"]);
});

test("chips sum up the ticked values and the advanced conditions", () => {
  const state = { q: "", sort: [], facets: { status: ["ip", "rev"], step: [] }, filter: { and: [{ field: "a", op: "is", value: 1 }, { field: "b", op: "is", value: 2 }] } };
  const chips = filterChips(state, (k) => type.fields.find((/** @type {any} */ f) => f.key === k), (_f, v) => String(v).toUpperCase());
  assert.deepEqual(chips, [
    { key: "status", label: "Status", values: "IP, REV", kind: "facet" },
    { key: "", label: "", values: "2", kind: "conditions" },
  ]);
});
