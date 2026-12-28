// Notification rules (ADR-0023) as the admin panel edits them, the pure part: which fields each kind of rule can
// use, the rule form to and from the PUT /api/notification-rules/:key body, and reading a rules file
// (templates/notification-rules.json). No DOM, no i18n: problems are codes named after translation keys.
// Recipient paths and groups (ADR-0109): watch_field and created rules tell the people at paths through links and
// the members of groups.

import { MAX_RECIPIENT_HOPS, parseRecipientPath, recipientPathOptions } from "/shared/recipient-path.ts";

/**
 * @typedef {"link_added" | "mention" | "watch_field" | "created"} RuleKind
 * @typedef {{ key: string, label: string, kind: RuleKind, entityType: string, field: string | null, notify: string[],
 *   notifyGroups?: string[], values: unknown[] | null, enabled: boolean }} NotificationRule the server's rule (GET /api/notification-rules)
 * @typedef {{ label: string, kind: RuleKind, entityType: string, field?: string, notify?: string[], notifyGroups?: string[],
 *   values?: unknown[] | null, enabled: boolean }} RuleBody the body of PUT /api/notification-rules/:key
 * @typedef {{ key: string, type: string, builtin: boolean, label?: string, targets?: string[], computed?: boolean }} FieldLike
 * @typedef {{ key: string, fields: FieldLike[], label?: string, labelPlural?: string }} TypeLike
 * @typedef {{ segment: string, dir: "out" | "in", field: string, to: string, final: boolean, label: string }} PathOption
 */

/** @type {readonly RuleKind[]} */
export const RULE_KINDS = ["link_added", "mention", "watch_field", "created"];

/** @type {Record<RuleKind, string>} */
export const KIND_LABELS = { link_added: "notify.kind.linkAdded", mention: "notify.kind.mention", watch_field: "notify.kind.watchField", created: "notify.kind.created" };

/** @type {Record<RuleKind, string>} */
export const KIND_HINTS = { link_added: "notify.kind.linkAddedHint", mention: "notify.kind.mentionHint", watch_field: "notify.kind.watchFieldHint", created: "notify.kind.createdHint" };

/** Kinds that tell people at paths and in groups (ADR-0109). */
export const RECIPIENT_KINDS = new Set(["watch_field", "created"]);
/** @param {RuleKind} kind */
export const hasRecipients = (kind) => RECIPIENT_KINDS.has(kind);
export { MAX_RECIPIENT_HOPS };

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
  if (kind === "created") return [];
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
 * The schema in the shape the shared path parser reads (`packages/shared/src/schema.ts`).
 * @param {TypeLike[]} types
 * @returns {import("/shared/schema.ts").Schema}
 */
export function pathSchema(types) {
  /** @type {Record<string, import("/shared/schema.ts").EntityTypeDef>} */
  const out = {};
  for (const t of types) {
    out[t.key] = {
      key: t.key,
      fields: t.fields.map((f) => ({ key: f.key, type: /** @type {import("/shared/schema.ts").FieldType} */ (f.type), ...(f.targets ? { targets: f.targets } : {}), ...(f.computed ? { computed: true } : {}) })),
    };
  }
  return out;
}

/**
 * The segments a path can take next from records of `type`, with labels: "About (Tasks)" forward, "Tasks by Entity"
 * reverse (the records of another type linking here).
 * @param {TypeLike[]} types
 * @param {string} type
 * @returns {PathOption[]}
 */
export function pathOptions(types, type) {
  const byKey = new Map(types.map((t) => [t.key, t]));
  const fieldLabel = (/** @type {string} */ owner, /** @type {string} */ key) => byKey.get(owner)?.fields.find((f) => f.key === key)?.label ?? key;
  const typeLabel = (/** @type {string} */ key) => byKey.get(key)?.labelPlural ?? key;
  const builtin = (/** @type {string} */ owner, /** @type {string} */ key) => Boolean(byKey.get(owner)?.fields.find((f) => f.key === key)?.builtin);
  // System links (project) are left out, as for notifyFields: they never lead to the people of a record.
  return recipientPathOptions(pathSchema(types), type)
    .filter((o) => !builtin(o.dir === "in" ? o.to : type, o.field))
    .map((o) => ({
    ...o,
    label: o.dir === "in" ? `${typeLabel(o.to)} ← ${fieldLabel(o.to, o.field)}` : o.to && o.segment.includes(":") ? `${fieldLabel(type, o.field)} (${typeLabel(o.to)})` : fieldLabel(type, o.field),
  }));
}

/**
 * A path as people read it: "About (Tasks) › Assignees", "Entity (Shots) › Tasks ← Entity › Assignees"; the path
 * itself when it no longer parses.
 * @param {TypeLike[]} types
 * @param {string} root
 * @param {string} path
 */
