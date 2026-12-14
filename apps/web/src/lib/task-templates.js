// Task templates (plan B3, ADR-0058), the pure part: template records as choices, and what an apply did. Templates are
// records of the type `tasks.model.templates.type` names; their fields are a fixed contract like the publish record's
// (ADR-0058): `name`, `entity_type`, `auto`. Reading and applying them is in components/entity/templates.js.

/**
 * @typedef {{ id: number, name: string, auto: boolean, projects: number[] }} TemplateChoice `projects`: the projects it is
 *   for, empty for every project
 * @typedef {{ tx: number | null, created: number, skipped: { id: number, reason: string }[] }} ApplyResult
 */

/** The template fields the client reads (ADR-0058's contract). */
export const TEMPLATE_FIELDS = /** @type {const} */ ({ name: "name", entityType: "entity_type", auto: "auto", projects: "projects" });

/** Templates read for a type at most; past it the menu says the list is cut. */
export const MAX_TEMPLATES = 200;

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
  // As the server's model for templates (ADR-0058): the link and name fields, and both template types.
  if (!model?.templates || !model.link || !model.name) return null;
  const visible = (/** @type {string} */ key) => schema.entityTypes.find((t) => t.key === key && t.enabled !== false);
  const task = visible(model.type);
  const link = task?.fields.find((f) => f.key === model.link && f.enabled !== false);
  const targets = link?.targets ?? link?.settings?.targets ?? [];
  const templates = visible(model.templates.type);
  return task && templates && visible(model.templates.itemType) && targets.includes(typeKey) ? templates.key : null;
}

/**
 * Template records as choices.
 * @param {{ id: number, fields: Record<string, unknown> }[]} records
 * @returns {TemplateChoice[]}
 */
export function templatesOf(records) {
  return records.map((r) => {
    const name = r.fields[TEMPLATE_FIELDS.name];
    const projects = r.fields[TEMPLATE_FIELDS.projects];
    return {
      id: r.id,
      name: typeof name === "string" && name ? name : `#${r.id}`,
      auto: r.fields[TEMPLATE_FIELDS.auto] === true,
      projects: Array.isArray(projects) ? projects.map((p) => Number(/** @type {{ id?: unknown }} */ (p)?.id)).filter((id) => Number.isInteger(id)) : [],
    };
  });
}

/**
 * What an apply did, for the toast: how many tasks were created, and how many records needed nothing.
 * @param {ApplyResult} res
 * @param {number} records how many records were asked for
 */
export function applySummary(res, records) {
  // The server's reasons (ADR-0058): records that were already complete, and records no template was for.
  const missing = res.skipped.filter((s) => s.reason !== "nothing missing").length;
  if (res.created > 0) return missing ? { key: "templates.appliedSome", params: { count: res.created, skipped: missing } } : { key: "templates.applied", params: { count: res.created } };
  if (missing === records) return { key: "templates.noneApply", params: { count: records } };
  return missing ? { key: "templates.nothingMissingSome", params: { count: missing } } : { key: "templates.nothingMissing", params: { count: records } };
}

/**
 * The templates offered on a page: on a project page, those for every project or for this one.
 * @param {TemplateChoice[]} list
 * @param {number | null} projectId
 */
export function templatesHere(list, projectId) {
  return projectId === null ? list : list.filter((tpl) => !tpl.projects.length || tpl.projects.includes(projectId));
}
