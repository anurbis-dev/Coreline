// Validates a filter against the schema and resolves field paths, so evaluation and SQL compilation
// never see an unknown field, an operator that does not fit the type, or a malformed value.

import { TEXT_TYPES, findField, isEntityRef, type EntityRef, type FieldDef, type FieldType, type Schema } from "../schema.ts";

const ME_UNSUPPORTED = Symbol("me unsupported");
const isNoRecord = (v: unknown): boolean =>
  (isEntityRef(v) && v.id === NO_RECORD_ID) || (Array.isArray(v) && v.length > 0 && v.every((x) => isEntityRef(x) && x.id === NO_RECORD_ID));
import { COUNT_OPS, OPERATORS_BY_TYPE, RELATED_MATCHES, RELATIVE_DATE_OPS, isAnd, isCondition, isNot, isOr, isRelated, isSearch, type Condition, type CountOp, type Filter, type Operator, type RelatedMatch } from "./types.ts";
import { isRelativeValue, resolveRelative } from "./dates.ts";

/** Most parts a search node may have, and the longest search text. */
export const SEARCH_LIMITS = { parts: 10, length: 200 } as const;

/** One hop through a single-entity link: the link field on `from`, leading to records of type `to`. */
export interface PathStep {
  from: string;
  field: FieldDef;
  to: string;
}

export interface ResolvedCondition {
  kind: "condition";
  /** Link hops before the final field; empty for a field on the record itself. */
  steps: readonly PathStep[];
  /** Entity type that owns the final field. */
  owner: string;
  field: FieldDef;
  op: Operator;
  value: unknown;
}
/**
 * Records of `type` whose link `via` points at the record (of type `parent`), compared as a whole (ADR-0087).
 * `match` "count" compares how many match `where` with `count`.
 */
export interface ResolvedRelated {
  kind: "related";
  type: string;
  via: FieldDef;
  parent: string;
  match: RelatedMatch | "count";
  count?: { op: CountOp; value: number };
  where: ResolvedFilter;
}
/**
 * Server-made, never parsed from input (ADR-0110): the record mirrors no review note (ADR-0042), or mirrors one from a
 * review the reader may see: on `field` of a record of `type` matching `where` (null: every record). Compiled to SQL
 * through `review_note_links`; it cannot be evaluated in JavaScript.
 */
export interface ResolvedReviewSource {
  kind: "reviewSource";
  visible: ReadonlyArray<{ type: string; field: string; where: ResolvedFilter | null }>;
}
export type ResolvedFilter =
  | { kind: "and"; children: readonly ResolvedFilter[] }
  | { kind: "or"; children: readonly ResolvedFilter[] }
  | { kind: "not"; child: ResolvedFilter }
  | ResolvedRelated
  | ResolvedReviewSource
  | ResolvedCondition;

export interface FilterError {
  /** JSON-pointer-like location of the offending node, for example "/and/1/field". */
  at: string;
  message: string;
}

export type ValidationResult = { ok: true; filter: ResolvedFilter } | { ok: false; errors: FilterError[] };

const MAX_DEPTH = 32;
/** How deep related nodes may nest inside each other (ADR-0087). */
export const MAX_RELATED_DEPTH = 3;

/** The instant one millisecond after an ISO instant (the start of the next calendar period after its last millisecond). */
const afterInstant = (iso: string): string => new Date(Date.parse(iso) + 1).toISOString();

/** Comparisons whose bound may be a calendar period on date and date-time fields (ADR-0048). */
const RELATIVE_BOUND_OPS: ReadonlySet<Operator> = new Set(["gt", "gte", "lt", "lte", "between"]);
const isPeriodLike = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v) && "unit" in v;
const hasRelativeBound = (op: Operator, v: unknown): boolean => (op === "between" ? Array.isArray(v) && v.length === 2 && v.some(isPeriodLike) : isPeriodLike(v));

export interface ValidationContext {
  /**
   * The production record `{ "me": true }` stands for (ADR-0009). Null means the user has none:
   * then `me` matches no record.
   */
  me?: EntityRef | null;
  /** The moment relative dates ("in the last 7 days") are counted from; default: now. */
  now?: number;
  /** The time zone calendar days and weeks are counted in; default: UTC. */
  timeZone?: string;
  /** False where a filter is compiled once and kept (role rules): relative dates would go stale there. */
  relativeDates?: boolean;
  /** Projects the user is a member of: what `{ "myProjects": true }` stands for (ADR-0022). */
  myProjects?: readonly number[];
  /**
   * Whether related nodes (aggregates over the records linking here, ADR-0087) are accepted. Off by default: only
   * callers that can evaluate them where they run allow them (automation rules).
   */
  related?: boolean;
}

