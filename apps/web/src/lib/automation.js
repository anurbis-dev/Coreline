// Automation rules in the admin panel (ADR-0087): the choices the rule editor offers, worked out from the schema, and
// the one-line summary of a rule in the list. Rules themselves are checked on the server; nothing here decides what
// is valid.

import { FILE_TYPES, NUMBER_TYPES } from "/shared/schema.ts";
import { t } from "../i18n/index.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ on: "create" } | { on: "update", fields?: string[] } | { on: "related", via: string, fields?: string[] }} Trigger
 * @typedef {"self" | { link: string } | { related: string, where?: any }} Target
 * @typedef {{ target: Target, set?: Record<string, any>, compute?: Record<string, any> }} Action
 * @typedef {{ projects: number[] | null, triggers: Trigger[], condition: any, actions: Action[] }} Definition
 * @typedef {{ id: number, key: string, name: string, description: string, type: string, enabled: boolean, position: number,
 *   version: number, definition: Definition, createdAt: string, updatedAt: string, broken: string | null, errors24h?: number }} Rule
 * @typedef {{ value: string, label: string, type: string }} TypedOption
 * @typedef {"value" | "today" | "now" | "me" | "copy" | "formula" | "clear"} ValueMode
 */

/** Fields a rule may not write (the server says the same, ADR-0087). */
const UNWRITABLE = new Set(["id", "created_at", "updated_at", "project", "created_by", "updated_by"]);
const LINK_TYPES = new Set(["entity", "multi_entity"]);
export const MAX_HOPS = 3;

/**
 * @param {Schema} schema
 * @param {string} key
 */
const typeOf = (schema, key) => schema.entityTypes.find((x) => x.key === key);

/**
 * The record types whose link can point at `type`, as "Tasks · Link" options with the value task.entity: the
 * related records a trigger, a condition or a target can name.
 * @param {Schema} schema
 * @param {string} type
 * @returns {TypedOption[]}
 */
export function relatedLinks(schema, type) {
  /** @type {TypedOption[]} */
  const out = [];
  for (const other of schema.entityTypes) {
    for (const f of other.fields) {
      if (!LINK_TYPES.has(f.type) || f.computed || !(f.targets ?? []).includes(type)) continue;
      out.push({ value: `${other.key}.${f.key}`, label: `${other.labelPlural} · ${f.label}`, type: other.key });
    }
  }
  return out;
}

/**
 * The records reached through single links from `type`, up to three hops: "entity:shot" → the shot of a task. A type
 * hint is written on every hop so a link to several types stays exact.
 * @param {Schema} schema
 * @param {string} type
 * @returns {TypedOption[]}
 */
export function linkPaths(schema, type) {
  /** @type {TypedOption[]} */
  const out = [];
  /** @param {string} owner @param {string} prefix @param {string} label @param {number} depth */
  const walk = (owner, prefix, label, depth) => {
    const t0 = typeOf(schema, owner);
    if (!t0 || depth > MAX_HOPS) return;
    for (const f of t0.fields) {
      if (f.type !== "entity" || f.computed) continue;
      for (const to of f.targets ?? []) {
        const target = typeOf(schema, to);
        if (!target) continue;
        const value = `${prefix}${f.key}:${to}`;
        const text = `${label}${f.label} (${target.label})`;
        out.push({ value, label: text, type: to });
        walk(to, `${value}.`, `${text} → `, depth + 1);
      }
    }
  };
  walk(type, "", "", 1);
  return out;
}

/**
 * The fields of a type an action may set: not built in, not the project, not a query field, not a file.
 * @param {EntityType | undefined} type
 * @returns {Field[]}
 */
export function writableFields(type) {
  return (type?.fields ?? []).filter((f) => !f.builtin && !UNWRITABLE.has(f.key) && !f.computed && !FILE_TYPES.has(/** @type {any} */ (f.type)) && !(/** @type {any} */ (f.settings)?.readOnly));
}

