// Validates a filter against the schema and resolves field paths, so evaluation and SQL compilation
// never see an unknown field, an operator that does not fit the type, or a malformed value.

import { findField, isEntityRef, type FieldDef, type FieldType, type Schema } from "../schema.ts";
import { OPERATORS_BY_TYPE, isAnd, isCondition, isNot, isOr, type Condition, type Filter, type Operator } from "./types.ts";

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
export type ResolvedFilter =
  | { kind: "and"; children: readonly ResolvedFilter[] }
  | { kind: "or"; children: readonly ResolvedFilter[] }
  | { kind: "not"; child: ResolvedFilter }
  | ResolvedCondition;

export interface FilterError {
  /** JSON-pointer-like location of the offending node, for example "/and/1/field". */
  at: string;
  message: string;
}

export type ValidationResult = { ok: true; filter: ResolvedFilter } | { ok: false; errors: FilterError[] };

const MAX_DEPTH = 32;

export function validateFilter(filter: unknown, schema: Schema, entityType: string): ValidationResult {
  const errors: FilterError[] = [];
  if (!schema[entityType]) return { ok: false, errors: [{ at: "", message: `unknown entity type "${entityType}"` }] };
  const resolved = walk(filter, "", 0);
  return errors.length === 0 && resolved ? { ok: true, filter: resolved } : { ok: false, errors };

  function walk(node: unknown, at: string, depth: number): ResolvedFilter | undefined {
    if (depth > MAX_DEPTH) return fail(at, `filter is nested deeper than ${MAX_DEPTH} levels`);
    if (typeof node !== "object" || node === null || Array.isArray(node)) return fail(at, "expected an object");
    const keys = Object.keys(node);
    const f = node as Filter;
    if (isAnd(f) || isOr(f)) {
      const kind = isAnd(f) ? "and" : "or";
      const list: unknown = isAnd(f) ? f.and : (f as { or: unknown }).or;
      if (keys.length !== 1) return fail(at, `"${kind}" node must have no other keys`);
      if (!Array.isArray(list)) return fail(`${at}/${kind}`, "expected an array");
      const children = list.map((c, i) => walk(c, `${at}/${kind}/${i}`, depth + 1));
      return children.every((c) => c !== undefined) ? { kind, children: children as ResolvedFilter[] } : undefined;
    }
    if (isNot(f)) {
      if (keys.length !== 1) return fail(at, `"not" node must have no other keys`);
      const child = walk(f.not, `${at}/not`, depth + 1);
      return child && { kind: "not", child };
    }
    if (isCondition(f)) return condition(f, at);
    return fail(at, `expected "and", "or", "not", or a condition with "field"`);
  }

  function condition(c: Condition, at: string): ResolvedCondition | undefined {
    const extra = Object.keys(c).filter((k) => k !== "field" && k !== "op" && k !== "value");
    if (extra.length > 0) return fail(at, `unknown keys: ${extra.join(", ")}`);
    if (typeof c.field !== "string" || c.field === "") return fail(`${at}/field`, "expected a field path");
    const segments = c.field.split(".");
    const steps: PathStep[] = [];
    let owner = entityType;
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
      const targets = def.targets ?? [];
      const to = typeHint ?? (targets.length === 1 ? targets[0] : undefined);
      if (to === undefined) return fail(`${at}/field`, `"${key}" links to several types; write "${key}:<type>"`);
      if (!targets.includes(to) || !schema[to]) return fail(`${at}/field`, `"${key}" cannot link to "${to}"`);
      steps.push({ from: owner, field: def, to });
      owner = to;
    }
    return undefined;
  }

  function operand(c: Condition, at: string, steps: PathStep[], owner: string, def: FieldDef): ResolvedCondition | undefined {
    const allowed = OPERATORS_BY_TYPE[def.type];
    if (!allowed.includes(c.op)) return fail(`${at}/op`, `operator "${String(c.op)}" does not apply to ${def.type} field "${def.key}"`);
    const problem = checkValue(def, c.op, c.value);
    if (problem) return fail(`${at}/value`, problem);
    return { kind: "condition", steps, owner, field: def, op: c.op, value: c.value };
  }

  function fail(at: string, message: string): undefined {
    errors.push({ at, message });
    return undefined;
  }
}

function checkValue(def: FieldDef, op: Operator, value: unknown): string | undefined {
  switch (op) {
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

const isTextual = (t: FieldType) => t === "text" || t === "longtext" || t === "url";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?Z$/;

/** Checks one element value for a field type; for list fields this is the type of one list element. */
function checkScalar(def: FieldDef, v: unknown): string | undefined {
  switch (def.type) {
    case "text":
    case "longtext":
    case "url":
    case "enum":
    case "status":
    case "tags":
      return typeof v === "string" ? undefined : "expected text";
    case "number":
    case "percent":
    case "duration":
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
    case "file":
      return "file fields only support is_null and is_not_null";
  }
}
