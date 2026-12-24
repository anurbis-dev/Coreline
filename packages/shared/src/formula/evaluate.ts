// JavaScript evaluation of a checked formula (ADR-0093). Must agree with the server's SQL compiler on every shared
// case: the same null rules, the same number domain (runtime.ts), the same rounding and date arithmetic.

import { isEntityRef, type EntityRecord } from "../schema.ts";
import type { RecordLookup } from "../filter/evaluate.ts";
import type { Checked, FormulaRef } from "./check.ts";
import { addDays, foldCase, datetimeMicros, dayNumber, digitsOf, normalizeNumber, numberText, roundHalfAway, secondsBetween, dateOfDay } from "./runtime.ts";

export interface EvaluateOptions {
  /** What today() is, as YYYY-MM-DD (the reader's or the writer's date in their time zone); default: the UTC date. */
  today?: string;
}

type Value = number | string | boolean | null | readonly unknown[];

/** The raw value of a formula for a record; pass it through `formulaValue` for the value served. */
export function evaluateFormula(expr: Checked, record: EntityRecord, lookup: RecordLookup, options: EvaluateOptions = {}): unknown {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  return ev(expr);

  function ev(e: Checked): Value {
    switch (e.kind) {
      case "literal":
        return e.value;
      case "ref":
        return read(e, e.type);
      case "negate": {
        const a = num(e.arg);
        return a === null ? null : normalizeNumber(-a);
      }
      case "not": {
        const a = bool(e.arg);
        return a === null ? null : !a;
      }
      case "arith": {
        const a = num(e.left);
        const b = num(e.right);
        if (a === null || b === null) return null;
        switch (e.op) {
          case "+":
            return normalizeNumber(a + b);
          case "-":
            return normalizeNumber(a - b);
          case "*":
            return normalizeNumber(a * b);
          case "/":
            return b === 0 ? null : normalizeNumber(a / b);
        }
      }
      // falls through: unreachable
      case "concat":
        return (str(e.left) ?? "") + (str(e.right) ?? "");
      case "logic": {
        const a = bool(e.left);
        const b = bool(e.right);
        // Kleene logic, as SQL: false and null is false, true or null is true.
        if (e.op === "and") return a === false || b === false ? false : a === null || b === null ? null : true;
        return a === true || b === true ? true : a === null || b === null ? null : false;
      }
      case "compare": {
        const c = compare(e.on, ev(e.left), ev(e.right));
        if (c === null) return null;
        switch (e.op) {
          case "=":
            return c === 0;
          case "!=":
            return c !== 0;
          case "<":
            return c < 0;
          case "<=":
            return c <= 0;
          case ">":
            return c > 0;
          case ">=":
            return c >= 0;
        }
      }
      // falls through: unreachable
      case "call":
        return call(e);
    }
  }

  function call(e: Extract<Checked, { kind: "call" }>): Value {
    const a = e.args;
    switch (e.fn) {
      case "if":
        return bool(a[0]!) === true ? ev(a[1]!) : ev(a[2]!);
      case "coalesce": {
        for (const x of a) {
          const v = ev(x);
          if (v !== null) return v;
        }
        return null;
      }
      case "isblank": {
        // Lists, links and files are tested as stored; values as their formula type, as everywhere else.
        const x = a[0]!;
        const v = x.kind === "ref" && (x.type === "list" || x.type === "link" || x.type === "file") ? raw(x) : ev(x);
        return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
      }
      case "min":
      case "max": {
        let best: Value = null;
        for (const x of a) {
          const v = ev(x);
          if (v === null) continue;
          const c = best === null ? 0 : compare(e.type, v, best);
          if (c === null) continue;
          if (best === null || (e.fn === "min" ? c < 0 : c > 0)) best = v;
        }
        return best;
      }
      case "round": {
        const x = num(a[0]!);
        const d = a.length > 1 ? num(a[1]!) : 0;
        return x === null || d === null ? null : roundHalfAway(x, d);
      }
      case "floor":
      case "ceil":
      case "abs": {
        const x = num(a[0]!);
        if (x === null) return null;
        return normalizeNumber(e.fn === "floor" ? Math.floor(x) : e.fn === "ceil" ? Math.ceil(x) : Math.abs(x));
      }
      case "len": {
        const t = str(a[0]!);
        return t === null ? null : [...t].length;
      }
      case "left":
      case "right": {
        const t = str(a[0]!);
        const n = num(a[1]!);
        if (t === null || n === null) return null;
        const k = Math.min(Math.max(Math.trunc(n), 0), 2147483647);
        const chars = [...t];
        return (e.fn === "left" ? chars.slice(0, k) : k === 0 ? [] : chars.slice(Math.max(chars.length - k, 0))).join("");
      }
      case "contains": {
        const t = str(a[0]!);
        const part = str(a[1]!);
        if (t === null || part === null) return null;
        return foldCase(t).includes(foldCase(part));
      }
      case "text": {
        const x = num(a[0]!);
        const d = num(a[1]!);
        return x === null || d === null ? null : numberText(x, digitsOf(d));
      }
      case "today":
        return today;
      case "date":
        return null;
      case "days_between": {
        const x = dayNumber(ev(a[0]!));
        const y = dayNumber(ev(a[1]!));
        return x === null || y === null ? null : normalizeNumber(y - x);
      }
      case "add_days": {
        const d = dayNumber(ev(a[0]!));
        const n = num(a[1]!);
        return d === null || n === null ? null : addDays(d, n);
      }
      case "year":
      case "month":
      case "day": {
        const d = dayNumber(ev(a[0]!));
        if (d === null) return null;
        const text = dateOfDay(d)!;
        return Number(e.fn === "year" ? text.slice(0, 4) : e.fn === "month" ? text.slice(5, 7) : text.slice(8, 10));
      }
      case "seconds_between": {
        const x = datetimeMicros(ev(a[0]!));
        const y = datetimeMicros(ev(a[1]!));
        return x === null || y === null ? null : secondsBetween(x, y);
      }
      case "count": {
        const v = a[0]!.kind === "ref" ? raw(a[0]!) : null;
        return Array.isArray(v) ? v.length : 0;
      }
      case "has": {
        const v = a[0]!.kind === "ref" ? raw(a[0]!) : null;
        const item = str(a[1]!);
        return item !== null && Array.isArray(v) && v.includes(item);
      }
    }
  }

  function num(e: Checked): number | null {
    const v = ev(e);
    return typeof v === "number" ? v : null;
  }
  function str(e: Checked): string | null {
    const v = ev(e);
    return typeof v === "string" ? v : null;
  }
  function bool(e: Checked): boolean | null {
    const v = ev(e);
    return typeof v === "boolean" ? v : null;
  }

  /** The stored value at the end of a path; undefined through an empty link or a record the lookup does not have. */
  function raw(r: FormulaRef): unknown {
    let current: EntityRecord | undefined = record;
    for (const step of r.steps) {
      const link: unknown = current.fields[step.field.key];
      current = isEntityRef(link) && link.type === step.to ? lookup(link.type, link.id) : undefined;
      if (!current) return undefined;
    }
    return current.fields[r.field.key];
  }

  /** A field's value as its formula type; anything else (a malformed stored value) is null. */
  function read(r: FormulaRef, type: Checked["type"]): Value {
    const v = raw(r);
    switch (type) {
      case "number":
        return normalizeNumber(v);
      case "text":
        return typeof v === "string" ? v : null;
      case "boolean":
        return typeof v === "boolean" ? v : null;
      case "date":
        return dayNumber(v) === null ? null : (v as string);
      case "datetime":
        return datetimeMicros(v) === null ? null : (v as string);
      case "list":
        return Array.isArray(v) ? v : null;
      default:
        return null;
    }
  }
}

/** Compares two values of a type: negative, zero or positive; null when either is null. */
function compare(type: Checked["type"], a: Value, b: Value): number | null {
  if (a === null || b === null) return null;
  if (type === "datetime") {
    const x = datetimeMicros(a);
    const y = datetimeMicros(b);
    return x === null || y === null ? null : x < y ? -1 : x > y ? 1 : 0;
  }
  if (type === "number") return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
  if (type === "date" || type === "text") return a === b ? 0 : (a as string) < (b as string) ? -1 : 1;
  if (type === "boolean") return a === b ? 0 : 1;
  return null;
}
