// Role rules (ADR-0009) as the rule builder edits them: the saved JSON shape to and from a builder model,
// validation, and the field-list rules (editable implies visible). No DOM, no i18n: problems are codes.

/**
 * @typedef {"view" | "create" | "edit" | "delete"} Op
 * @typedef {{ entityType: string, ops: Op[], where?: unknown, fields?: { view?: string[], edit?: string[] } }} Rule
 *   the shape the server's checkRules accepts (docs/API.md, "Accounts")
 * @typedef {{ view: string[], edit: string[] }} FieldLists
 * @typedef {{ entityType: string, ops: Op[], where: unknown, fields: FieldLists | null }} RuleModel
 *   `where` undefined = any row; `fields` null = all fields
 * @typedef {{ index: number, code: "noType" | "noOps" | "badFields" | "notList" | "notRule" }} RuleProblem
 */

/** @type {readonly Op[]} */
export const OPS = ["view", "create", "edit", "delete"];

/** Every type: a rule for `*` has no fields to choose from. */
export const ALL_TYPES = "*";

/** A problem in pasted or edited rules; `code` names an i18n key, `index` the rule. */
export class RuleError extends Error {
  /**
   * @param {RuleProblem["code"]} code
   * @param {number} index
   */
  constructor(code, index) {
    super(`rule ${index}: ${code}`);
    this.code = code;
    this.index = index;
  }
}

/**
 * Field lists with the invariant the server applies: a field one may edit is one may see. Keys are unique and
 * keep their order; editable keys missing from the visible list are appended to it.
 * @param {{ view?: string[], edit?: string[] }} lists
 * @returns {FieldLists}
 */
export function normalizeFields(lists) {
  const edit = [...new Set(lists.edit ?? [])];
  const view = [...new Set([...(lists.view ?? []), ...edit])];
  return { view, edit };
}

/**
 * Turns one flag on or off, keeping the lists consistent: checking "edit" checks "view", unchecking "view"
 * unchecks "edit".
 * @param {FieldLists} lists
 * @param {string} key
 * @param {"view" | "edit"} which
 * @param {boolean} on
 * @returns {FieldLists}
 */
export function setFieldFlag(lists, key, which, on) {
  const view = new Set(lists.view);
  const edit = new Set(lists.edit);
  if (on) {
    view.add(key);
    if (which === "edit") edit.add(key);
  } else {
    edit.delete(key);
    if (which === "view") view.delete(key);
  }
  return normalizeFields({ view: [...view], edit: [...edit] });
}

/**
 * Checks pasted rules the way the server does (checkRules), so a mistake is shown before saving.
 * @param {unknown} value
 * @returns {Rule[]}
 */
export function checkRules(value) {
  if (!Array.isArray(value)) throw new RuleError("notList", -1);
  return value.map((r, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) throw new RuleError("notRule", i);
    const rule = /** @type {Partial<Rule>} */ (r);
    if (typeof rule.entityType !== "string" || !rule.entityType) throw new RuleError("noType", i);
    if (!Array.isArray(rule.ops) || rule.ops.length === 0 || !rule.ops.every((o) => OPS.includes(o))) throw new RuleError("noOps", i);
    const f = rule.fields;
    if (f !== undefined && (typeof f !== "object" || f === null || [f.view, f.edit].some((l) => l !== undefined && !(Array.isArray(l) && l.every((k) => typeof k === "string")))))
      throw new RuleError("badFields", i);
    return /** @type {Rule} */ (rule);
  });
}

/**
 * Parses the JSON of the advanced editor into rules.
 * @param {string} text
 * @returns {Rule[]}
 */
export function parseRules(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RuleError("notList", -1);
  }
  return checkRules(value);
}

/**
 * A saved rule as the builder edits it. No `fields` means every field. Inside `fields`, a missing list means
 * "all" on the server: a missing `view` is expanded to `allKeys` (the type's custom field keys), a missing
 * `edit` to the visible fields (only visible fields can be edited).
 * @param {Rule} rule
 * @param {string[]} allKeys
 * @returns {RuleModel}
 */
export function toModel(rule, allKeys) {
  const ops = OPS.filter((op) => rule.ops.includes(op));
  if (!rule.fields) return { entityType: rule.entityType, ops, where: rule.where, fields: null };
  const view = rule.fields.view ?? allKeys;
  const edit = rule.fields.edit ?? view;
  return { entityType: rule.entityType, ops, where: rule.where, fields: normalizeFields({ view, edit }) };
}

/**
 * The saved shape of a builder model: optional keys are left out when they mean "no restriction", and both
 * field lists are always written when fields are narrowed (a missing `edit` would mean every field).
 * @param {RuleModel} model
 * @returns {Rule}
 */
export function fromModel(model) {
  /** @type {Rule} */
  const rule = { entityType: model.entityType, ops: OPS.filter((op) => model.ops.includes(op)) };
  if (model.where !== undefined && model.where !== null) rule.where = model.where;
  if (model.fields) rule.fields = normalizeFields(model.fields);
  return rule;
}

/**
 * Problems that stop a save: a rule without a type or without an operation.
 * @param {RuleModel[]} models
 * @returns {RuleProblem[]}
 */
export function validateModels(models) {
  /** @type {RuleProblem[]} */
  const problems = [];
  models.forEach((m, index) => {
    if (!m.entityType) problems.push({ index, code: "noType" });
    if (m.ops.length === 0) problems.push({ index, code: "noOps" });
  });
  return problems;
}

/** A fresh rule: every type, view only, any row, all fields. @returns {RuleModel} */
export function newModel() {
  return { entityType: ALL_TYPES, ops: ["view"], where: undefined, fields: null };
}

/**
 * Whether a filter uses any of the given operators (role conditions cannot use relative dates: the server
 * ignores such a rule).
 * @param {unknown} filter
 * @param {ReadonlySet<string>} ops
 * @returns {boolean}
 */
export function usesOps(filter, ops) {
  if (!filter || typeof filter !== "object") return false;
  const node = /** @type {Record<string, any>} */ (filter);
  for (const key of ["and", "or"]) if (Array.isArray(node[key])) return node[key].some((/** @type {unknown} */ n) => usesOps(n, ops));
  if (node.not) return usesOps(node.not, ops);
  return typeof node.op === "string" && ops.has(node.op);
}

/**
 * What a rule grants, in numbers, for the one-line summary on a role card.
 * @param {Rule} rule
 * @returns {{ entityType: string, ops: Op[], filtered: boolean, fields: { view: number, edit: number } | null }}
 */
export function summarizeRule(rule) {
  const ops = OPS.filter((op) => rule.ops.includes(op));
  const fields = rule.fields ? normalizeFields(rule.fields) : null;
  return { entityType: rule.entityType, ops, filtered: rule.where !== undefined && rule.where !== null, fields: fields && { view: fields.view.length, edit: fields.edit.length } };
}