/**
 * Fields of the subject (and through single links) a value can be copied from into `into`: paths such as "due" or
 * "entity:shot.due", with a matching type.
 * @param {Schema} schema
 * @param {string} subject
 * @param {Field} into
 * @returns {{ value: string, label: string }[]}
 */
export function copySources(schema, subject, into) {
  const fits = (/** @type {Field} */ f) => !f.computed && !FILE_TYPES.has(/** @type {any} */ (f.type)) && compatible(f, into);
  const own = (typeOf(schema, subject)?.fields ?? []).filter(fits).map((f) => ({ value: f.key, label: f.label }));
  const through = linkPaths(schema, subject).flatMap((p) =>
    (typeOf(schema, p.type)?.fields ?? []).filter(fits).map((f) => ({ value: `${p.value}.${f.key}`, label: `${p.label} → ${f.label}` })),
  );
  return [...own, ...through];
}

/**
 * Whether a field's value can be copied into another (the server checks the same on save).
 * @param {Field} from
 * @param {Field} into
 */
export function compatible(from, into) {
  const text = new Set(["text", "longtext", "url", "email"]);
  if (text.has(from.type) && text.has(into.type)) return true;
  if (NUMBER_TYPES.has(/** @type {any} */ (from.type)) && NUMBER_TYPES.has(/** @type {any} */ (into.type))) return true;
  if (from.type !== into.type) return false;
  if (LINK_TYPES.has(from.type)) return (from.targets ?? []).some((x) => into.targets?.includes(x));
  if (["enum", "status", "multi_enum"].includes(from.type)) return (from.values ?? []).some((v) => into.values?.includes(v));
  return true;
}

/** Whether `add` (a shift of a copied value) applies to a field: numbers, and dates in days. */
export const takesAdd = (/** @type {Field} */ f) => NUMBER_TYPES.has(/** @type {any} */ (f.type)) || f.type === "date";

/**
 * How an action's value is written, for the editor's mode select.
 * @param {unknown} value
 * @returns {ValueMode}
 */
export function valueMode(value) {
  if (value === null) return "clear";
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && /** @type {any} */ (value)[keys[0] ?? ""] === true && ["today", "now", "me"].includes(keys[0] ?? "")) return /** @type {ValueMode} */ (keys[0]);
    if ("copy" in value) return "copy";
    if ("formula" in value) return "formula";
  }
  return "value";
}

/**
 * Field types a formula's result can be written into, by result type (the server's TARGET_TYPES_FOR_RESULT, ADR-0093
 * step 5).
 * @type {Record<string, Set<string>>}
 */
export const FORMULA_TARGETS_BY_RESULT = {
  number: new Set(["number", "percent", "currency", "duration", "timecode"]),
  text: new Set(["text", "longtext", "url", "email", "enum", "status"]),
  boolean: new Set(["checkbox"]),
  date: new Set(["date"]),
  datetime: new Set(["datetime"]),
};

/** Field types some formula can be written into. */
export const FORMULA_TARGETS = new Set(Object.values(FORMULA_TARGETS_BY_RESULT).flatMap((x) => [...x]));

/**
 * The error for a formula whose result type the target field cannot take, over the whole formula, as the server
 * reports it; null when it fits.
 * @param {string} source
 * @param {string} resultType
 * @param {Field} field
 */
export function formulaTargetError(source, resultType, field) {
  if (FORMULA_TARGETS_BY_RESULT[resultType]?.has(field.type)) return null;
  return { at: 0, length: source.length, code: "formula.error.targetType", params: { result: resultType, type: field.type } };
}

/**
 * The errors a formula value shows in the rule editor (ADR-0093, step 5): the server's from the last save while the
 * formula is the one saved (choice keys, finance, anything the browser does not check), else the browser check's, else
 * the target type's.
 * @param {string} source
 * @param {import("./formula-editor.js").BrowserCheck} check the browser check of `source`
 * @param {Field} field the field the formula is written into
 * @param {{ source: string, list: FormulaProblem[] } | undefined} saved
 * @returns {{ at: number, length: number, code: string, params?: Record<string, unknown> }[]}
 */
