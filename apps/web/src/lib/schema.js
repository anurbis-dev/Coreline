// The schema as the signed-in user may see it (GET /api/schema), loaded once and again after a schema change.

import { api } from "./api.js";
import { SCHEMA_EVENT, realtime } from "./realtime.js";
import { onSessionChange } from "./session.js";

/**
 * @typedef {{ key: string, label?: string, color?: string, hidden?: boolean }} Choice
 * @typedef {{ key: string, label: string, type: string, required: boolean, filterable: boolean, unique: boolean,
 *   builtin: boolean, description: string, targets?: string[], values?: string[],
 *   projectDefault?: boolean, alwaysOn?: string | null, enabled?: boolean, enabledOverride?: boolean | null, editable?: boolean,
 *   settings?: { values?: Choice[], statusList?: string, decimals?: number, currency?: string, fps?: number, targets?: string[], default?: unknown } }} Field
 * @typedef {{ key: string, label: string, labelPlural: string, projectScoped: boolean, description: string,
 *   core: boolean, projectDefault: boolean, searchable: boolean, displayField: string | null, enabled?: boolean,
 *   enabledOverride?: boolean | null,
 *   thumbnail?: import("./thumbnails.js").ThumbnailSource[] | null, thumbnailSources?: import("./thumbnails.js").ThumbnailSource[],
 *   fields: Field[] }} EntityType
 * @typedef {{ label: string, statuses: Choice[] }} StatusList
 * @typedef {{ version: number, project?: number, entityTypes: EntityType[], statusLists: Record<string, StatusList> }} Schema
 *   `project`: the project the schema was loaded for (its types and fields carry `enabled` for it)
 */

/** @type {Map<string, Promise<Schema>>} keyed by project id ("" for none) */
const cache = new Map();

realtime.addEventListener(SCHEMA_EVENT, () => cache.clear());
// Another user may see other types and fields.
onSessionChange(() => cache.clear());

/**
 * @param {number | null} [projectId] with a project, types carry `enabled` for that project
 * @returns {Promise<Schema>}
 */
export function loadSchema(projectId = null) {
  const key = projectId === null ? "" : String(projectId);
  let found = cache.get(key);
  if (!found) {
    found = api("GET", projectId === null ? "/schema" : `/schema?project=${projectId}`);
    cache.set(key, found);
    found.catch(() => cache.delete(key));
  }
  return found;
}

/** Forgets the loaded schema, after this client changed it. */
export function forgetSchema() {
  cache.clear();
}

/**
 * @param {Schema} schema
 * @param {string} type
 */
export function entityType(schema, type) {
  return schema.entityTypes.find((t) => t.key === type);
}

/**
 * The choices of an enum, multi_enum or status field, with labels and colors.
 * @param {Schema} schema
 * @param {Field} field
 * @returns {Choice[]}
 */
export function choicesOf(schema, field) {
  if (field.type === "status") {
    const list = field.settings?.statusList ? schema.statusLists[field.settings.statusList] : undefined;
    if (list) return list.statuses;
  }
  if (field.settings?.values) return field.settings.values;
  return (field.values ?? []).map((key) => ({ key }));
}