export function pathLabel(types, root, path) {
  const parsed = parseRecipientPath(pathSchema(types), root, path);
  if (!parsed.ok) return path;
  const segments = path.split(".");
  /** @type {string[]} */
  const parts = [];
  let type = root;
  for (const [i, segment] of segments.entries()) {
    const option = pathOptions(types, type).find((o) => o.segment === segment);
    parts.push(option?.label ?? segment);
    type = parsed.value.hops[i]?.to ?? type;
  }
  return parts.join(" › ");
}

/**
 * Whether a path is valid from records of `root` (as the server checks it).
 * @param {TypeLike[]} types
 * @param {string} root
 * @param {string} path
 */
export const isPath = (types, root, path) => parseRecipientPath(pathSchema(types), root, path).ok;

/**
 * Whether a watch rule on this field can be narrowed to some of its values.
 * @param {FieldLike | undefined} field
 */
export const hasChoices = (field) => Boolean(field && CHOICE_TYPES.has(field.type));

/**
 * The PUT body for a rule form. Settings that do not belong to the kind are dropped, so switching the kind in the
 * form never sends leftovers the server refuses.
 * @param {{ label: string, kind: RuleKind, entityType: string, field: string, notify?: string[], notifyGroups?: string[], values?: unknown[] | null, enabled?: boolean }} form
 * @param {TypeLike | undefined} type the chosen entity type as the schema has it
 * @param {{ choices?: string[], original?: NotificationRule | null, types?: TypeLike[], groups?: string[] }} [context] `choices`: the keys of the watched
 *   field's choices, so values left over from another field are dropped; `original`: the rule being edited, whose
 *   values on a field without choices (set through the API, for example `[true]` on a checkbox) the form cannot show
 *   and keeps as they are; `types`: every type, for checking paths through links; `groups`: the studio's group keys
 * @returns {RuleBody}
 */
export function ruleBody(form, type, context = {}) {
  const label = form.label.trim();
  if (!label) throw new RuleFormError("notify.problem.noLabel");
  if (!RULE_KINDS.includes(form.kind)) throw new RuleFormError("notify.problem.noKind");
  if (!type || type.key !== form.entityType) throw new RuleFormError("notify.problem.noType");
  const enabled = form.enabled ?? true;
  const field = form.kind === "created" ? undefined : fieldsForKind(type, form.kind).find((f) => f.key === form.field);
  if (form.kind !== "created" && !field) throw new RuleFormError("notify.problem.noField");
  if (!hasRecipients(form.kind)) return { label, kind: form.kind, entityType: form.entityType, field: form.field, enabled };
  // Paths through links (ADR-0109) are checked against every type; a plain link field of the record needs only its own.
  const types = context.types ?? [type];
  const notify = [...new Set(form.notify ?? [])].filter((p) => isPath(types, form.entityType, p));
  const known = context.groups ? new Set(context.groups) : null;
  const notifyGroups = [...new Set(form.notifyGroups ?? [])].filter((g) => !known || known.has(g));
  if (notify.length === 0 && notifyGroups.length === 0) throw new RuleFormError("notify.problem.noNotify");
  if (form.kind === "created") return { label, kind: form.kind, entityType: form.entityType, notify, notifyGroups, enabled };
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
  return { label, kind: form.kind, entityType: form.entityType, field: form.field, notify, notifyGroups, values, enabled };
}

/**
 * A saved rule with one thing changed, as a PUT body: for switching it on or off without opening the form.
 * @param {NotificationRule} rule
 * @param {Partial<RuleBody>} change
 * @returns {RuleBody}
 */
export function ruleWith(rule, change) {
  const { key: _key, ...rest } = rule;
  const body = { ...rest, notifyGroups: rule.notifyGroups ?? [], ...change };
  if (!hasRecipients(body.kind)) {
    const { notify: _n, values: _v, notifyGroups: _g, ...plain } = body;
    return { ...plain, field: plain.field ?? "" };
  }
  if (body.kind === "created") {
    const { field: _f, values: _v, ...created } = body;
    return created;
  }
  return { ...body, field: body.field ?? "" };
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
    if (
      !r ||
      typeof r !== "object" ||
      typeof r.label !== "string" ||
      typeof r.entityType !== "string" ||
      !RULE_KINDS.includes(r.kind) ||
      (r.kind === "created" ? r.field !== undefined && r.field !== null : typeof r.field !== "string")
    ) {
      throw new RuleFormError("notify.problem.badRule", key);
    }
    /** @type {RuleBody} */
    const body = { label: r.label, kind: r.kind, entityType: r.entityType, ...(r.kind === "created" ? {} : { field: r.field }), enabled: r.enabled ?? true };
    if (r.notify !== undefined) body.notify = r.notify;
    if (r.notifyGroups !== undefined) body.notifyGroups = r.notifyGroups;
    if (r.values !== undefined) body.values = r.values;
    return { key, body };
  });
}
