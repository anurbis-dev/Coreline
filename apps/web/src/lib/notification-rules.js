// Notification rules (ADR-0023) as the admin panel edits them, the pure part: which fields each kind of rule can
// use, the rule form to and from the PUT /api/notification-rules/:key body, and reading a rules file
// (templates/notification-rules.json). No DOM, no i18n: problems are codes named after translation keys.

/**
 * @typedef {"link_added" | "mention" | "watch_field"} RuleKind
 * @typedef {{ key: string, label: string, kind: RuleKind, entityType: string, field: string, notify: string[],
 *   values: unknown[] | null, enabled: boolean }} NotificationRule the server's rule (GET /api/notification-rules)
 * @typedef {{ label: string, kind: RuleKind, entityType: string, field: string, notify?: string[],
 *   values?: unknown[] | null, enabled: boolean }} RuleBody the body of PUT /api/notification-rules/:key
 * @typedef {{ key: string, type: string, builtin: boolean }} FieldLike
 * @typedef {{ key: string, fields: FieldLike[] }} TypeLike
 */

/** @type {readonly RuleKind[]} */
export const RULE_KINDS = ["link_added", "mention", "watch_field"];

/** @type {Record<RuleKind, string>} */
export const KIND_LABELS = { link_added: "notify.kind.linkAdded", mention: "notify.kind.mention", watch_field: "notify.kind.watchField" };

/** @type {Record<RuleKind, string>} */
export const KIND_HINTS = { link_added: "notify.kind.linkAddedHint", mention: "notify.kind.mentionHint", watch_field: "notify.kind.watchFieldHint" };

const LINK_TYPES = new Set(["entity", "multi_entity"]);
const TEXT_TYPES = new Set(["text", "longtext"]);
/**
 * Fields whose values a watch rule can be narrowed to by picking choices. The server compares `values` with the whole
 * new value, so a multi_enum (a list) never equals one key and is left out.
 */
const CHOICE_TYPES = new Set(["status", "enum"]);
export const RULE_KEY = /^[a-z][a-z0-9_]{0,39}$/;

/** A problem in a rule form or a rules file; `code` is a translation key. */
export class RuleFormError extends Error {
  /**
   * @param {string} code
   * @param {string} [key] the rule it is about, in a file
   */
  constructor(code, key) {
    super(key ? `${key}: ${code}` : code);
    this.code = code;
    this.key = key;
  }
}

/**
 * The fields a rule of this kind can watch, as the server's checkRule allows them; system fields are left out.
 * @template {FieldLike} F
 * @param {{ fields: F[] }} type
 * @param {RuleKind} kind
 * @returns {F[]}
 */
export function fieldsForKind(type, kind) {
  const own = type.fields.filter((f) => !f.builtin);
  if (kind === "link_added") return own.filter((f) => LINK_TYPES.has(f.type));
  if (kind === "mention") return own.filter((f) => TEXT_TYPES.has(f.type));
  return own;
}

/**
 * The link fields whose people a watch rule tells.
 * @template {FieldLike} F
 * @param {{ fields: F[] }} type
 * @returns {F[]}
 */
export function notifyFields(type) {
  return type.fields.filter((f) => !f.builtin && LINK_TYPES.has(f.type));
}

/**
 * Whether a watch rule on this field can be narrowed to some of its values.
 * @param {FieldLike | undefined} field
 */
export const hasChoices = (field) => Boolean(field && CHOICE_TYPES.has(field.type));

/**
 * The PUT body for a rule form. Settings that do not belong to the kind are dropped, so switching the kind in the
 * form never sends leftovers the server refuses.
 * @param {{ label: string, kind: RuleKind, entityType: string, field: string, notify?: string[], values?: unknown[] | null, enabled?: boolean }} form
 * @param {TypeLike | undefined} type the chosen entity type as the schema has it
 * @param {{ choices?: string[], original?: NotificationRule | null }} [context] `choices`: the keys of the watched
 *   field's choices, so values left over from another field are dropped; `original`: the rule being edited, whose
 *   values on a field without choices (set through the API, for example `[true]` on a checkbox) the form cannot show
 *   and keeps as they are
 * @returns {RuleBody}
 */
export function ruleBody(form, type, context = {}) {
  const label = form.label.trim();
  if (!label) throw new RuleFormError("notify.problem.noLabel");
  if (!RULE_KINDS.includes(form.kind)) throw new RuleFormError("notify.problem.noKind");
  if (!type || type.key !== form.entityType) throw new RuleFormError("notify.problem.noType");
  const field = fieldsForKind(type, form.kind).find((f) => f.key === form.field);
  if (!field) throw new RuleFormError("notify.problem.noField");
  const enabled = form.enabled ?? true;
  if (form.kind !== "watch_field") return { label, kind: form.kind, entityType: form.entityType, field: form.field, enabled };
  const links = new Set(notifyFields(type).map((f) => f.key));
  const notify = (form.notify ?? []).filter((k) => links.has(k));
  if (notify.length === 0) throw new RuleFormError("notify.problem.noNotify");
  const original = context.original;
  const sameField = Boolean(original && original.kind === "watch_field" && original.entityType === form.entityType && original.field === form.field);
  /** @type {unknown[] | null} */
  let values = null;
  if (hasChoices(field)) {
    const known = context.choices ? new Set(context.choices) : null;
    const chosen = (form.values ?? []).filter((v) => !known || known.has(String(v)));
    // The server does not check values against the choices: a rule saved through the API can hold values the form
    // has no box for (a label, a key from another list, null for "became empty"). They are kept as they were, or the
    // rule would quietly widen to every change.
    const unseen = sameField && known ? (original?.values ?? []).filter((v) => !known.has(String(v))) : [];
    values = unseen.length || chosen.length ? [...unseen, ...chosen] : null;
  } else if (sameField) {
    values = original?.values ?? null;
  }
  return { label, kind: form.kind, entityType: form.entityType, field: form.field, notify, values, enabled };
}

/**
 * A saved rule with one thing changed, as a PUT body: for switching it on or off without opening the form.
 * @param {NotificationRule} rule
 * @param {Partial<RuleBody>} change
 * @returns {RuleBody}
 */
export function ruleWith(rule, change) {
  const { key: _key, ...rest } = rule;
  const body = { ...rest, ...change };
  if (body.kind !== "watch_field") {
    const { notify: _n, values: _v, ...plain } = body;
    return plain;
  }
  return body;
}

/**
 * Reads a rules file, `{ "rules": { KEY: rule } }`, the format `coreline notifications import-rules` takes.
 * Each rule is checked for shape only; the server checks it against the schema when it is saved.
 * @param {string} text
 * @returns {{ key: string, body: RuleBody }[]}
 */
export function parseRulesFile(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new RuleFormError("notify.problem.notJson");
  }
  const rules = doc && typeof doc === "object" ? doc.rules : undefined;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) throw new RuleFormError("notify.problem.noRules");
  return Object.entries(rules).map(([key, r]) => {
    if (!RULE_KEY.test(key)) throw new RuleFormError("notify.problem.badKey", key);
    if (!r || typeof r !== "object" || typeof r.label !== "string" || typeof r.entityType !== "string" || typeof r.field !== "string" || !RULE_KINDS.includes(r.kind)) {
      throw new RuleFormError("notify.problem.badRule", key);
    }
    /** @type {RuleBody} */
    const body = { label: r.label, kind: r.kind, entityType: r.entityType, field: r.field, enabled: r.enabled ?? true };
    if (r.notify !== undefined) body.notify = r.notify;
    if (r.values !== undefined) body.values = r.values;
    return { key, body };
  });
}