export function ruleFormulaProblems(source, check, field, saved) {
  if (saved && saved.source === source) return saved.list.map((p) => p.formula);
  if (!check.ok) return check.errors;
  const target = formulaTargetError(source, check.resultType, field);
  return target ? [target] : [];
}

/**
 * The value at a JSON pointer ("/actions/0/set/n/formula") in a definition; undefined when it is not there.
 * @param {unknown} root
 * @param {string} pointer
 */
export function atPointer(root, pointer) {
  let node = root;
  for (const part of pointer.split("/").slice(1)) {
    if (!node || typeof node !== "object") return undefined;
    node = /** @type {Record<string, unknown>} */ (node)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return node;
}

/**
 * The modes a field offers: "Me" only for links to people, "Today" for dates, "Now" for date-times.
 * @param {Field} f
 * @returns {ValueMode[]}
 */
export function valueModes(f) {
  /** @type {ValueMode[]} */
  const modes = ["value"];
  if (f.type === "date") modes.push("today");
  if (f.type === "datetime") modes.push("now");
  if ((f.targets ?? []).includes("person")) modes.push("me");
  modes.push("copy");
  if (FORMULA_TARGETS.has(f.type)) modes.push("formula");
  modes.push("clear");
  return modes;
}

/**
 * A value for a newly chosen mode.
 * @param {ValueMode} mode
 * @param {string} [copyFrom]
 */
export function valueFor(mode, copyFrom = "") {
  if (mode === "clear") return null;
  if (mode === "copy") return { copy: copyFrom };
  if (mode === "formula") return { formula: copyFrom };
  if (mode === "value") return "";
  return { [mode]: true };
}

/**
 * @typedef {{ at: string, message: string, formula: { at: number, length: number, code: string, params: Record<string, string | number> } }} FormulaProblem
 */

/**
 * The formula errors of a refused rule (ADR-0093, step 5): the server's problems that carry a place in a formula.
 * @param {unknown} errors `error.details.errors` of a 400
 * @returns {FormulaProblem[]}
 */
export function formulaErrors(errors) {
  if (!Array.isArray(errors)) return [];
  return errors.filter((e) => e && typeof e.at === "string" && e.formula && typeof e.formula.at === "number" && typeof e.formula.code === "string");
}

/** An empty rule definition: on change, no condition, one action on the record itself. */
export function emptyDefinition() {
  return /** @type {Definition} */ ({ projects: null, triggers: [{ on: "update" }], condition: null, actions: [{ target: "self", set: {} }] });
}

/**
 * A rule key made from its name: "Shot final when tasks are" → "shot_final_when_tasks_are".
 * @param {string} name
 */
export function keyFromName(name) {
  const key = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "")
    .slice(0, 40)
    .replace(/_+$/, "");
  return key;
}

/**
 * @param {Schema} schema
 * @param {string} type
 * @param {string} key
 */
const fieldLabel = (schema, type, key) => typeOf(schema, type)?.fields.find((f) => f.key === key)?.label ?? key;

/**
 * @param {Schema} schema
 * @param {string} via such as task.entity
 */
const relatedLabel = (schema, via) => {
  const [type = "", link = ""] = via.split(".");
  const other = typeOf(schema, type);
  return other ? `${other.labelPlural} (${fieldLabel(schema, type, link)})` : via;
};

/**
 * "When a task's status changes" for one trigger.
 * @param {Schema} schema
 * @param {string} type
 * @param {Trigger} trigger
 */
