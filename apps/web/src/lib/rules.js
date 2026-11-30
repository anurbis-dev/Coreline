// Role rules (ADR-0009) as the rule builder edits them: the saved JSON shape to and from a builder model,
// validation, and the field-list rules (editable implies visible). No DOM, no i18n: problems are codes.

/**
 * @typedef {"view" | "create" | "edit" | "delete"} Op
 * @typedef {"view" | "write" | "noteState" | "reviewState"} ReviewCap
 * @typedef {{ entityType: string, ops: Op[], where?: unknown, fields?: { view?: string[], edit?: string[] }, review?: ReviewCap[] }} Rule
 *   the shape the server's checkRules accepts (docs/API.md, "Accounts")
 * @typedef {{ view: string[] | "all", edit: string[] | "all" }} FieldLists
 *   "all" is the server's meaning of a missing list: every field, now and later, on every type the rule covers
 * @typedef {{ entityType: string, ops: Op[], where: unknown, fields: FieldLists | null, review: ReviewCap[] | null }} RuleModel
 *   `where` undefined = any row; `fields` null = no `fields` key at all (the same as both lists "all")
 * @typedef {{ index: number, code: "noType" | "noOps" | "badFields" | "badReview" | "nullWhere" | "notList" | "notRule" }} RuleProblem
 */

/** @type {readonly Op[]} */
export const OPS = ["view", "create", "edit", "delete"];

/**
 * Review capabilities a rule may grant on file and image fields (ADR-0039); a rule without a list grants every one
 * its operations imply.
 * @type {ReviewCap[]}
 */
export const REVIEW_CAPS = ["view", "write", "noteState", "reviewState"];

/**
 * A rule's review list after one capability is switched: null again (no list) when every capability is on.
 * @param {ReviewCap[] | null} review
 * @param {ReviewCap} cap
 * @param {boolean} on
 * @returns {ReviewCap[] | null}
 */
export function setReviewCap(review, cap, on) {
  const now = REVIEW_CAPS.filter((c) => (c === cap ? on : (review ?? REVIEW_CAPS).includes(c)));
  return now.length === REVIEW_CAPS.length ? null : now;
}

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
 * Field lists with the invariant the builder keeps: a field one may edit is one may see. Keys are unique and keep
 * their order; when both lists are explicit, editable keys missing from the visible list are appended to it.
 * An "all" list stays "all" (an explicit edit list under "all" visible fields is consistent as it is).
 * @param {FieldLists} lists
 * @returns {FieldLists}
 */
export function normalizeFields(lists) {
  const edit = lists.edit === "all" ? "all" : [...new Set(lists.edit)];
  const view = lists.view === "all" ? "all" : [...new Set([...lists.view, ...(edit === "all" ? [] : edit)])];
  return { view, edit };
}

/**
 * Turns one field's flag on or off in the explicit lists, keeping them consistent: checking "edit" checks
 * "view", unchecking "view" unchecks "edit". A list that is "all" is left alone.
 * @param {FieldLists} lists
 * @param {string} key
 * @param {"view" | "edit"} which
 * @param {boolean} on
 * @returns {FieldLists}
 */
export function setFieldFlag(lists, key, which, on) {
  const add = (/** @type {string[] | "all"} */ l) => (l === "all" || l.includes(key) ? l : [...l, key]);
  const remove = (/** @type {string[] | "all"} */ l) => (l === "all" ? l : l.filter((k) => k !== key));
  if (on) return { view: add(lists.view), edit: which === "edit" ? add(lists.edit) : lists.edit };
  return { view: which === "view" ? remove(lists.view) : lists.view, edit: remove(lists.edit) };
}

/**
 * Switches one column between "every field" and an explicit list. An explicit list starts from every field
 * (`allKeys`), for edit from the visible ones when those are explicit. Both columns "all" again means no `fields`.
 * @param {FieldLists | null} lists
 * @param {"view" | "edit"} which
 * @param {boolean} every
 * @param {string[]} allKeys
 * @returns {FieldLists | null}
 */
export function setEvery(lists, which, every, allKeys) {
  const current = lists ?? { view: "all", edit: "all" };
  /** @type {FieldLists} */
  let next;
  if (every) next = { ...current, [which]: "all" };
  else if (which === "view") next = normalizeFields({ view: [...allKeys], edit: current.edit });
  else next = { ...current, edit: current.view === "all" ? [...allKeys] : [...current.view] };
  return next.view === "all" && next.edit === "all" ? null : next;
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
    // A null condition is neither "every row" (leave `where` out) nor a filter: refuse it rather than guess.
    if ("where" in rule && rule.where === null) throw new RuleError("nullWhere", i);
    const f = rule.fields;
    if (f !== undefined && (typeof f !== "object" || f === null || Array.isArray(f) || [f.view, f.edit].some((l) => l !== undefined && !(Array.isArray(l) && l.every((k) => typeof k === "string")))))
      throw new RuleError("badFields", i);
    const review = /** @type {unknown} */ (rule.review);
    if (review !== undefined && !(Array.isArray(review) && review.every((c) => REVIEW_CAPS.includes(c)))) throw new RuleError("badReview", i);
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
 * A saved rule as the builder edits it. A missing list inside `fields` is "all" on the server (every field, now
 * and later, on every type the rule covers), so it stays "all" here and is never expanded into today's fields.
 * Explicit lists are kept exactly as saved: opening a role and saving it changes nothing.
 * @param {Rule} rule
 * @returns {RuleModel}
 */
export function toModel(rule) {
  const ops = OPS.filter((op) => rule.ops.includes(op));
  const f = rule.fields;
  /** @type {FieldLists | null} */
  const fields = f ? { view: f.view ? [...f.view] : "all", edit: f.edit ? [...f.edit] : "all" } : null;
  return { entityType: rule.entityType, ops, where: rule.where, fields, review: Array.isArray(rule.review) ? REVIEW_CAPS.filter((c) => rule.review?.includes(c)) : null };
}

/**
 * The saved shape of a builder model, the reverse of toModel: no `where` for any row, no `fields` without a
 * field restriction, and a list left out when it is "all".
 * @param {RuleModel} model
 * @returns {Rule}
 */
export function fromModel(model) {
  /** @type {Rule} */
  const rule = { entityType: model.entityType, ops: OPS.filter((op) => model.ops.includes(op)) };
  if (model.where !== undefined) rule.where = model.where;
  if (model.fields) {
    /** @type {{ view?: string[], edit?: string[] }} */
    const fields = {};
    if (model.fields.view !== "all") fields.view = [...model.fields.view];
    if (model.fields.edit !== "all") fields.edit = [...model.fields.edit];
    rule.fields = fields;
  }
  if (model.review) rule.review = REVIEW_CAPS.filter((c) => model.review?.includes(c));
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
  return { entityType: ALL_TYPES, ops: ["view"], where: undefined, fields: null, review: null };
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
 * What a rule grants, in numbers, for the one-line summary on a role card; `fields` null means every field.
 * @param {Rule} rule
 * @returns {{ entityType: string, ops: Op[], filtered: boolean, fields: { view: number | "all", edit: number | "all" } | null }}
 */
export function summarizeRule(rule) {
  const ops = OPS.filter((op) => rule.ops.includes(op));
  const f = rule.fields;
  /** @param {string[] | undefined} l @returns {number | "all"} */
  const count = (l) => (l ? new Set(l).size : "all");
  const fields = f && (f.view || f.edit) ? { view: count(f.view), edit: count(f.edit) } : null;
  return { entityType: rule.entityType, ops, filtered: rule.where !== undefined, fields };
}
