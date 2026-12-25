// What a client sees (ADR-0098): which records can be shared with client groups (containers), which records their list
// field shares along (items), and which fields of each a client reads. Schema keys are data, never code (rule 1).

import { PROJECT_TYPE, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";

export { checkSharingShape, DEFAULT_CLIENT_SHARING, type ClientSharing } from "./sharing-setting.ts";
import type { ClientSharing } from "./sharing-setting.ts";

export interface ResolvedContainer {
  type: string;
  /** The ordered list field whose records are shared along. */
  items: string;
  itemType: string;
  /** The stored checkbox that puts a container on the client site for its project's client groups. */
  flag: string;
  fields: ReadonlySet<string>;
}

/** A decision field that resolved (ADR-0099), with the labels of its two values. */
export interface ResolvedDecision {
  field: string;
  label: string;
  approve: string;
  changes: string;
  labels: { approve: string; changes: string };
}

/** Client notes that resolved against the schema (ADR-0099). */
export interface ResolvedNotes {
  type: string;
  anchor: string;
  body: string;
  subject: string | null;
  replyTo: string | null;
  audience: string;
  client: string;
  /** The file field drawings are stored in (slice 4b), null when off or when it does not resolve. */
  attachment: string | null;
}

/** The setting resolved against a schema; anything that no longer qualifies is left out, never widened. */
export interface ResolvedSharing {
  containers: ReadonlyMap<string, ResolvedContainer>;
  items: ReadonlyMap<string, ReadonlySet<string>>;
  /** Per item type, the field a client's decision writes; missing when none resolved. */
  decisions: ReadonlyMap<string, ResolvedDecision>;
  /** Client notes, null when off or when the schema does not have what they need. */
  notes: ResolvedNotes | null;
  project: ReadonlySet<string>;
  /** What was left out, for administrators. */
  problems: string[];
}

/**
 * Whether a client may read a field: stored data only. A link names records outside the share, and a query or formula
 * field (or a finance one) could read hidden data (ADR-0098). Built-ins are always readable and never listed.
 */
export function clientReadable(f: FieldMeta): boolean {
  if (f.builtin) return false;
  if (f.storage.kind !== "json" && f.storage.kind !== "column") return false;
  // A finance field (ADR-0088); not imported from permissions.ts, which reads settings, which read this module.
  if (f.def.computed || f.settings.finance === true) return false;
  return f.def.type !== "entity" && f.def.type !== "multi_entity";
}

export function resolveSharing(schema: LoadedSchema, config: ClientSharing): ResolvedSharing {
  const problems: string[] = [];
  const fieldsOf = (typeKey: string, keys: string[]): Set<string> => {
    const type = schema.types.get(typeKey)!;
    const out = new Set<string>();
    for (const k of keys) {
      const f = type.fields.get(k);
      if (!f) problems.push(`${typeKey}.${k}: no such field`);
      else if (!clientReadable(f)) problems.push(`${typeKey}.${k}: a ${f.def.type} field of this kind is never shown to clients`);
      else out.add(k);
    }
    return out;
  };
  const items = new Map<string, Set<string>>();
  for (const [t, x] of Object.entries(config.items)) {
    const type = schema.types.get(t);
    if (!type || !type.projectScoped) {
      problems.push(`items.${t}: no project entity type "${t}"`);
      continue;
    }
    items.set(t, fieldsOf(t, x.fields));
  }
  const containers = new Map<string, ResolvedContainer>();
  for (const c of config.containers) {
    const type = schema.types.get(c.type);
    if (!type || !type.projectScoped) {
      problems.push(`containers: no project entity type "${c.type}"`);
      continue;
    }
    if (containers.has(c.type)) {
      problems.push(`containers: "${c.type}" is listed twice; the first counts`);
      continue;
    }
    const list = type.fields.get(c.items);
    const targets = list?.def.targets ?? [];
    if (!list || list.def.type !== "multi_entity" || list.def.computed || targets.length !== 1) {
      problems.push(`${c.type}.${c.items}: not a stored list of links to one type`);
      continue;
    }
    if (!items.has(targets[0]!)) {
      problems.push(`${c.type}.${c.items}: its type "${targets[0]}" is not listed in items`);
      continue;
    }
    // The flag is ordinary data (a grid cell, bulk edit, automation, CLI): it must be stored, so a value is what a
    // studio user set, never derived from data they cannot see.
    const flag = type.fields.get(c.flag);
    if (!flag || flag.builtin || flag.def.type !== "checkbox" || flag.def.computed || (flag.storage.kind !== "json" && flag.storage.kind !== "column")) {
      problems.push(`${c.type}.${c.flag}: not a stored checkbox field`);
      continue;
    }
    containers.set(c.type, { type: c.type, items: c.items, itemType: targets[0]!, flag: c.flag, fields: fieldsOf(c.type, c.fields) });
  }
  const project = schema.types.has(PROJECT_TYPE) ? fieldsOf(PROJECT_TYPE, config.project.fields) : new Set<string>();
  const decisions = new Map<string, ResolvedDecision>();
  for (const [t, x] of Object.entries(config.items)) {
    if (!x.decision || !items.has(t)) continue;
    // A client never writes what puts a record on its own site.
    if (containers.get(t)?.flag === x.decision.field) {
      problems.push(`items.${t}.decision: "${x.decision.field}" is the client site flag of ${t}`);
      continue;
    }
    const d = resolveDecision(schema, t, x.decision, problems);
    if (d) decisions.set(t, d);
  }
  const notes = config.notes ? resolveNotes(schema, config.notes, [...items.keys()], problems) : null;
  return { containers, items, decisions, notes, project, problems };
}

/** The label of a choice of an enum or status field, else its key. */
export function choiceLabel(schema: LoadedSchema, f: FieldMeta, key: string): string {
  if (f.def.type === "status") return schema.statusLists.get(String(f.settings.statusList))?.statuses.find((s) => s.key === key)?.label ?? key;
  const values = Array.isArray(f.settings.values) ? (f.settings.values as Array<{ key: string; label?: string }>) : [];
  return values.find((v) => v.key === key)?.label ?? key;
}

function resolveDecision(schema: LoadedSchema, typeKey: string, d: { field: string; approve: string; changes: string }, problems: string[]): ResolvedDecision | null {
  const f = schema.types.get(typeKey)!.fields.get(d.field);
  const where = `items.${typeKey}.decision`;
  if (!f) return void problems.push(`${where}: no field "${d.field}" on ${typeKey}`), null;
  // A stored single choice only: the decision is a value of the field, so studio rules react to it (ADR-0087).
  if ((f.def.type !== "enum" && f.def.type !== "status") || f.builtin || f.def.computed || f.storage.kind === "query" || f.storage.kind === "formula") {
    return void problems.push(`${where}: "${d.field}" is not a stored enum or status field`), null;
  }
  const values = f.def.values ?? [];
  for (const v of [d.approve, d.changes]) if (!values.includes(v)) return void problems.push(`${where}: "${v}" is not a value of ${typeKey}.${d.field}`), null;
  return { field: d.field, label: f.label, approve: d.approve, changes: d.changes, labels: { approve: choiceLabel(schema, f, d.approve), changes: choiceLabel(schema, f, d.changes) } };
}

function resolveNotes(schema: LoadedSchema, n: NonNullable<ClientSharing["notes"]>, itemTypes: string[], problems: string[]): ResolvedNotes | null {
  const type = schema.types.get(n.type);
  if (!type || !type.projectScoped) return void problems.push(`notes: no project entity type "${n.type}"`), null;
  const stored = (key: string, kinds: string[]) => {
    const f = type.fields.get(key);
    return !!f && !f.builtin && !f.def.computed && (f.storage.kind === "json" || f.storage.kind === "column") && kinds.includes(f.def.type);
  };
  const anchor = type.fields.get(n.anchor);
  if (!anchor || anchor.def.type !== "entity" || anchor.def.computed || !itemTypes.every((t) => anchor.def.targets?.includes(t))) {
    return void problems.push(`notes.anchor: "${n.anchor}" is not a link of ${n.type} to every item type`), null;
  }
  if (!stored(n.body, ["text", "longtext"])) return void problems.push(`notes.body: "${n.body}" is not a text field of ${n.type}`), null;
  if (n.subject !== null && !stored(n.subject, ["text"])) return void problems.push(`notes.subject: "${n.subject}" is not a text field of ${n.type}`), null;
  if (n.replyTo !== null) {
    const r = type.fields.get(n.replyTo);
    if (!r || r.def.type !== "entity" || r.def.computed || !r.def.targets?.includes(n.type)) return void problems.push(`notes.replyTo: "${n.replyTo}" is not a link of ${n.type} to itself`), null;
  }
  if (!stored(n.audience, ["enum"]) || !type.fields.get(n.audience)!.def.values?.includes(n.client)) {
    return void problems.push(`notes.audience: "${n.audience}" is not an enum field of ${n.type} with the value "${n.client}"`), null;
  }
  let attachment: string | null = null;
  if (n.attachment) {
    // A stored file or image field (a picture is an image, so either takes it).
    if (stored(n.attachment, ["file", "image"])) attachment = n.attachment;
    else problems.push(`notes.attachment: "${n.attachment}" is not a file field of ${n.type}; clients cannot attach drawings`);
  }
  return { type: n.type, anchor: n.anchor, body: n.body, subject: n.subject, replyTo: n.replyTo, audience: n.audience, client: n.client, attachment };
}
