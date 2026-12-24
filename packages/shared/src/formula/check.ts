// Formula type checker (ADR-0093): resolves field paths against the schema, types every node, and reports static
// errors with their place in the source. The checked tree is what the JavaScript evaluator and the SQL compiler run.

import { CHOICE_TYPES, FILE_TYPES, LIST_TYPES, NUMBER_TYPES, TEXT_TYPES, findField, type FieldDef, type FieldType, type Schema } from "../schema.ts";
import type { PathStep } from "../filter/validate.ts";
import { formulaError, type FormulaError, type FormulaErrorCode, type FormulaErrorParams } from "./messages.ts";
import { FORMULA_LIMITS, parseFormula, type BinaryOp, type FormulaNode } from "./parse.ts";
import { isFormulaDate, normalizeNumber } from "./runtime.ts";

/** Value types of the language; `list`, `link` and `file` only as arguments of the functions that take them. */
export type FormulaType = "number" | "text" | "boolean" | "date" | "datetime" | "list" | "link" | "file" | "null";
/** Types a formula field can have as its result. */
export type ResultType = "number" | "text" | "boolean" | "date" | "datetime";
export const RESULT_TYPES: readonly ResultType[] = ["number", "text", "boolean", "date", "datetime"];

/** Field types a formula field may take for each result type (ADR-0093), the first being the default. */
export const FIELD_TYPES_FOR_RESULT: Readonly<Record<ResultType, readonly FieldType[]>> = {
  number: ["number", "percent", "currency", "duration", "timecode"],
  text: ["text"],
  boolean: ["checkbox"],
  date: ["date"],
  datetime: ["datetime"],
};

/** The formula type of a field's values. */
export function formulaTypeOf(def: FieldDef): FormulaType {
  if (NUMBER_TYPES.has(def.type)) return "number";
  if (TEXT_TYPES.has(def.type) || CHOICE_TYPES.has(def.type)) return "text";
  if (LIST_TYPES.has(def.type)) return "list";
  if (FILE_TYPES.has(def.type) || def.type === "date_ranges" || def.type === "link_terms") return "file";
  switch (def.type) {
    case "checkbox":
      return "boolean";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    default:
      return "link";
  }
}

interface Span {
  at: number;
  length: number;
}
/** A reference resolved against the schema: link hops (as in the filter language), then the field. */
export interface FormulaRef {
  steps: readonly PathStep[];
  owner: string;
  field: FieldDef;
}
export type CheckedFunction = (typeof FUNCTION_NAMES)[number];
export type Checked = Span & { type: FormulaType } & (
    | { kind: "literal"; value: number | string | boolean | null }
    | ({ kind: "ref" } & FormulaRef)
    | { kind: "negate"; arg: Checked }
    | { kind: "not"; arg: Checked }
    | { kind: "arith"; op: "+" | "-" | "*" | "/"; left: Checked; right: Checked }
    | { kind: "concat"; left: Checked; right: Checked }
    /** `on` is the type both sides are compared as. */
    | { kind: "compare"; op: "=" | "!=" | "<" | "<=" | ">" | ">="; on: FormulaType; left: Checked; right: Checked }
    | { kind: "logic"; op: "and" | "or"; left: Checked; right: Checked }
    | { kind: "call"; fn: CheckedFunction; args: readonly Checked[] }
  );

/** A choice or status key a formula names as a literal: the field must keep it while the formula exists. */
export interface ChoiceLiteral {
  owner: string;
  field: FieldDef;
  value: string;
}

export interface CheckedFormula {
  expr: Checked;
  type: ResultType;
  /** Every field read, with its path, in source order (duplicates kept). */
  refs: readonly FormulaRef[];
  choices: readonly ChoiceLiteral[];
  /** Uses today(): its value changes with the date. */
  volatile: boolean;
}

export type CheckResult = { ok: true; formula: CheckedFormula } | { ok: false; errors: FormulaError[] };

interface Signature {
  min: number;
  max: number;
}
const FUNCTIONS = {
  if: { min: 3, max: 3 },
  coalesce: { min: 2, max: 50 },
  isblank: { min: 1, max: 1 },
  round: { min: 1, max: 2 },
  floor: { min: 1, max: 1 },
  ceil: { min: 1, max: 1 },
  abs: { min: 1, max: 1 },
  min: { min: 1, max: 50 },
  max: { min: 1, max: 50 },
  len: { min: 1, max: 1 },
  left: { min: 2, max: 2 },
  right: { min: 2, max: 2 },
  contains: { min: 2, max: 2 },
  text: { min: 2, max: 2 },
  today: { min: 0, max: 0 },
  date: { min: 1, max: 1 },
  days_between: { min: 2, max: 2 },
  add_days: { min: 2, max: 2 },
  year: { min: 1, max: 1 },
  month: { min: 1, max: 1 },
  day: { min: 1, max: 1 },
  seconds_between: { min: 2, max: 2 },
  count: { min: 1, max: 1 },
  has: { min: 2, max: 2 },
} as const satisfies Record<string, Signature>;
export const FUNCTION_NAMES = Object.keys(FUNCTIONS) as (keyof typeof FUNCTIONS)[];

