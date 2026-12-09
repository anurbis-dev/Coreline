// Status rollup suggestions (plan B2, ADR-0058), the pure part. A status or choice field may carry a rollup rule in its
// settings (`settings.rollup`: the linked type, its link, the field read, the rules); the page can then show a
// column `@rollup:<field>` beside it, with the linked records' values as a bar and the value the rule suggests, which
// a person may apply. Nothing is written unless they do (the server's `auto` rules aside).

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ type: string, via: string, field: string, rules: { all?: string[], any?: string[], then: string }[], else?: string | null, auto?: boolean }} RollupRule
 * @typedef {{ value: string | null, breakdown: { value: string | null, count: number }[], total: number }} RollupValue
 */

export const ROLLUP_PREFIX = "@rollup:";

/** @param {string} field */
export const rollupKey = (field) => `${ROLLUP_PREFIX}${field}`;

/**
 * The field of a rollup column's key, or null for other keys.
 * @param {string} key
 */
export function rollupFieldOf(key) {
  return key.startsWith(ROLLUP_PREFIX) && key.length > ROLLUP_PREFIX.length ? key.slice(ROLLUP_PREFIX.length) : null;
}

/**
 * A field's rollup rule, when it has a well-formed one.
 * @param {Field | undefined} field
 * @returns {RollupRule | null}
 */
export function ruleOf(field) {
  const r = /** @type {any} */ (field?.settings)?.rollup;
  if (!r || typeof r !== "object" || typeof r.type !== "string" || typeof r.via !== "string" || typeof r.field !== "string" || !Array.isArray(r.rules)) return null;
  return r;
}

/**
 * The fields of a type that have a rollup the reader can follow: the linked type and its field are visible to them.
 * @param {Schema} schema
 * @param {EntityType} type
 * @returns {{ field: Field, rule: RollupRule, linked: EntityType, source: Field }[]}
 */
export function rollupsOf(schema, type) {
  const out = [];
  for (const field of type.fields) {
    if (field.enabled === false || (field.type !== "status" && field.type !== "enum")) continue;
    const rule = ruleOf(field);
    const linked = rule ? schema.entityTypes.find((t) => t.key === rule.type && t.enabled !== false) : undefined;
    const source = linked?.fields.find((f) => f.key === rule?.field && f.enabled !== false);
    const via = linked?.fields.find((f) => f.key === rule?.via && f.enabled !== false);
    if (rule && linked && source && via) out.push({ field, rule, linked, source });
  }
  return out;
}

/**
 * A rollup column as a field, for the column machinery: "Status (from Tasks)".
 * @param {Field} field
 * @param {EntityType} linked
 * @param {(key: string, params: Record<string, string | number>) => string} label
 * @returns {Field}
 */
export function rollupField(field, linked, label) {
  return { key: rollupKey(field.key), label: label("rollup.column", { field: field.label, type: linked.labelPlural }), type: "rollup", required: false, filterable: false, unique: false, builtin: false, description: "", editable: false };
}

/**
 * A row's rollup value from its fetched columns: undefined while not loaded, null when the rule gives nothing.
 * @param {Record<string, unknown> | undefined} columns
 * @param {string} key
 * @returns {RollupValue | null | undefined}
 */
export function rollupAt(columns, key) {
  if (!columns || !(key in columns)) return undefined;
  const v = /** @type {any} */ (columns[key]);
  if (!v || typeof v !== "object" || !Array.isArray(v.breakdown)) return null;
  return { value: typeof v.value === "string" ? v.value : null, breakdown: v.breakdown, total: Number(v.total) || 0 };
}

/**
 * The values that mean "done" for a rule: those of its `all` rules (every linked record in them rolls the field up),
 * for example Final and Approved.
 * @param {RollupRule} rule
 */
export function doneValues(rule) {
  return [...new Set(rule.rules.flatMap((x) => x.all ?? []))];
}

/**
 * How many linked records are done, for "3/5" next to the bar.
 * @param {RollupValue} r
 * @param {RollupRule} rule
 */
export function doneCount(r, rule) {
  const done = new Set(doneValues(rule));
  return r.breakdown.reduce((n, b) => n + (b.value !== null && done.has(b.value) ? b.count : 0), 0);
}