export function triggerText(schema, type, trigger) {
  const label = typeOf(schema, type)?.label ?? type;
  const fields = (/** @type {string} */ owner, /** @type {string[] | undefined} */ keys) => (keys?.length ? keys.map((k) => fieldLabel(schema, owner, k)).join(", ") : "");
  if (trigger.on === "create") return t("automation.whenCreated", { type: label });
  if (trigger.on === "update") return trigger.fields?.length ? t("automation.whenFieldsChange", { type: label, fields: fields(type, trigger.fields) }) : t("automation.whenChanged", { type: label });
  const owner = trigger.via.split(".")[0] ?? "";
  return trigger.fields?.length
    ? t("automation.whenRelatedFieldsChange", { related: relatedLabel(schema, trigger.via), fields: fields(owner, trigger.fields) })
    : t("automation.whenRelatedChange", { related: relatedLabel(schema, trigger.via) });
}

/**
 * "This record", "Link (Shot)", "Tasks (Link)" for an action's target.
 * @param {Schema} schema
 * @param {string} type
 * @param {Target} target
 */
export function targetText(schema, type, target) {
  if (target === "self") return t("automation.targetSelf");
  if ("link" in target) return linkPaths(schema, type).find((p) => p.value === target.link)?.label ?? target.link;
  return relatedLabel(schema, target.related);
}

/**
 * The type an action's target writes to (null when the path or link is unknown).
 * @param {Schema} schema
 * @param {string} type
 * @param {Target} target
 */
export function targetType(schema, type, target) {
  if (target === "self") return type;
  if ("link" in target) return linkPaths(schema, type).find((p) => p.value === target.link)?.type ?? null;
  const owner = target.related.split(".")[0] ?? "";
  return typeOf(schema, owner) ? owner : null;
}

/**
 * "When a task's status changes → if a condition holds → set Status on This record" for the rules list.
 * @param {Schema} schema
 * @param {Rule} rule
 */
export function ruleSummary(schema, rule) {
  const d = rule.definition;
  const when = d.triggers.map((tr) => triggerText(schema, rule.type, tr)).join(t("automation.or"));
  const parts = [when];
  if (d.condition) parts.push(t("automation.ifCondition"));
  for (const a of d.actions) {
    const to = targetType(schema, rule.type, a.target) ?? "";
    const keys = [...Object.keys(a.set ?? {}), ...Object.keys(a.compute ?? {})];
    parts.push(t("automation.setOn", { fields: keys.map((k) => fieldLabel(schema, to, k)).join(", "), target: targetText(schema, rule.type, a.target) }));
  }
  return parts.join(" → ");
}

/**
 * Moves a rule up or down the order: the keys in their new order, or null when it cannot move that way.
 * @param {string[]} keys
 * @param {string} key
 * @param {-1 | 1} by
 */
export function moved(keys, key, by) {
  const i = keys.indexOf(key);
  const j = i + by;
  if (i < 0 || j < 0 || j >= keys.length) return null;
  const next = [...keys];
  [next[i], next[j]] = [/** @type {string} */ (next[j]), /** @type {string} */ (next[i])];
  return next;
}

/**
 * Whether the structured editor can show every part of a definition; one it cannot is edited as JSON (nothing is
 * dropped from a rule the editor does not fully draw).
 * @param {Definition} d
 */
export function editableAsForm(d) {
  if (!d || typeof d !== "object" || !Array.isArray(d.triggers) || !Array.isArray(d.actions)) return false;
  if (d.projects != null && !Array.isArray(d.projects)) return false;
  const isObject = (/** @type {unknown} */ v) => !!v && typeof v === "object" && !Array.isArray(v);
  for (const tr of d.triggers) {
    if (!isObject(tr) || !["create", "update", "related"].includes(tr.on)) return false;
    if (tr.on === "related" && typeof tr.via !== "string") return false;
    if ("fields" in tr && tr.fields !== undefined && !Array.isArray(tr.fields)) return false;
  }
  for (const a of d.actions) {
    if (!isObject(a)) return false;
    const target = a.target;
    if (target !== "self" && !(isObject(target) && (typeof (/** @type {any} */ (target).link) === "string" || typeof (/** @type {any} */ (target).related) === "string"))) return false;
    if (a.set !== undefined && !isObject(a.set)) return false;
    if (a.compute !== undefined && !isObject(a.compute)) return false;
    for (const change of Object.values(a.compute ?? {})) if (!isObject(change) || !("add" in change)) return false;
  }
  return true;
}

