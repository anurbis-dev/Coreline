// JavaScript evaluation of a validated filter. Must agree with the SQL compiler on every shared case.

import { isEntityRef, type EntityRecord, type FieldDef } from "../schema.ts";
import { NEGATIVE_OF, type Operator } from "./types.ts";
import type { ResolvedCondition, ResolvedFilter, ResolvedRelated } from "./validate.ts";

/** Looks up a linked record in the local cache; undefined means unknown or deleted. */
export type RecordLookup = (type: string, id: number) => EntityRecord | undefined;

/**
 * The live records of `type` whose link `via` points at `parent` (for a multi link: whose list holds it), for related
 * nodes (ADR-0087). The evaluator applies the node's own filter to them.
 */
export type RelatedLookup = (type: string, via: string, parent: { type: string; id: number }) => readonly EntityRecord[];

/**
 * `record.type` names the record's type where a related node needs it (the link must point at that type); without a
 * `related` lookup, a filter with a related node throws: it cannot be evaluated here.
 */
export function evaluateFilter(filter: ResolvedFilter, record: EntityRecord, lookup: RecordLookup, related?: RelatedLookup): boolean {
  switch (filter.kind) {
    case "and":
      return filter.children.every((c) => evaluateFilter(c, record, lookup, related));
    case "or":
      return filter.children.some((c) => evaluateFilter(c, record, lookup, related));
    case "not":
      return !evaluateFilter(filter.child, record, lookup, related);
    case "related":
      return evaluateRelated(filter, record, lookup, related);
    case "reviewSource":
      throw new Error("a review source condition is evaluated in SQL only");
    case "condition":
      return evaluateCondition(filter, record, lookup);
  }
}

function evaluateRelated(r: ResolvedRelated, record: EntityRecord, lookup: RecordLookup, related: RelatedLookup | undefined): boolean {
  if (!related) throw new Error("a filter on related records needs a lookup for them");
  const all = related(r.type, r.via.key, { type: r.parent, id: record.id });
  const matching = all.filter((x) => evaluateFilter(r.where, x, lookup, related)).length;
  switch (r.match) {
    case "any":
      return matching > 0;
    case "none":
      return matching === 0;
    case "all":
      return all.length > 0 && matching === all.length;
    case "count": {
      const { op, value } = r.count!;
      if (op === "is") return matching === value;
      if (op === "is_not") return matching !== value;
      if (op === "gt") return matching > value;
      if (op === "gte") return matching >= value;
      if (op === "lt") return matching < value;
      return matching <= value;
    }
  }
}

function evaluateCondition(c: ResolvedCondition, record: EntityRecord, lookup: RecordLookup): boolean {
  let current: EntityRecord | undefined = record;
  for (const step of c.steps) {
    const ref: unknown = current.fields[step.field.key];
    current = isEntityRef(ref) && ref.type === step.to ? lookup(ref.type, ref.id) : undefined;
    if (!current) break;
  }
  const value = current?.fields[c.field.key];
  const negativeOf = NEGATIVE_OF[c.op];
  if (negativeOf) return !positive(c.field, negativeOf, value, c.value);
  return positive(c.field, c.op, value, c.value);
}

export function isEmptyValue(v: unknown): boolean {
  return v === undefined || v === null || (Array.isArray(v) && v.length === 0);
}

/** Positive operators: an empty value never matches, except for is_null. */
function positive(def: FieldDef, op: Operator, v: unknown, arg: unknown): boolean {
  if (op === "is_null") return isEmptyValue(v);
  if (isEmptyValue(v)) return false;
  switch (op) {
    case "is":
      return same(def, v, arg);
    case "in":
      return (arg as unknown[]).some((a) => same(def, v, a));
    case "contains":
      if (Array.isArray(v)) return v.some((item) => same(def, item, arg));
      return typeof v === "string" && v.toLowerCase().includes((arg as string).toLowerCase());
    case "type_is": {
      const types = Array.isArray(arg) ? arg : [arg];
      if (Array.isArray(v)) return v.some((item) => isEntityRef(item) && types.includes(item.type));
      return isEntityRef(v) && types.includes(v.type);
    }
    case "contains_any":
      return Array.isArray(v) && v.some((item) => (arg as unknown[]).some((a) => same(def, item, a)));
    case "starts_with":
      return typeof v === "string" && v.startsWith(arg as string);
    case "ends_with":
      return typeof v === "string" && v.endsWith(arg as string);
    case "gt":
      return compare(def, v, arg) > 0;
    case "gte":
      return compare(def, v, arg) >= 0;
    case "lt":
      return compare(def, v, arg) < 0;
    case "lte":
      return compare(def, v, arg) <= 0;
    case "between": {
      const [from, to] = arg as [unknown, unknown];
      return compare(def, v, from) >= 0 && compare(def, v, to) <= 0;
    }
    default:
      throw new Error(`operator "${op}" is not a positive operator`);
  }
}

function same(def: FieldDef, a: unknown, b: unknown): boolean {
  if (isEntityRef(a) && isEntityRef(b)) return a.type === b.type && a.id === b.id;
  if (def.type === "datetime") return compare(def, a, b) === 0;
  return a === b;
}

function compare(def: FieldDef, a: unknown, b: unknown): number {
  if (def.type === "datetime") return Date.parse(a as string) - Date.parse(b as string);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return Number.NaN;
}