/** The built-in project type's key (the one entity type that exists in every schema). */
const PROJECT_KEY = "project";

/** Id that no record has; `me` resolves to it when the user has no linked record. */
export const NO_RECORD_ID = -1;

export function validateFilter(filter: unknown, schema: Schema, entityType: string, context: ValidationContext = {}): ValidationResult {
  const errors: FilterError[] = [];
  if (!schema[entityType]) return { ok: false, errors: [{ at: "", message: `unknown entity type "${entityType}"` }] };
  const resolved = walk(filter, "", 0, entityType, 0);
  return errors.length === 0 && resolved ? { ok: true, filter: resolved } : { ok: false, errors };

  function walk(node: unknown, at: string, depth: number, type: string, relatedDepth: number): ResolvedFilter | undefined {
    if (depth > MAX_DEPTH) return fail(at, `filter is nested deeper than ${MAX_DEPTH} levels`);
    if (typeof node !== "object" || node === null || Array.isArray(node)) return fail(at, "expected an object");
    const keys = Object.keys(node);
    const f = node as Filter;
    if (isAnd(f) || isOr(f)) {
      const kind = isAnd(f) ? "and" : "or";
      const list: unknown = isAnd(f) ? f.and : (f as { or: unknown }).or;
      if (keys.length !== 1) return fail(at, `"${kind}" node must have no other keys`);
      if (!Array.isArray(list)) return fail(`${at}/${kind}`, "expected an array");
      const children = list.map((c, i) => walk(c, `${at}/${kind}/${i}`, depth + 1, type, relatedDepth));
      return children.every((c) => c !== undefined) ? { kind, children: children as ResolvedFilter[] } : undefined;
    }
    if (isNot(f)) {
      if (keys.length !== 1) return fail(at, `"not" node must have no other keys`);
      const child = walk(f.not, `${at}/not`, depth + 1, type, relatedDepth);
      return child && { kind: "not", child };
    }
    if (isSearch(f)) return search(f.search, (f as { fields?: unknown }).fields, keys, at, depth, type, relatedDepth);
    if (isRelated(f)) return related(f as unknown as Record<string, unknown>, keys, at, depth, type, relatedDepth);
    if (isCondition(f)) return condition(f, at, type);
    return fail(at, `expected "and", "or", "not", "search", or a condition with "field"`);
  }

  /** Records of another type linking to this one, compared as a whole (ADR-0087). */
  function related(f: Record<string, unknown>, keys: string[], at: string, depth: number, type: string, relatedDepth: number): ResolvedFilter | undefined {
    if (!context.related) return fail(at, "related records are not allowed here");
    const extra = keys.filter((k) => k !== "related" && k !== "match" && k !== "count" && k !== "where");
    if (extra.length) return fail(at, `unknown keys: ${extra.join(", ")}`);
    if (relatedDepth >= MAX_RELATED_DEPTH) return fail(at, `related records nest at most ${MAX_RELATED_DEPTH} levels deep`);
    const path = f.related;
    if (typeof path !== "string" || !/^[^.]+\.[^.]+$/.test(path)) return fail(`${at}/related`, 'expected "<type>.<link field>"');
    const [relType = "", viaKey = ""] = path.split(".");
    if (!schema[relType]) return fail(`${at}/related`, `unknown entity type "${relType}"`);
    const via = findField(schema, relType, viaKey);
    if (!via) return fail(`${at}/related`, `unknown field "${viaKey}" on "${relType}"`);
    if ((via.type !== "entity" && via.type !== "multi_entity") || !via.targets?.includes(type)) return fail(`${at}/related`, `"${relType}.${viaKey}" is not a link that can point at "${type}"`);
    // A computed link (a query field's latest record, ADR-0097) has no stored value to look records up by.
    if (via.computed) return fail(`${at}/related`, `"${relType}.${viaKey}" is a computed link`);
    if ((f.match === undefined) === (f.count === undefined)) return fail(at, 'give either "match" or "count"');
    let match: RelatedMatch | "count";
    let count: { op: CountOp; value: number } | undefined;
    if (f.match !== undefined) {
      if (!(RELATED_MATCHES as readonly unknown[]).includes(f.match)) return fail(`${at}/match`, `expected ${RELATED_MATCHES.join(", ")}`);
      match = f.match as RelatedMatch;
    } else {
      const c = f.count as { op?: unknown; value?: unknown } | null;
      if (typeof c !== "object" || c === null || Array.isArray(c) || Object.keys(c).some((k) => k !== "op" && k !== "value")) return fail(`${at}/count`, 'expected { "op", "value" }');
      if (!(COUNT_OPS as readonly unknown[]).includes(c.op)) return fail(`${at}/count/op`, `expected ${COUNT_OPS.join(", ")}`);
      if (typeof c.value !== "number" || !Number.isSafeInteger(c.value) || c.value < 0 || c.value > 1_000_000_000) return fail(`${at}/count/value`, "expected a whole number from 0 to 1,000,000,000");
      match = "count";
      count = { op: c.op as CountOp, value: c.value };
    }
    const where = f.where === undefined ? ({ kind: "and", children: [] } as const) : walk(f.where, `${at}/where`, depth + 1, relType, relatedDepth + 1);
    if (!where) return undefined;
    return { kind: "related", type: relType, via, parent: type, match, ...(count ? { count } : {}), where };
  }

  /** A search node is shorthand: every part must be contained in one of the fields (and / or of "contains"). */
  function search(text: unknown, fields: unknown, keys: string[], at: string, depth: number, type: string, relatedDepth: number): ResolvedFilter | undefined {
    if (keys.some((k) => k !== "search" && k !== "fields")) return fail(at, `"search" node takes only "search" and "fields"`);
    if (typeof text !== "string" || text.length > SEARCH_LIMITS.length) return fail(`${at}/search`, `expected text of at most ${SEARCH_LIMITS.length} characters`);
    const parts = [...new Set(text.trim().split(/\s+/).filter(Boolean))];
    if (parts.length > SEARCH_LIMITS.parts) return fail(`${at}/search`, `at most ${SEARCH_LIMITS.parts} words`);
    let list: string[];
    if (fields === undefined) {
      // Query fields (ADR-0070) only when named: each would be a lookup per record, and they hold other records' text.
      list = (schema[type]?.fields ?? []).filter((d) => TEXT_TYPES.has(d.type) && d.type !== "longtext" && d.type !== "color" && !d.computed).map((d) => d.key);
      if (!list.length) return fail(`${at}/search`, `"${type}" has no text fields to search; give "fields"`);
    } else {
      if (!Array.isArray(fields) || fields.length === 0 || fields.length > 20 || fields.some((x) => typeof x !== "string")) return fail(`${at}/fields`, "expected 1 to 20 field paths");
      list = fields as string[];
    }
    const node: Filter = { and: parts.map((part) => ({ or: list.map((field) => ({ field, op: "contains" as const, value: part })) })) };
    return walk(node, at, depth + 1, type, relatedDepth);
  }

  function condition(c: Condition, at: string, type: string): ResolvedFilter | undefined {
    const extra = Object.keys(c).filter((k) => k !== "field" && k !== "op" && k !== "value");
    if (extra.length > 0) return fail(at, `unknown keys: ${extra.join(", ")}`);
    if (typeof c.field !== "string" || c.field === "") return fail(`${at}/field`, "expected a field path");
    const segments = c.field.split(".");
    const steps: PathStep[] = [];
    let owner = type;
    for (const [i, segment] of segments.entries()) {
      const [key = "", typeHint] = segment.split(":");
      const def = findField(schema, owner, key);
      if (!def) return fail(`${at}/field`, `unknown field "${key}" on "${owner}"`);
      const last = i === segments.length - 1;
      if (last) {
        if (typeHint !== undefined) return fail(`${at}/field`, `type hint ":${typeHint}" is only allowed on a link in the middle of a path`);
        return operand(c, at, steps, owner, def);
      }
      if (def.type !== "entity") return fail(`${at}/field`, `"${key}" is not a single-entity link, so the path cannot continue past it`);
      // A query field's latest record (ADR-0097) is computed per reader: paths do not go through it.
      if (def.computed) return fail(`${at}/field`, `"${key}" is a computed link, so the path cannot continue past it`);
      const targets = def.targets ?? [];
      const to = typeHint ?? (targets.length === 1 ? targets[0] : undefined);
      if (to === undefined) return fail(`${at}/field`, `"${key}" links to several types; write "${key}:<type>"`);
      if (!targets.includes(to) || !schema[to]) return fail(`${at}/field`, `"${key}" cannot link to "${to}"`);
      steps.push({ from: owner, field: def, to });
      owner = to;
    }
    return undefined;
  }

  function operand(c: Condition, at: string, steps: PathStep[], owner: string, def: FieldDef): ResolvedFilter | undefined {
    const allowed = OPERATORS_BY_TYPE[def.type];
    if (!allowed.includes(c.op)) return fail(`${at}/op`, `operator "${String(c.op)}" does not apply to ${def.type} field "${def.key}"`);
    if ((RELATIVE_DATE_OPS as readonly string[]).includes(c.op)) {
      if (context.relativeDates === false) return fail(`${at}/op`, "relative dates are not allowed here");
      if (!isRelativeValue(c.value, c.op))
        return fail(`${at}/value`, c.op.endsWith("calendar") ? 'expected { "unit": "day|week|month|year", "offset"?: -1|0|1... }' : 'expected { "n": 7, "unit": "day|week|month|year" }');
      let range: [string, string];
      try {
        range = resolveRelative(c.op, c.value, def.type === "date" ? "date" : "datetime", context.now ?? Date.now(), context.timeZone ?? "UTC");
      } catch {
        return fail(`${at}/value`, `unknown time zone "${context.timeZone}"`);
      }
      const cond = (op: Operator, value: unknown): ResolvedCondition => ({ kind: "condition", steps, owner, field: def, op, value });
      // A calendar period of date-times ends where the next one starts (exclusive), so values with microseconds
      // compare the same in SQL and JavaScript; other ranges are inclusive on both ends.
      const resolved: ResolvedFilter =
        def.type === "datetime" && c.op.endsWith("calendar") ? { kind: "and", children: [cond("gte", range[0]), cond("lt", afterInstant(range[1]))] } : cond("between", range);
      // Negated: the complement, so records without a date match "not in the last week" (as with other negatives).
      return c.op.startsWith("not_") ? { kind: "not", child: resolved } : resolved;
    }
    if ((def.type === "date" || def.type === "datetime") && RELATIVE_BOUND_OPS.has(c.op) && hasRelativeBound(c.op, c.value)) {
      // A calendar period as a bound ("before today", "up to the end of this week"), fixed here like other relative dates.
      if (context.relativeDates === false) return fail(`${at}/value`, "relative dates are not allowed here");
      const kind = def.type === "date" ? "date" : "datetime";
      const cond = (op: Operator, value: unknown): ResolvedCondition => ({ kind: "condition", steps, owner, field: def, op, value });
      const bad = () => fail(`${at}/value`, `expected ${kind === "date" ? "a date YYYY-MM-DD" : "a UTC date-time"} or a calendar period { "unit": "day|week|month|year", "offset"?: n }`);
      /**
       * One bound as [op, value]. A period's start is inclusive. Its end is inclusive for dates; for date-times it is
       * the next period's start, exclusive (gt end = gte next start, lte end = lt next start).
       */
      const bound = (op: "gt" | "gte" | "lt" | "lte", v: unknown): [Operator, string] | undefined => {
        if (!isRelativeValue(v, "in_calendar")) return typeof v === "string" && !checkScalar(def, v) ? [op, v] : undefined;
        const [from, to] = resolveRelative("in_calendar", v, kind, context.now ?? Date.now(), context.timeZone ?? "UTC");
        if (op === "lt" || op === "gte") return [op, from];
        if (kind === "date") return [op, to];
        return [op === "gt" ? "gte" : "lt", afterInstant(to)];
      };
      try {
        if (c.op === "between") {
          const pair = c.value as unknown[];
          const lo = bound("gte", pair[0]);
          const hi = bound("lte", pair[1]);
          if (!lo || !hi) return bad();
          if (lo[0] === "gte" && hi[0] === "lte") return cond("between", [lo[1], hi[1]]);
          return { kind: "and", children: [cond(lo[0], lo[1]), cond(hi[0], hi[1])] };
        }
        const b = bound(c.op as "gt" | "gte" | "lt" | "lte", c.value);
        return b ? cond(b[0], b[1]) : bad();
      } catch {
        return fail(`${at}/value`, `unknown time zone "${context.timeZone}"`);
      }
    }
    const isMine = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v) && (v as { myProjects?: unknown }).myProjects === true && Object.keys(v).length === 1;
    if (isMine(c.value)) {
      // { "myProjects": true } is the list of the user's projects: on a link to projects, or on a project's id.
      if (c.op !== "in" && c.op !== "not_in") return fail(`${at}/op`, `"myProjects" works with "in" and "not_in"`);
      const ids = context.myProjects?.length ? [...context.myProjects] : [NO_RECORD_ID];
      let list: unknown[];
      if (def.type === "entity" && def.targets?.includes(PROJECT_KEY)) list = ids.map((id) => ({ type: PROJECT_KEY, id }));
      else if (def.key === "id" && owner === PROJECT_KEY) list = ids;
      else return fail(`${at}/value`, `"myProjects" applies to links to projects and to a project's id`);
      return { kind: "condition", steps, owner, field: def, op: c.op, value: list };
    }
    const value = resolveMe(def, c.value);
    if (value === ME_UNSUPPORTED) return fail(`${at}/value`, `"me" only applies to link fields`);
    // `me` that resolved to "no record" is well-formed even when the reader cannot see any target type.
    const problem = isNoRecord(value) ? undefined : checkValue(def, c.op, value);
    if (problem) return fail(`${at}/value`, problem);
    return { kind: "condition", steps, owner, field: def, op: c.op, value };
  }

  /** Replaces { me: true } (alone or inside a list) with the user's linked record. */
  function resolveMe(def: FieldDef, value: unknown): unknown {
    const isMe = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v) && (v as { me?: unknown }).me === true && Object.keys(v).length === 1;
    const hasMe = isMe(value) || (Array.isArray(value) && value.some(isMe));
    if (!hasMe) return value;
    if (def.type !== "entity" && def.type !== "multi_entity") return ME_UNSUPPORTED;
    const me = context.me && def.targets?.includes(context.me.type) ? context.me : { type: def.targets?.[0] ?? "", id: NO_RECORD_ID };
    const replace = (v: unknown) => (isMe(v) ? { type: me.type, id: me.id } : v);
    return Array.isArray(value) ? value.map(replace) : replace(value);
  }

  function fail(at: string, message: string): undefined {
    errors.push({ at, message });
    return undefined;
  }
}

