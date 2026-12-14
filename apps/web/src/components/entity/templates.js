// Task templates on a page (plan B3, ADR-0058): reading the templates a type can use, and applying them to records as
// one batch with undo (`POST /api/task-templates/apply`). The pure part is lib/task-templates.js.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { MAX_TEMPLATES, TEMPLATE_FIELDS, applySummary, templatesOf } from "../../lib/task-templates.js";
import { showMessage, showUndo } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/task-templates.js").TemplateChoice} TemplateChoice
 * @typedef {import("../../lib/task-templates.js").ApplyResult} ApplyResult
 */

/**
 * The templates of a type, by name: the ones written for it (`entity_type`). Which of them match a record (its project,
 * its condition) the server decides when none is named.
 * @param {string} templateType the template type's key
 * @param {string} typeKey the records' type
 * @returns {Promise<TemplateChoice[]>}
 */
export async function loadTemplates(templateType, typeKey) {
  const { records } = await api("POST", "/query", {
    type: templateType,
    filter: { field: TEMPLATE_FIELDS.entityType, op: "is", value: typeKey },
    sort: [{ field: TEMPLATE_FIELDS.name, dir: "asc" }],
    limit: MAX_TEMPLATES,
  });
  return templatesOf(records);
}

/**
 * Applies templates to records: the named one, or each record's matching ones. Creates only the missing tasks, as one
 * transaction; the toast offers to undo it.
 * @param {string} typeKey
 * @param {number[]} ids
 * @param {number} [template]
 * @returns {Promise<ApplyResult>}
 */
export async function applyTemplates(typeKey, ids, template) {
  const res = /** @type {ApplyResult} */ (await api("POST", "/task-templates/apply", { type: typeKey, ids, ...(template ? { template } : {}) }));
  const { key, params } = applySummary(res, ids.length);
  if (res.tx !== null && res.tx !== undefined) {
    const tx = res.tx;
    showUndo(t(key, params), () => api("POST", "/undo", { tx }));
  } else showMessage(t(key, params));
  return res;
}
