// The Filters panel (plan F1), the pure part: which fields can be sections, the default sections of a type, the
// person's own list, and the chips that sum up the active filter above the grid. Sections are data: the default set
// is derived from the type's fields, and a person adds, removes and reorders sections in the page config.

import { countConditions } from "./grid-state.js";
import { usedFields } from "./project-settings.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./grid-state.js").GridState} GridState
 */

/**
 * Field types a section can list values of, with counts from /api/group-counts. Multi-value fields and paths join
 * when the server's counts take them (ADR-0045 on stage/p2-filter-language, its batch form).
 */
export const VALUE_TYPES = new Set(["status", "enum", "entity", "checkbox"]);

/** How many sections a type starts with. */
export const DEFAULT_SECTIONS = 8;

/** Order of the default sections: statuses, then links (step, sequence, link), then choices, then checkboxes. */
const RANK = { status: 0, entity: 1, enum: 2, checkbox: 3 };

/**
 * The fields that can be sections, in schema order: used in the project and not system fields.
 * @param {EntityType} type
 * @returns {Field[]}
 */
export function sectionFields(type) {
  return usedFields(type.fields).filter((f) => VALUE_TYPES.has(f.type) && !f.builtin);
}

/**
 * The sections a type starts with.
 * @param {EntityType} type
 * @returns {string[]} field keys
 */
export function defaultSections(type) {
  const rank = (/** @type {Field} */ f) => RANK[/** @type {keyof typeof RANK} */ (f.type)] ?? 9;
  return sectionFields(type)
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f) - rank(b.f) || a.i - b.i)
    .slice(0, DEFAULT_SECTIONS)
    .map((x) => x.f.key);
}

/**
 * The sections shown: the person's list when there is one (fields gone from the schema or the project drop out),
 * else the defaults.
 * @param {EntityType} type
 * @param {string[] | null | undefined} saved
 * @returns {Field[]}
 */
export function panelSections(type, saved) {
  const available = new Map(sectionFields(type).map((f) => [f.key, f]));
  const keys = Array.isArray(saved) ? saved : defaultSections(type);
  return /** @type {Field[]} */ (keys.map((k) => available.get(k)).filter(Boolean));
}

/**
 * Fields that could be added as sections: those not shown yet, by label.
 * @param {EntityType} type
 * @param {string[] | null | undefined} saved
 * @returns {Field[]}
 */
export function addableSections(type, saved) {
  const shown = new Set(panelSections(type, saved).map((f) => f.key));
  return sectionFields(type)
    .filter((f) => !shown.has(f.key))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The section list after adding one at the end, or removing one. The result is always a list of its own, so a
 * person who changed the sections no longer follows the defaults.
 * @param {EntityType} type
 * @param {string[] | null | undefined} saved
 * @param {{ add?: string, remove?: string }} change
 * @returns {string[]}
 */
export function changeSections(type, saved, change) {
  // From the saved keys, not the sections shown: a section switched off in this project stays for the others.
  const keys = Array.isArray(saved) ? [...saved] : defaultSections(type);
  if (change.add && !keys.includes(change.add)) keys.push(change.add);
  return change.remove ? keys.filter((k) => k !== change.remove) : keys;
}

/**
 * @typedef {{ key: string, label: string, values: string, kind: "facet" | "conditions" }} FilterChip
 */

/**
 * The chips above the grid: one per field with ticked values, then one for the advanced conditions.
 * @param {GridState} state
 * @param {(key: string) => Field | undefined} fieldOf
 * @param {(field: Field, value: unknown) => string} valueLabel
 * @returns {FilterChip[]}
 */
export function filterChips(state, fieldOf, valueLabel) {
  /** @type {FilterChip[]} */
  const chips = [];
  for (const [key, values] of Object.entries(state.facets ?? {})) {
    if (!values.length) continue;
    const field = fieldOf(key);
    chips.push({ key, label: field?.label ?? key, values: values.map((v) => (field ? valueLabel(field, v) : String(v))).join(", "), kind: "facet" });
  }
  const n = countConditions(state.filter);
  if (n) chips.push({ key: "", label: "", values: String(n), kind: "conditions" });
  return chips;
}
