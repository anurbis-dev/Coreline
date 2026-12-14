// Task templates (plan B3, ADR-0058), the pure part: template records as choices, and what an apply did. Templates are
// records of the type `tasks.model.templates.type` names; their fields are a fixed contract like the publish record's
// (ADR-0058): `name`, `entity_type`, `auto`. Reading and applying them is in components/entity/templates.js.

/**
 * @typedef {{ id: number, name: string, auto: boolean }} TemplateChoice
 * @typedef {{ tx: number | null, created: number, skipped: { id: number, reason: string }[] }} ApplyResult
 */

/** The template fields the client reads (ADR-0058's contract). */
export const TEMPLATE_FIELDS = /** @type {const} */ ({ name: "name", entityType: "entity_type", auto: "auto" });

/** At most this many records in one apply (the server's limit). */
export const MAX_APPLY = 500;

/**
 * The template type for records of a type, or null: the task model names template types, the reader may see them,
 * and the task's link points at this type.
 * @param {import("./schema.js").Schema} schema
 * @param {import("./ui-settings.js").TasksModel | null} model
 * @param {string} typeKey
 * @returns {string | null}
 */
export function templateTypeFor(schema, model, typeKey) {
  if (!model?.templates || !model.link) return null;
  const task = schema.entityTypes.find((t) => t.key === model.type && t.enabled !== false);
  const link = task?.fields.find((f) => f.key === model.link);
  const targets = link?.targets ?? link?.settings?.targets ?? [];
  const templates = schema.entityTypes.find((t) => t.key === model.templates?.type && t.enabled !== false);
  return task && templates && targets.includes(typeKey) ? templates.key : null;
}

/**
 * Template records as choices.
 * @param {{ id: number, fields: Record<string, unknown> }[]} records
 * @returns {TemplateChoice[]}
 */
export function templatesOf(records) {
  return records.map((r) => {
    const name = r.fields[TEMPLATE_FIELDS.name];
    return { id: r.id, name: typeof name === "string" && name ? name : `#${r.id}`, auto: r.fields[TEMPLATE_FIELDS.auto] === true };
  });
}

/**
 * What an apply did, for the toast: how many tasks were created, and how many records needed nothing.
 * @param {ApplyResult} res
 * @param {number} records how many records were asked for
 */
export function applySummary(res, records) {
  if (res.created > 0) return { key: "templates.applied", params: { count: res.created, records } };
  return { key: "templates.nothingMissing", params: { count: records } };
}
