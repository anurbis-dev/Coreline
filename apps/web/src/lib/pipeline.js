// My Tasks and the pipeline chips work on the starter schema's `task` type and these fields (ADR-0030). They are the
// only such keys the client names; a studio that removes them still has the generic grid for tasks.

import { choicesOf, entityType } from "./schema.js";

export const TASK = {
  type: "task",
  assignees: "assignees",
  entity: "entity",
  step: "step",
  status: "status",
  due: "due",
};

/**
 * The task type and fields when this schema has them.
 * @param {import("./schema.js").Schema} schema
 */
export function tasksOf(schema) {
  const type = entityType(schema, TASK.type);
  if (!type || type.enabled === false) return null;
  const field = (/** @type {string} */ key) => type.fields.find((f) => f.key === key);
  const assignees = field(TASK.assignees);
  const status = field(TASK.status);
  if (!assignees || !status) return null;
  return { type, assignees, status, statuses: choicesOf(schema, status), entity: field(TASK.entity) ?? null, step: field(TASK.step) ?? null, due: field(TASK.due) ?? null };
}

/** The filter of the signed-in person's tasks. */
export function myTasksFilter() {
  return { field: TASK.assignees, op: "contains", value: { me: true } };
}

/**
 * What the pipeline chips need for records of a type: tasks that link to it, per step.
 * @param {import("./schema.js").Schema} schema
 * @param {string} typeKey
 */
export function pipelineOf(schema, typeKey) {
  const tasks = tasksOf(schema);
  if (!tasks?.entity || !tasks.step || !(tasks.entity.targets ?? []).includes(typeKey)) return null;
  return { ...tasks, entity: tasks.entity, step: tasks.step };
}
