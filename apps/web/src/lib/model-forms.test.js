import { test } from "node:test";
import assert from "node:assert/strict";
import { problemPath, slotFields, TASK_SLOTS, TIME_LOG_SLOTS, WORKLOAD_TASK_SLOTS } from "./model-forms.js";

const f = (/** @type {string} */ key, /** @type {string} */ type, /** @type {string[]} */ targets = []) => ({ key, label: key, type, required: false, filterable: true, unique: false, builtin: false, description: "", targets });
const task = /** @type {any} */ ({
  key: "task",
  fields: [f("name", "text"), f("notes", "longtext"), f("status", "status"), f("entity", "entity", ["shot", "asset"]), f("step", "entity", ["step"]), f("start", "date"), f("due", "datetime"), f("upstream", "multi_entity", ["task"]), f("cc", "multi_entity", ["person"]), f("assignees", "multi_entity", ["person"]), f("bid", "number"), f("gaps", "date_ranges")],
});
const slot = (/** @type {any[]} */ list, /** @type {string} */ key) => list.find((s) => s.key === key);
const keys = (/** @type {any[]} */ fields) => fields.map((x) => x.key);

test("a slot offers only the fields the server would take", () => {
  assert.deepEqual(keys(slotFields(task, slot(TASK_SLOTS, "name"))), ["name"], "no long text for a name");
  assert.deepEqual(keys(slotFields(task, slot(TASK_SLOTS, "step"))), ["step"], "a step links to one type");
  assert.deepEqual(keys(slotFields(task, slot(TASK_SLOTS, "end"))), ["start", "due"]);
  assert.deepEqual(keys(slotFields(task, slot(TASK_SLOTS, "dependencies"))), ["upstream"], "dependencies link to tasks only");
  assert.deepEqual(keys(slotFields(task, slot(TASK_SLOTS, "pauses"))), ["gaps"]);
  assert.deepEqual(keys(slotFields(task, slot(WORKLOAD_TASK_SLOTS, "assignees"), { person: "person" })), ["cc", "assignees"]);
  assert.deepEqual(keys(slotFields(task, slot(WORKLOAD_TASK_SLOTS, "assignees"), {})), [], "nothing until the person type is chosen");
  const log = /** @type {any} */ ({ key: "time_log", fields: [f("task", "entity", ["task"]), f("shot", "entity", ["shot"])] });
  assert.deepEqual(keys(slotFields(log, slot(TIME_LOG_SLOTS, "task"), { task: "task" })), ["task"]);
  assert.deepEqual(slotFields(undefined, slot(TASK_SLOTS, "name")), []);
});

test("a refusal names its slot", () => {
  assert.deepEqual(problemPath('tasks.model: timeLogs.task: "time_log.shot" must link to "task"', "tasks.model"), { path: "timeLogs.task", text: '"time_log.shot" must link to "task"' });
  assert.deepEqual(problemPath('tasks.model: step: "task.step" must link to one type', "tasks.model"), { path: "step", text: '"task.step" must link to one type' });
  assert.deepEqual(problemPath('tasks.model: unknown entity type "nope"', "tasks.model"), { path: null, text: 'unknown entity type "nope"' });
  assert.deepEqual(problemPath("workload.model: the workload needs tasks.model", "workload.model"), { path: null, text: "the workload needs tasks.model" });
});
