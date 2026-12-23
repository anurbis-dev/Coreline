// Activity feed rules (ADR-0079): which events an entity type's feed shows, per type, with per-project overrides.
// The rules are a setting (`activity.feeds`); the feed turns them into SQL so a page holds only events that show.

import type { EntityTypeMeta, LoadedSchema } from "../meta/meta.ts";
import { thumbnailSources } from "../meta/thumbnail.ts";

/** What a feed shows of one kind of record: its own events, or those of a related type. */
export interface FeedPart {
  /** Created, deleted, restored, purged. */
  lifecycle?: boolean;
  /** Changes of status fields. */
  statuses?: boolean;
  /** Other field changes shown: every field but noise, or the listed ones. */
  fields?: "all" | string[];
  /** Changes another change caused (events with source `cascade`: tasks a Gantt move shifted). */
  cascades?: boolean;
}

export interface FeedRule extends FeedPart {
  /** The record's notes, and events of note records about it. */
  notes?: boolean;
  /** Events of related records (ADR-0062) per type; "*" for every type not listed; unlisted types are hidden. */
  related?: Record<string, FeedPart>;
}

export interface FeedSetting {
  types: Record<string, FeedRule>;
  projects: Record<string, Record<string, FeedRule>>;
}

export const EMPTY_FEEDS: FeedSetting = { types: {}, projects: {} };

/** A type without a rule: its own changes but noise, and the lifecycle and statuses of records under it. */
export const DEFAULT_RULE: Readonly<FeedRule> = Object.freeze({
  notes: true,
  lifecycle: true,
  statuses: true,
  fields: "all",
  cascades: false,
  related: { "*": { lifecycle: true, statuses: true, fields: [], cascades: false } },
});

/** The kinds a reader's quick filter can show (ADR-0079): all three by default. */
export const SHOW_KINDS = ["notes", "statuses", "changes"] as const;
export type ShowKind = (typeof SHOW_KINDS)[number];

export const LIFECYCLE_OPS = ["create", "delete", "restore", "purge"] as const;

const MAX_FIELDS = 200;
const MAX_RELATED = 100;
const MAX_PROJECTS = 10_000;
const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
const PART_KEYS = new Set(["lifecycle", "statuses", "fields", "cascades"]);
const RULE_KEYS = new Set([...PART_KEYS, "notes", "related"]);

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const optBool = (v: unknown) => v === undefined || typeof v === "boolean";

function isPart(v: unknown, keys: ReadonlySet<string> = PART_KEYS): boolean {
  if (!isObj(v) || !Object.keys(v).every((k) => keys.has(k))) return false;
  if (!optBool(v.lifecycle) || !optBool(v.statuses) || !optBool(v.cascades)) return false;
  const f = v.fields;
  if (f !== undefined && f !== "all" && !(Array.isArray(f) && f.length <= MAX_FIELDS && f.every((k) => typeof k === "string" && KEY_RE.test(k)) && new Set(f).size === f.length)) return false;
  return true;
}

/** Whether a value is a feed rule (shape only; keys are checked against the schema by `checkFeedRule`). */
export function isFeedRule(v: unknown): v is FeedRule {
  if (!isPart(v, RULE_KEYS)) return false;
  const r = v as Record<string, unknown>;
  if (!optBool(r.notes)) return false;
  if (r.related !== undefined) {
    if (!isObj(r.related) || Object.keys(r.related).length > MAX_RELATED) return false;
    for (const [k, p] of Object.entries(r.related)) if ((k !== "*" && !KEY_RE.test(k)) || !isPart(p)) return false;
  }
  return true;
}

const isTypeMap = (v: unknown): boolean => isObj(v) && Object.entries(v).every(([k, r]) => KEY_RE.test(k) && isFeedRule(r));

/** Whether a value is an `activity.feeds` setting. */
export function isFeedSetting(v: unknown): v is FeedSetting {
  if (!isObj(v) || !Object.keys(v).every((k) => k === "types" || k === "projects")) return false;
  if (!isTypeMap(v.types)) return false;
  if (!isObj(v.projects) || Object.keys(v.projects).length > MAX_PROJECTS) return false;
  return Object.entries(v.projects).every(([id, m]) => /^[1-9][0-9]{0,15}$/.test(id) && isTypeMap(m));
}

/** Fields "all" leaves out: built-in, computed, and the fields the type's thumbnail comes from (ADR-0028). */
export function noiseFields(type: EntityTypeMeta): Set<string> {
  const out = new Set<string>();
  for (const f of type.fields.values()) if (f.builtin || f.def.computed) out.add(f.def.key);
  for (const s of thumbnailSources(type)) if ("field" in s) out.add(s.field);
  return out;
}