function checkValue(def: FieldDef, op: Operator, value: unknown): string | undefined {
  switch (op) {
    case "type_is":
    case "type_is_not": {
      const list = Array.isArray(value) ? value : [value];
      if (list.length === 0 || list.some((t) => typeof t !== "string")) return "expected an entity type or a list of them";
      const bad = list.find((t) => !def.targets?.includes(t as string));
      return bad === undefined ? undefined : `"${def.key}" cannot link to "${String(bad)}"`;
    }
    case "is_null":
    case "is_not_null":
      return value === undefined ? undefined : `"${op}" takes no value`;
    case "in":
    case "not_in":
    case "contains_any":
      if (!Array.isArray(value) || value.length === 0) return "expected a non-empty array";
      return value.map((v) => checkScalar(def, v)).find((p) => p !== undefined);
    case "between":
      if (!Array.isArray(value) || value.length !== 2) return "expected [from, to]";
      return checkScalar(def, value[0]) ?? checkScalar(def, value[1]);
    case "contains":
    case "not_contains":
    case "starts_with":
    case "ends_with":
      if (isTextual(def.type) && (typeof value !== "string" || value === "")) return "expected non-empty text";
      return checkScalar(def, value);
    default:
      return checkScalar(def, value);
  }
}

const isTextual = (t: FieldType) => TEXT_TYPES.has(t);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?Z$/;