/**
 * An operator's label key: "is_not" → "filter.op.isNot" (the filter builder's keys).
 * @param {string} op
 */
export const opKey = (op) => `filter.op.${op.replace(/_([a-z])/g, (_, c) => c.toUpperCase())}`;

/**
 * A condition as a sentence for the editor: "Status is none of Final, Omitted and All match of Tasks (Link): Status
 * is any of Final". `choices` gives a choice field's labels (the schema module's `choicesOf`).
 * @param {Schema} schema
 * @param {string} type
 * @param {any} filter
 * @param {(field: Field) => { key: string, label?: string }[]} choices
 * @returns {string}
 */
export function conditionText(schema, type, filter, choices) {
  /** @param {any} node @param {string} owner @param {boolean} nested @returns {string} */
  const walk = (node, owner, nested) => {
    if (!node || typeof node !== "object") return "";
    for (const key of ["and", "or"]) {
      if (Array.isArray(node[key])) {
        const text = node[key].map((/** @type {any} */ n) => walk(n, owner, true)).filter(Boolean).join(key === "and" ? t("automation.and") : t("automation.or"));
        return nested && node[key].length > 1 ? `(${text})` : text;
      }
    }
    if ("not" in node) return `${t("automation.not")} (${walk(node.not, owner, false)})`;
    if ("related" in node) {
      const via = String(node.related);
      const where = node.where ? walk(node.where, via.split(".")[0] ?? "", false) : "";
      const how = node.count ? `${t("filter.related.count")} ${t(opKey(node.count.op))} ${node.count.value}` : t(`filter.related.${node.match ?? "any"}`);
      return `${how} · ${relatedLabel(schema, via)}${where ? `: ${where}` : ""}`;
    }
    if ("field" in node) {
      const segments = String(node.field).split(".");
      let at = owner;
      /** @type {Field | undefined} */
      let field;
      const labels = [];
      for (const segment of segments) {
        const [key = "", hint] = segment.split(":");
        field = typeOf(schema, at)?.fields.find((f) => f.key === key);
        labels.push(field?.label ?? key);
        at = hint ?? field?.targets?.[0] ?? at;
      }
      const op = t(opKey(String(node.op)));
      if (node.value === undefined || node.op === "is_null" || node.op === "is_not_null") return `${labels.join(" → ")} ${op}`;
      return `${labels.join(" → ")} ${op} ${valueText(node.value, field ? choices(field) : [])}`;
    }
    return JSON.stringify(node);
  };
  return walk(filter, type, false);
}

/**
 * @param {unknown} value
 * @param {{ key: string, label?: string }[]} choices
 * @returns {string}
 */
function valueText(value, choices) {
  if (Array.isArray(value)) return value.map((v) => valueText(v, choices)).join(", ");
  if (value && typeof value === "object") {
    const v = /** @type {Record<string, unknown>} */ (value);
    if (v.me === true) return t("filter.me");
    if (typeof v.n === "number" && typeof v.unit === "string") return `${v.n} ${v.unit}`;
    if (typeof v.type === "string" && typeof v.id === "number") return `${v.type} ${v.id}`;
    return JSON.stringify(value);
  }
  if (typeof value === "string") return choices.find((c) => c.key === value)?.label ?? value;
  return String(value);
}

/**
 * Who made a journaled change: "Ann", or "rule Shot final, on behalf of Ann" for a rule's change (the rule named to
 * administrators only; others read "automation, on behalf of Ann", ADR-0087).
 * @param {string} who the actor's name, or the label for a change by the server
 * @param {{ rule: { key: string, name: string } | null } | null | undefined} automation
 */
export function byLabel(who, automation) {
  if (!automation) return who;
  return automation.rule ? t("automation.byRule", { rule: automation.rule.name, who }) : t("automation.byAutomation", { who });
}
