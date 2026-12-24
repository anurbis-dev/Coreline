// Status rollup rules in the admin panel (ADR-0058, ADR-0063), the pure part: which linked records a status or choice
// field can roll up from, and the rule an editor's rows make. The server checks the rule again when it is saved.

/**
 * @typedef {{ all?: string[], any?: string[], then: string }} RollupStep
 * @typedef {{ type: string, via: string, field: string, rules: RollupStep[], else?: string | null, auto?: boolean }} RollupRule
 * @typedef {{ key: string, type: string, label: string, targets?: string[], computed?: boolean, settings?: { targets?: string[] } }} RField
 * @typedef {{ key: string, label: string, labelPlural?: string, fields: RField[] }} RType
 * @typedef {{ mode: "all" | "any", values: string[], then: string }} RuleRow
 */

/** Rules a field may have, as the server allows. */
export const MAX_RULES = 20;
/** Values one rule may look for, as the server allows. */
export const MAX_VALUES = 50;

/** @param {RField} f */
const targetsOf = (f) => f.targets ?? f.settings?.targets ?? [];

/**
 * The links a field of `parentType` can roll up through: every entity or multi-entity field of another type that
 * targets `parentType`, with that type's status and choice fields.
 * @param {RType[]} types
 * @param {string} parentType
 * @returns {{ type: RType, via: RField, fields: RField[] }[]}
 */
export function rollupSources(types, parentType) {
  /** @type {{ type: RType, via: RField, fields: RField[] }[]} */
  const out = [];
  for (const type of types) {
    const fields = type.fields.filter((f) => f.type === "status" || f.type === "enum");
    if (!fields.length) continue;
    for (const via of type.fields) if ((via.type === "entity" || via.type === "multi_entity") && !via.computed && targetsOf(via).includes(parentType)) out.push({ type, via, fields });
  }
  return out;
}

/**
 * The value a stored setting holds, when it has the shape of a rule.
 * @param {unknown} v
 * @returns {RollupRule | null}
 */
export function storedRule(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = /** @type {Record<string, unknown>} */ (v);
  if (typeof o.type !== "string" || typeof o.via !== "string" || typeof o.field !== "string" || !Array.isArray(o.rules)) return null;
  return /** @type {RollupRule} */ (o);
}

/**
 * Editor rows of a stored rule.
 * @param {RollupRule | null} rule
 * @returns {RuleRow[]}
 */
export function rowsOf(rule) {
  return (rule?.rules ?? []).map((r) => (r.all ? { mode: "all", values: [...r.all], then: r.then } : { mode: "any", values: [...(r.any ?? [])], then: r.then }));
}

/**
 * The rule from the editor, or a problem as a string key (i18n).
 * @param {{ type: string, via: string, field: string, rows: RuleRow[], else: string, auto: boolean }} form
 * @returns {{ ok: true, rule: RollupRule } | { ok: false, error: string }}
 */
export function ruleFrom(form) {
  if (!form.type || !form.via || !form.field) return { ok: false, error: "rollup.needSource" };
  if (form.rows.length > MAX_RULES) return { ok: false, error: "rollup.tooMany" };
  /** @type {RollupStep[]} */
  const rules = [];
  for (const row of form.rows) {
    if (!row.values.length) return { ok: false, error: "rollup.needValues" };
    if (row.values.length > MAX_VALUES) return { ok: false, error: "rollup.tooManyValues" };
    if (!row.then) return { ok: false, error: "rollup.needThen" };
    rules.push(row.mode === "all" ? { all: row.values, then: row.then } : { any: row.values, then: row.then });
  }
  if (!rules.length && !form.else) return { ok: false, error: "rollup.needRule" };
  return { ok: true, rule: { type: form.type, via: form.via, field: form.field, rules, ...(form.else ? { else: form.else } : {}), auto: form.auto } };
}

/**
 * Whether two rules say the same, so an unchanged one is not sent (and checked) again.
 * @param {RollupRule | null} a
 * @param {RollupRule | null} b
 */
export function sameRule(a, b) {
  const norm = (/** @type {RollupRule | null} */ r) => (r ? JSON.stringify([r.type, r.via, r.field, r.rules.map((x) => [x.all ?? null, x.any ?? null, x.then]), r.else ?? null, r.auto ?? false]) : "null");
  return norm(a) === norm(b);
}