/** How a type is named in error messages. */
const PHRASE: Readonly<Record<FormulaType, string>> = {
  number: "a number",
  text: "text",
  boolean: "true or false",
  date: "a date",
  datetime: "a date and time",
  list: "a list",
  link: "a link",
  file: "a file",
  null: "null",
};
const NAME: Readonly<Record<FormulaType, string>> = {
  number: "number",
  text: "text",
  boolean: "true or false",
  date: "date",
  datetime: "date and time",
  list: "list",
  link: "link",
  file: "file",
  null: "null",
};

/** Marks a node whose error was already reported, so one mistake gives one message. */
const ERROR = Symbol("error");
type Typed = Checked | typeof ERROR;

/** Parses and checks formula source against the schema, for a formula on records of `entityType`. */
export function checkFormula(source: string, schema: Schema, entityType: string): CheckResult {
  const parsed = parseFormula(source);
  if (!parsed.ok) return parsed;
  if (!schema[entityType]) throw new Error(`unknown entity type "${entityType}"`);
  const errors: FormulaError[] = [];
  const refs: FormulaRef[] = [];
  const choices: ChoiceLiteral[] = [];
  let volatile = false;
  const fail = (span: Span, code: FormulaErrorCode, params: FormulaErrorParams = {}): typeof ERROR => {
    errors.push(formulaError(span.at, span.length, code, params));
    return ERROR;
  };

  const expr = walk(parsed.node);
  if (expr !== ERROR && errors.length === 0) {
    const t = expr.type;
    if (t === "null") fail(expr, "formula.error.resultNull");
    else if (!(RESULT_TYPES as readonly string[]).includes(t)) valueOnly(expr);
  }
  if (expr === ERROR || errors.length) return { ok: false, errors };
  return { ok: true, formula: { expr, type: expr.type as ResultType, refs, choices, volatile } };

  /** Lists, links and files are only arguments of isblank, count and has. */
  function valueOnly(node: Checked): typeof ERROR | undefined {
    const field = node.kind === "ref" ? node.field.key : "";
    if (node.type === "list") return fail(node, "formula.error.listValue", { field });
    if (node.type === "link") return fail(node, "formula.error.linkValue", { field });
    if (node.type === "file") return fail(node, "formula.error.fileValue", { field });
    return undefined;
  }

  /** A node used as a value: lists, links and files are refused. */
  function value(node: FormulaNode): Typed {
    const c = walk(node);
    if (c === ERROR) return c;
    return valueOnly(c) ?? c;
  }

  function walk(node: FormulaNode): Typed {
    switch (node.kind) {
      case "number":
        return { kind: "literal", type: "number", value: normalizeNumber(node.value), at: node.at, length: node.length };
      case "string":
        return { kind: "literal", type: "text", value: node.value, at: node.at, length: node.length };
      case "boolean":
        return { kind: "literal", type: "boolean", value: node.value, at: node.at, length: node.length };
      case "null":
        return { kind: "literal", type: "null", value: null, at: node.at, length: node.length };
      case "ref":
        return ref(node);
      case "unary": {
        const arg = value(node.arg);
        if (arg === ERROR) return arg;
        const want: FormulaType = node.op === "-" ? "number" : "boolean";
        if (!fits(arg.type, want)) return fail(node.arg, "formula.error.operand", { op: node.op, expected: PHRASE[want], actual: PHRASE[arg.type] });
        return node.op === "-" ? { kind: "negate", type: "number", arg, at: node.at, length: node.length } : { kind: "not", type: "boolean", arg, at: node.at, length: node.length };
      }
      case "binary":
        return binary(node);
      case "call":
        return call(node);
    }
  }

  function binary(node: Extract<FormulaNode, { kind: "binary" }>): Typed {
    const left = value(node.left);
    const right = value(node.right);
    if (left === ERROR || right === ERROR) return ERROR;
    const span = { at: node.at, length: node.length };
    const op = node.op;
    const operand = (side: Checked, sideNode: FormulaNode, want: FormulaType): boolean => {
      if (fits(side.type, want)) return true;
      if (op === "&" && side.type === "number") fail(sideNode, "formula.error.concatNumber");
      else fail(sideNode, "formula.error.operand", { op, expected: PHRASE[want], actual: PHRASE[side.type] });
      return false;
    };
    switch (op) {
      case "+":
      case "-":
      case "*":
      case "/": {
        const ok = operand(left, node.left, "number") && operand(right, node.right, "number");
        return ok ? { kind: "arith", op, type: "number", left, right, ...span } : ERROR;
      }
      case "&": {
        const ok = operand(left, node.left, "text") && operand(right, node.right, "text");
        return ok ? { kind: "concat", type: "text", left, right, ...span } : ERROR;
      }
      case "and":
      case "or": {
        const ok = operand(left, node.left, "boolean") && operand(right, node.right, "boolean");
        return ok ? { kind: "logic", op, type: "boolean", left, right, ...span } : ERROR;
      }
      default:
        return compare(op, left, right, span);
    }
  }

  function compare(op: Exclude<BinaryOp, "+" | "-" | "*" | "/" | "&" | "and" | "or">, left: Checked, right: Checked, span: Span): Typed {
    if (left.type === "null" || right.type === "null") return fail(span, "formula.error.compareNull");
    const on = unify(left.type, right.type);
    if (on === undefined) return fail(span, "formula.error.mixedTypes", { left: NAME[left.type], right: NAME[right.type] });
    const ordered = op !== "=" && op !== "!=";
    if (ordered && on !== "number" && on !== "date" && on !== "datetime") return fail(span, "formula.error.unordered", { type: NAME[on] });
    if (on === "boolean" && ordered) return fail(span, "formula.error.unordered", { type: NAME[on] });
    if (!ordered) {
      if (!choiceLiteral(left, right) || !choiceLiteral(right, left)) return ERROR;
    }
    return { kind: "compare", op, on, type: "boolean", left, right, ...span };
  }

  /** `status = "fin"`: a text literal compared with a choice field must be one of its keys. */
  function choiceLiteral(side: Checked, other: Checked): boolean {
    if (side.kind !== "ref" || !CHOICE_TYPES.has(side.field.type) || other.kind !== "literal" || typeof other.value !== "string") return true;
    return choiceKey(side, other.value, other);
  }

  function choiceKey(ref: Extract<Checked, { kind: "ref" }>, key: string, span: Span): boolean {
    if (ref.field.values && !ref.field.values.includes(key)) {
      fail(span, "formula.error.unknownChoice", { value: key, field: ref.field.key });
      return false;
    }
    choices.push({ owner: ref.owner, field: ref.field, value: key });
    return true;
  }

  function ref(node: Extract<FormulaNode, { kind: "ref" }>): Typed {
    const steps: PathStep[] = [];
    let owner = entityType;
    for (const [i, segment] of node.path.entries()) {
      const def = findField(schema, owner, segment.key);
      if (!def) return fail(segment, "formula.error.unknownField", { field: segment.key, type: owner });
      if (i === node.path.length - 1) {
        if (segment.hint !== undefined) return fail(segment, "formula.error.typeHintLast", { type: segment.hint });
        const r: FormulaRef = { steps, owner, field: def };
        refs.push(r);
        return { kind: "ref", type: formulaTypeOf(def), ...r, at: node.at, length: node.length };
      }
      if (def.type !== "entity") return fail(segment, "formula.error.notALink", { field: segment.key });
      // A query field's latest record (ADR-0097) is computed per reader: paths do not go through it.
      if (def.computed) return fail(segment, "formula.error.computedLink", { field: segment.key });
      const targets = def.targets ?? [];
      const to = segment.hint ?? (targets.length === 1 ? targets[0] : undefined);
      if (to === undefined) return fail(segment, "formula.error.linkNeedsType", { field: segment.key });
      if (!targets.includes(to) || !schema[to]) return fail(segment, "formula.error.linkTarget", { field: segment.key, type: to });
      if (steps.length >= FORMULA_LIMITS.hops) return fail(segment, "formula.error.tooManyHops", { max: FORMULA_LIMITS.hops });
      steps.push({ from: owner, field: def, to });
      owner = to;
    }
    return ERROR;
  }

  function call(node: Extract<FormulaNode, { kind: "call" }>): Typed {
    const sig = (FUNCTIONS as Record<string, Signature>)[node.name];
    if (!sig) return fail({ at: node.at, length: node.name.length }, "formula.error.unknownFunction", { name: node.name });
    const fn = node.name as CheckedFunction;
    const n = node.args.length;
    if (n < sig.min || n > sig.max) {
      const span = { at: node.at, length: node.length };
      if (sig.min === sig.max) return fail(span, "formula.error.argCountExact", { name: fn, count: sig.min });
      if (sig.max >= 50) return fail(span, "formula.error.argCountMin", { name: fn, min: sig.min });
      return fail(span, "formula.error.argCountRange", { name: fn, min: sig.min, max: sig.max });
    }
    const span = { at: node.at, length: node.length };
    const done = (type: FormulaType, args: readonly Checked[]): Checked => ({ kind: "call", fn, type, args, ...span });

    if (fn === "date") {
      const a = node.args[0]!;
      if (a.kind !== "string" || !isFormulaDate(a.value)) return fail(a, "formula.error.dateLiteral");
      return { kind: "literal", type: "date", value: a.value, ...span };
    }
    if (fn === "today") {
      volatile = true;
      return done("date", []);
    }
    if (fn === "isblank" || fn === "count" || fn === "has") {
      const first = walk(node.args[0]!);
      if (first === ERROR) return first;
      if (fn === "isblank") return done("boolean", [first]);
      if (first.type !== "list" && first.type !== "null") return fail(node.args[0]!, "formula.error.argument", { name: fn, index: 1, expected: PHRASE.list, actual: PHRASE[first.type] });
      if (fn === "count") return done("number", [first]);
      if (first.kind === "ref" && first.field.type === "multi_entity") return fail(node.args[0]!, "formula.error.hasLinks");
      const item = argument(fn, node.args[1]!, 2, "text");
      if (item === ERROR) return item;
      if (first.kind === "ref" && item.kind === "literal" && typeof item.value === "string" && first.field.type === "multi_enum" && !choiceKey(first, item.value, item)) return ERROR;
      return done("boolean", [first, item]);
    }

    const args = node.args.map((a) => value(a));
    if (args.some((a) => a === ERROR)) return ERROR;
    const checked = args as Checked[];
    const want = (i: number, type: FormulaType): boolean => {
      const a = checked[i]!;
      if (fits(a.type, type)) return true;
      fail(node.args[i]!, "formula.error.argument", { name: fn, index: i + 1, expected: PHRASE[type], actual: PHRASE[a.type] });
      return false;
    };
    const all = (...types: FormulaType[]) => types.every((t, i) => i >= checked.length || want(i, t));
    switch (fn) {
      case "if": {
        if (!want(0, "boolean")) return ERROR;
        const t = unify(checked[1]!.type, checked[2]!.type);
        if (t === undefined) return fail(span, "formula.error.mixedTypes", { left: NAME[checked[1]!.type], right: NAME[checked[2]!.type] });
        return done(t, checked);
      }
      case "coalesce":
      case "min":
      case "max": {
        let t: FormulaType | undefined = "null";
        for (const a of checked) {
          const next: FormulaType | undefined = unify(t, a.type);
          if (next === undefined) return fail(a, "formula.error.mixedTypes", { left: NAME[t], right: NAME[a.type] });
          t = next;
        }
        if (fn !== "coalesce" && t !== "null" && t !== "number" && t !== "date" && t !== "datetime") return fail(span, "formula.error.unordered", { type: NAME[t] });
        return done(t, checked);
      }
      case "round":
        return all("number", "number") ? done("number", checked) : ERROR;
      case "floor":
      case "ceil":
      case "abs":
        return all("number") ? done("number", checked) : ERROR;
      case "len":
        return all("text") ? done("number", checked) : ERROR;
      case "left":
      case "right":
        return all("text", "number") ? done("text", checked) : ERROR;
      case "contains":
        return all("text", "text") ? done("boolean", checked) : ERROR;
      case "text":
        return all("number", "number") ? done("text", checked) : ERROR;
      case "days_between":
        return all("date", "date") ? done("number", checked) : ERROR;
      case "add_days":
        return all("date", "number") ? done("date", checked) : ERROR;
      case "year":
      case "month":
      case "day":
        return all("date") ? done("number", checked) : ERROR;
      case "seconds_between":
        return all("datetime", "datetime") ? done("number", checked) : ERROR;
    }
    return ERROR;
  }

  function argument(fn: string, node: FormulaNode, index: number, type: FormulaType): Typed {
    const a = value(node);
    if (a === ERROR) return a;
    if (fits(a.type, type)) return a;
    return fail(node, "formula.error.argument", { name: fn, index, expected: PHRASE[type], actual: PHRASE[a.type] });
  }
}

/** Null fits any type. */
function fits(actual: FormulaType, want: FormulaType): boolean {
  return actual === want || actual === "null";
}

function unify(a: FormulaType, b: FormulaType): FormulaType | undefined {
  if (a === "null") return b;
  if (b === "null") return a;
  return a === b ? a : undefined;
}
