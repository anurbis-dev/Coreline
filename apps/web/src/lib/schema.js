// The schema as the signed-in user may see it (GET /api/schema), loaded once and again after a schema change.

import { api } from "./api.js";
import { store } from "./local-store.js";
import { SCHEMA_EVENT, realtime } from "./realtime.js";
import { onSessionChange } from "./session.js";
import { currentLanguage } from "../i18n/index.js";

/**
 * @typedef {{ [language: string]: string }} Names translations of a display name by UI language (ADR-0119)
 * @typedef {{ key: string, label?: string, color?: string, hidden?: boolean, names?: Names, primaryLabel?: string }} Choice
 *   `label` is in the reader's language; `primaryLabel` is the stored name when `label` is a translation
 * @typedef {{ key: string, label: string, names?: Names, primaryLabel?: string, type: string, required: boolean, filterable: boolean, unique: boolean,
 *   builtin: boolean, description: string, targets?: string[], values?: string[],
 *   projectDefault?: boolean, alwaysOn?: string | null, enabled?: boolean, enabledOverride?: boolean | null, editable?: boolean, settable?: boolean,
 *   computed?: boolean, formula?: "local" | "read", volatile?: boolean,
 *   settings?: { values?: Choice[], statusList?: string, decimals?: number, currency?: string, fps?: number, targets?: string[], default?: unknown, formula?: string,
 *     finance?: boolean, readOnly?: boolean,
 *     query?: import("./query-fields.js").QuerySpec } }} Field
 *   `computed`: a query field (ADR-0070) or formula field (ADR-0093), worked out by the server, never edited
 *   `formula`: a formula field's kind: "local" (row-local, its value comes in every delta) or "read" (read again)
 *   `volatile`: a formula field that uses today() (ADR-0093), read again when the reader's local date changes
 * @typedef {{ key: string, label: string, labelPlural: string, names?: Names, pluralNames?: Names, primaryLabel?: string,
 *   projectScoped: boolean, description: string,
 *   core: boolean, projectDefault: boolean, searchable: boolean, displayField: string | null, enabled?: boolean, creatable?: boolean, deletable?: boolean,
 *   enabledOverride?: boolean | null,
 *   thumbnail?: import("./thumbnails.js").ThumbnailSource[] | null, thumbnailSources?: import("./thumbnails.js").ThumbnailSource[],
 *   fields: Field[] }} EntityType
 * @typedef {{ label: string, names?: Names, primaryLabel?: string, statuses: Choice[] }} StatusList
 * @typedef {{ version: number, project?: number, language?: string | null, entityTypes: EntityType[], statusLists: Record<string, StatusList> }} Schema
 *   `project`: the project the schema was loaded for (its types and fields carry `enabled` for it)
 *   `language`: the language its names are in (ADR-0119); null: the names as stored (the admin editor's)
 */

/** @type {Map<string, Promise<Schema>>} keyed by project id ("" for none) */
const cache = new Map();

realtime.addEventListener(SCHEMA_EVENT, () => {
  // Loaded again on the next ask. The stored schema documents go with the store's drop (views.js, ADR-0060), which
  // runs before any page asks again: listeners run in order and views.js is loaded before any page.
  cache.clear();
});
// Another user may see other types and fields.
onSessionChange(() => cache.clear());

/**
 * @param {number | null} [projectId] with a project, types carry `enabled` for that project
 * @param {{ primary?: boolean }} [options] `primary`: names as stored, with their translations, for the schema editor
 *   (ADR-0119); otherwise names are in the page's language
 * @returns {Promise<Schema>}
 */
export function loadSchema(projectId = null, options = {}) {
  // The stored document is per language: a language switch reloads the page, and the next page reads its own.
  const language = options.primary ? "primary" : currentLanguage();
  const key = `${language}:${projectId === null ? "" : String(projectId)}`;
  let found = cache.get(key);
  if (!found) {
    found = stored(key, projectId, language);
    cache.set(key, found);
    found.catch(() => cache.delete(key));
  }
  return found;
}

/**
 * The schema from the browser's store when it holds it for this person and epoch (ADR-0057: the epoch moves with every
 * metadata and permission change, so it is the current one), else from the server, then stored.
 * @param {string} key
 * @param {number | null} projectId
 * @param {string} language a UI language, or "primary"
 * @returns {Promise<Schema>}
 */
function stored(key, projectId, language) {
  const docKey = `schema:${key}`;
  store.opened("docs", docKey);
  const held = store.doc(docKey);
  if (held) return Promise.resolve(held);
  const fetch = () => {
    const generation = store.generation;
    const query = new URLSearchParams({ language, ...(projectId === null ? {} : { project: String(projectId) }) });
    return api("GET", `/schema?${query}`).then((/** @type {Schema} */ schema) => {
      store.putDoc(docKey, schema, generation);
      return schema;
    });
  };
  return store.trusted ? store.readDoc(docKey).then((s) => s ?? fetch(), fetch) : fetch();
}

/** Forgets the loaded schema, after this client changed it. */
export function forgetSchema() {
  cache.clear();
  store.invalidate();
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

/**
 * The computed fields whose values deltas do not carry, so a live view keeps the old value and reads the row again:
 * query fields (ADR-0070) and formulas of kind "read". Row-local formulas come stamped in every delta (ADR-0093).
 * @param {Field[]} fields
 * @returns {string[]}
 */
export function rereadFields(fields) {
  return fields.filter((f) => f.computed && f.formula !== "local").map((f) => f.key);
}

/**
 * The formula fields that use today() (ADR-0093): their values change with the reader's date, so a live view reads
 * them again, by key, when the local date changes (`ViewCache.dayChanged`).
 * @param {Field[]} fields
 * @returns {string[]}
 */
export function volatileFields(fields) {
  return fields.filter((f) => f.computed && f.volatile).map((f) => f.key);
}