/** Fields that can never be listed: built-in and computed ones, and status fields (they belong to `statuses`). */
function unlistable(type: EntityTypeMeta, key: string): string | null {
  const f = type.fields.get(key);
  if (!f) return `unknown field "${key}" on "${type.key}"`;
  if (f.builtin) return `"${key}" is a built-in field and never shows in a feed`;
  if (f.def.computed) return `"${key}" is computed and never shows in a feed`;
  if (f.def.type === "status") return `"${key}" is a status field: use "statuses"`;
  return null;
}

/** Checks a rule against the schema; returns a problem or null. */
export function checkFeedRule(schema: LoadedSchema, typeKey: string, rule: FeedRule, noteType: string): string | null {
  const type = schema.types.get(typeKey);
  if (!type) return `unknown entity type "${typeKey}"`;
  if (Array.isArray(rule.fields)) for (const k of rule.fields) {
    const p = unlistable(type, k);
    if (p) return p;
  }
  for (const [k, part] of Object.entries(rule.related ?? {})) {
    if (k === "*") {
      if (Array.isArray(part.fields) && part.fields.length) return `related "*" cannot list fields: use "all" or none`;
      continue;
    }
    const rt = schema.types.get(k);
    if (!rt) return `unknown entity type "${k}" in related`;
    if (k === noteType) return `"${k}" is the note type: use "notes"`;
    if (Array.isArray(part.fields)) for (const f of part.fields) {
      const p = unlistable(rt, f);
      if (p) return p;
    }
  }
  return null;
}

/** Checks a whole setting against the schema; returns a problem or null. */
export function checkFeedSetting(schema: LoadedSchema, setting: FeedSetting, noteType: string): string | null {
  for (const [k, r] of Object.entries(setting.types)) {
    const p = checkFeedRule(schema, k, r, noteType);
    if (p) return p;
  }
  for (const [id, m] of Object.entries(setting.projects))
    for (const [k, r] of Object.entries(m)) {
      const p = checkFeedRule(schema, k, r, noteType);
      if (p) return `project ${id}: ${p}`;
    }
  return null;
}

/** The rule a type's feed uses in a project (the project's own entry, else the studio's, else the default). */
export function ruleFor(setting: FeedSetting, type: string, project: number | null): FeedRule {
  return (project !== null ? setting.projects[String(project)]?.[type] : undefined) ?? setting.types[type] ?? DEFAULT_RULE;
}

/** What shows of one kind of record, resolved against its type: null when nothing does. */
export interface Clause {
  lifecycle: boolean;
  /** Field keys whose changes show. */
  keys: string[];
  cascades: boolean;
}

/**
 * Resolves a part against a type and the reader's quick filter. `note` marks events of the note type that are not the
 * feed's own record: they are notes, shown with `show.notes` alone.
 */
export function clauseOf(type: EntityTypeMeta, part: FeedPart, show: ReadonlySet<ShowKind>, note = false): Clause | null {
  const statuses = note ? show.has("notes") : show.has("statuses");
  const changes = note ? show.has("notes") : show.has("changes");
  const keys: string[] = [];
  if (statuses && part.statuses) for (const f of type.fields.values()) if (f.def.type === "status" && !f.builtin) keys.push(f.def.key);
  if (changes && part.fields) {
    if (part.fields === "all") {
      const noise = noiseFields(type);
      for (const f of type.fields.values()) if (f.def.type !== "status" && !noise.has(f.def.key)) keys.push(f.def.key);
    } else for (const k of part.fields) if (unlistable(type, k) === null) keys.push(k);
  }
  const lifecycle = changes && part.lifecycle === true;
  if (!lifecycle && !keys.length) return null;
  return { lifecycle, keys, cascades: part.cascades === true };
}

/** The part of a rule for events of a related type, or null when they are hidden. */
export function relatedPart(rule: FeedRule, type: string): FeedPart | null {
  return rule.related?.[type] ?? rule.related?.["*"] ?? null;
}

/** The note type's events in a feed: their lifecycle and status changes. */
export const NOTE_PART: Readonly<FeedPart> = Object.freeze({ lifecycle: true, statuses: true, fields: [], cascades: false });

/** Parses the quick filter (`notes,statuses,changes`); an absent value shows all. */
export function parseShow(v: string | undefined): Set<ShowKind> {
  if (v === undefined) return new Set(SHOW_KINDS);
  return new Set(v.split(",").filter((k): k is ShowKind => (SHOW_KINDS as readonly string[]).includes(k)));
}

/**
 * The SQL condition for events matching a clause, with parameters pushed onto `params` (alias `e`).
 */
export function clauseSql(c: Clause, params: unknown[]): string {
  const or: string[] = [];
  if (c.lifecycle) or.push(`e.op IN (${LIFECYCLE_OPS.map((o) => `'${o}'`).join(", ")})`);
  if (c.keys.length) {
    params.push(c.keys);
    or.push(`(e.op = 'update' AND e.changes ?| $${params.length}::text[])`);
  }
  const base = `(${or.join(" OR ")})`;
  return c.cascades ? base : `(${base} AND e.source IS DISTINCT FROM 'cascade')`;
}
