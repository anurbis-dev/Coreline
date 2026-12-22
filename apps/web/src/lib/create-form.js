// The create form of a type (ADR-0069): which fields it offers, how the shared form layout groups them, and the
// create operation it sends. Pure.

import { fieldGroups } from "./record-layout.js";
import { usedFields } from "./project-settings.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./record-layout.js").LayoutSection} LayoutSection
 * @typedef {import("./record-layout.js").FieldGroup} FieldGroup
 */

/** Uploaded files, and day ranges (ADR-0071, edited on the Gantt). */
const NO_FORM_TYPES = new Set(["file", "image", "date_ranges", "link_terms"]);

/**
 * Whether the reader may give the field a value on a new record (`settable` from the server; schemas from before it
 * say only `editable`).
 * @param {Field} f
 */
const settable = (f) => (f.settable ?? f.editable) !== false;

/**
 * The fields a new record takes values for here: used in the project, not system or computed fields, not files
 * (uploaded once the record exists), and not ones the reader may not set. Returned as editable, since on a new record
 * the cells' editors follow what may be set, not what may be changed later.
 * @param {EntityType} type
 * @returns {Field[]}
 */
export function formFields(type) {
  return usedFields(type.fields)
    .filter((f) => !f.builtin && !NO_FORM_TYPES.has(f.type) && !f.computed && settable(f))
    .map((f) => ({ ...f, editable: true }));
}

/**
 * Required fields without a default that the form cannot fill (files, fields the reader may not set): a record of the
 * type cannot be created from the form.
 * @param {EntityType} type
 * @returns {Field[]}
 */
export function unfillable(type) {
  const offered = new Set(formFields(type).map((f) => f.key));
  return usedFields(type.fields).filter((f) => f.required && !f.builtin && !f.computed && f.settings?.default === undefined && !offered.has(f.key));
}

/**
 * The form's groups. The name and every required field the layout leaves out come first, untitled; then the layout's
 * sections; then, folded under "More fields", the rest. Without a layout, one group of every field.
 * @param {EntityType} type
 * @param {Field[]} fields from formFields
 * @param {LayoutSection[] | null | undefined} sections
 * @returns {FieldGroup[]}
 */
export function formGroups(type, fields, sections) {
  if (!sections?.length) return fieldGroups(fields, null);
  const named = new Set(sections.flatMap((s) => s.fields));
  const first = fields.filter((f) => !named.has(f.key) && (f.key === type.displayField || f.required)).map((f) => f.key);
  return fieldGroups(fields, first.length ? [{ title: null, fields: first }, ...sections] : sections);
}

/** @param {unknown} v */
const isEmpty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/**
 * Required fields still without a value and without a default the server would give.
 * @param {Field[]} fields
 * @param {Record<string, unknown>} values
 * @returns {Field[]}
 */
export function missingValues(fields, values) {
  return fields.filter((f) => f.required && isEmpty(values[f.key]) && f.settings?.default === undefined);
}

/**
 * The batch operation that creates the record: the values given (empty ones left out, so defaults apply) and, for a
 * type of projects on a project's page, that project.
 * @param {EntityType} type
 * @param {number | null} projectId
 * @param {Record<string, unknown>} values
 */
export function createOp(type, projectId, values) {
  /** @type {Record<string, unknown>} */
  const fields = {};
  for (const [k, v] of Object.entries(values)) if (!isEmpty(v)) fields[k] = v;
  if (type.projectScoped && projectId !== null) fields.project = { type: "project", id: projectId };
  return { op: /** @type {const} */ ("create"), type: type.key, fields };
}

/**
 * Whether "New" can be offered for a type here: the reader may create its records, a type of projects needs a
 * project's page (the form has no project picker) where the type is used, and the form can fill every required field.
 * @param {EntityType} type
 * @param {number | null} projectId
 */
export function canCreateHere(type, projectId) {
  if (type.creatable !== true) return false;
  if (type.projectScoped && (projectId === null || type.enabled === false)) return false;
  return unfillable(type).length === 0;
}

/**
 * The value that links a new record to `ref` through `field`: the reference, or a list of it for a multi-entity field.
 * @param {Field} field
 * @param {{ type: string, id: number }} ref
 */
export function linkValue(field, ref) {
  const one = { type: ref.type, id: ref.id };
  return field.type === "multi_entity" ? [one] : one;
}

/**
 * Whether "New" can be offered on a record's tab of records linking to it through `field`: as canCreateHere, and the
 * reader may set that field, since the new record is created already linked.
 * @param {EntityType} type
 * @param {Field} field
 * @param {number | null} projectId
 */
export function canCreateLinked(type, field, projectId) {
  return canCreateHere(type, projectId) && formFields(type).some((f) => f.key === field.key);
}
