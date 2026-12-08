// Pipeline step columns (plan B2, ADR-0058), the pure part. A page of a type the task model links to (shots, assets)
// can show one column per step: the tasks of that row and step, with their status and the task fields chosen.
// Which type is the task, which field links it to the row and which is its step come from the `tasks.model` setting
// (rule 1); the steps are records of the step field's target type.
//
// A step column is a page column keyed `@step:<step id>`, so it is ordered, hidden, pinned and sized like any column;
// all of them are fetched by one `stepTasks` column spec (`@steps`), whose value per row is `{ "<step id>": [task] }`.

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./ui-settings.js").TasksModel} TasksModel
 * @typedef {{ type: EntityType, link: Field, step: Field, stepType: string, name: Field | null, status: Field | null }} StepModel
 * @typedef {{ id: number, version: number, fields: Record<string, unknown> }} StepTask a task as the column gives it
 * @typedef {{ id: number, label: string, color: string | null }} Step
 */

export const STEP_PREFIX = "@step:";
/** The key of the one column spec that fetches every step column of a page. */
export const STEPS_KEY = "@steps";
/** Tasks drawn per cell; the server gives at most this many per step. */
export const TASKS_PER_CELL = 3;

/** @param {number} id */
export const stepKey = (id) => `${STEP_PREFIX}${id}`;

/**
 * The step id of a step column's key, or null for other keys.
 * @param {string} key
 */
export function stepIdOf(key) {
  if (!key.startsWith(STEP_PREFIX)) return null;
  const id = Number(key.slice(STEP_PREFIX.length));
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * The task model as step columns of a type need it, or null when that type has none: no model, no step field, or the
 * link field does not point at this type.
 * @param {Schema} schema
 * @param {TasksModel | null} model
 * @param {string} typeKey the page's type
 * @returns {StepModel | null}
 */
export function stepModelOf(schema, model, typeKey) {
  if (!model?.link || !model.step) return null;
  const type = schema.entityTypes.find((t) => t.key === model.type);
  if (!type || type.enabled === false) return null;
  const field = (/** @type {string | null} */ key) => (key ? (type.fields.find((f) => f.key === key && f.enabled !== false) ?? null) : null);
  const link = field(model.link);
  const step = field(model.step);
  const stepType = step?.targets?.[0] ?? step?.settings?.targets?.[0];
  if (!link || !step || !stepType) return null;
  const targets = link.targets ?? link.settings?.targets ?? [];
  if (!targets.includes(typeKey)) return null;
  return { type, link, step, stepType, name: field(model.name), status: field(model.status) };
}

/**
 * Steps in pipeline order: by the step type's first number field when it has one (an order), then by label.
 * @param {EntityType} stepType
 * @param {{ id: number, fields: Record<string, unknown> }[]} records
 * @returns {Step[]}
 */
export function orderSteps(stepType, records) {
  const order = stepType.fields.find((f) => f.type === "number")?.key ?? null;
  const display = stepType.displayField ?? stepType.fields.find((f) => f.type === "text")?.key ?? null;
  const color = stepType.fields.find((f) => f.type === "color" || f.key === "color")?.key ?? null;
  const steps = records.map((r) => ({
    id: r.id,
    label: display && typeof r.fields[display] === "string" && r.fields[display] ? /** @type {string} */ (r.fields[display]) : `#${r.id}`,
    color: color && typeof r.fields[color] === "string" ? /** @type {string} */ (r.fields[color]) : null,
    order: order ? Number(r.fields[order] ?? Infinity) : Infinity,
  }));
  steps.sort((a, b) => a.order - b.order || a.label.localeCompare(b.label) || a.id - b.id);
  return steps.map(({ id, label, color: c }) => ({ id, label, color: c }));
}

/**
 * A step column as a field, for the column machinery (labels, widths, the Fields menu).
 * @param {Step} step
 * @returns {Field}
 */
export function stepField(step) {
  return { key: stepKey(step.id), label: step.label, type: "step_tasks", required: false, filterable: false, unique: false, builtin: false, description: "", editable: false };
}

/**
 * The task fields a step cell shows: the person's choice, kept to fields the task type has; the status by default.
 * @param {StepModel} sm
 * @param {string[] | null} chosen
 * @returns {Field[]}
 */
export function cellFields(sm, chosen) {
  const fields = (chosen ?? (sm.status ? [sm.status.key] : [])).map((k) => sm.type.fields.find((f) => f.key === k && f.enabled !== false)).filter((f) => f !== undefined);
  return fields.length ? fields : sm.status ? [sm.status] : [];
}

/**
 * The column spec fetching the shown step columns' tasks, or null when none is shown.
 * @param {StepModel} sm
 * @param {number[]} stepIds the shown steps
 * @param {Field[]} fields the cell fields
 */
export function stepTasksSpec(sm, stepIds, fields) {
  if (!stepIds.length) return null;
  const keys = [...new Set([...(sm.name ? [sm.name.key] : []), ...fields.map((f) => f.key)])];
  return { key: STEPS_KEY, stepTasks: { type: sm.type.key, via: sm.link.key, step: sm.step.key, fields: keys, steps: [...stepIds].sort((a, b) => a - b), limit: TASKS_PER_CELL } };
}

/**
 * The tasks of one row and step, from the row's fetched columns.
 * @param {Record<string, unknown> | undefined} columns
 * @param {number} stepId
 * @returns {StepTask[] | null} null while the row's columns are not loaded
 */
export function tasksAt(columns, stepId) {
  if (!columns) return null;
  const byStep = /** @type {Record<string, StepTask[]> | undefined} */ (columns[STEPS_KEY]);
  if (!byStep || typeof byStep !== "object") return null;
  const list = byStep[String(stepId)];
  return Array.isArray(list) ? list : [];
}
