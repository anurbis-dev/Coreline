import { test } from "node:test";
import assert from "node:assert/strict";
import { STEPS_KEY, cellFields, orderSteps, stepField, stepIdOf, stepKey, stepModelOf, stepTasksSpec, tasksAt } from "./step-columns.js";

const f = (/** @type {string} */ key, /** @type {string} */ type, extra = {}) => ({ key, label: key, type, required: false, filterable: true, unique: false, builtin: false, description: "", ...extra });
const task = { key: "task", label: "Task", fields: [f("name", "text"), f("entity", "entity", { targets: ["shot", "asset"] }), f("step", "entity", { targets: ["step"] }), f("status", "status"), f("due", "date"), f("gone", "date", { enabled: false })] };
const stepType = { key: "step", label: "Step", displayField: "name", fields: [f("code", "text"), f("name", "text"), f("order", "number")] };
const schema = /** @type {any} */ ({ entityTypes: [task, stepType, { key: "shot", fields: [] }] });
const model = { type: "task", link: "entity", step: "step", name: "name", status: "status", start: null, end: "due", dependencies: null, templates: null };

test("the task model gives step columns to the types its link points at", () => {
  const sm = stepModelOf(schema, model, "shot");
  assert.equal(sm?.stepType, "step");
  assert.equal(stepModelOf(schema, model, "version"), null, "not linked");
  assert.equal(stepModelOf(schema, { ...model, step: null }, "shot"), null, "no steps");
  assert.equal(stepModelOf(schema, null, "shot"), null);
});

test("steps in pipeline order, column keys, fields and the spec", () => {
  const steps = orderSteps(/** @type {any} */ (stepType), [
    { id: 3, fields: { name: "Comp", order: 30 } },
    { id: 1, fields: { name: "Layout", order: 10 } },
    { id: 2, fields: { name: "Anim" } },
  ]);
  assert.deepEqual(steps.map((s) => s.label), ["Layout", "Comp", "Anim"]);
  assert.equal(stepKey(4), "@step:4");
  assert.equal(stepIdOf("@step:4"), 4);
  assert.equal(stepIdOf("status"), null);
  assert.equal(stepField(/** @type {any} */ (steps[0])).label, "Layout");
  const sm = /** @type {any} */ (stepModelOf(schema, model, "shot"));
  assert.deepEqual(cellFields(sm, null).map((x) => x.key), ["status"]);
  assert.deepEqual(cellFields(sm, ["due", "gone", "nope"]).map((x) => x.key), ["due"]);
  assert.deepEqual(stepTasksSpec(sm, [3, 1], cellFields(sm, ["status", "due"])), {
    key: STEPS_KEY,
    stepTasks: { type: "task", via: "entity", step: "step", fields: ["name", "status", "due"], steps: [1, 3], limit: 3 },
  });
  assert.equal(stepTasksSpec(sm, [], []), null);
});

test("a row's tasks per step", () => {
  const t1 = { id: 9, version: 2, fields: { status: "ip" } };
  assert.deepEqual(tasksAt({ [STEPS_KEY]: { 1: [t1] } }, 1), [t1]);
  assert.deepEqual(tasksAt({ [STEPS_KEY]: { 1: [t1] } }, 2), []);
  assert.equal(tasksAt(undefined, 1), null);
  assert.equal(tasksAt({}, 1), null);
});