/** Checks one element value for a field type; for list fields this is the type of one list element. */
function checkScalar(def: FieldDef, v: unknown): string | undefined {
  switch (def.type) {
    case "text":
    case "longtext":
    case "url":
    case "email":
    case "color":
    case "tags":
      return typeof v === "string" ? undefined : "expected text";
    case "enum":
    case "status":
    case "multi_enum":
      if (typeof v !== "string") return "expected a choice key";
      return def.values && !def.values.includes(v) ? `"${v}" is not an allowed value` : undefined;
    case "number":
    case "percent":
    case "duration":
    case "currency":
    case "timecode":
      return typeof v === "number" && Number.isFinite(v) ? undefined : "expected a number";
    case "checkbox":
      return typeof v === "boolean" ? undefined : "expected true or false";
    case "date":
      return typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(v)) ? undefined : "expected a date YYYY-MM-DD";
    case "datetime":
      return typeof v === "string" && DATETIME_RE.test(v) && !Number.isNaN(Date.parse(v)) ? undefined : "expected a UTC date-time like 2026-01-31T12:00:00Z";
    case "entity":
    case "multi_entity":
      if (!isEntityRef(v)) return "expected { type, id }";
      return def.targets?.includes(v.type) ? undefined : `"${def.key}" cannot link to "${v.type}"`;
    case "date_ranges":
      return "date range fields only support is_null and is_not_null";
    case "link_terms":
      return "link terms fields only support is_null and is_not_null";
    case "file":
    case "image":
      return "file fields only support is_null and is_not_null";
  }
}
