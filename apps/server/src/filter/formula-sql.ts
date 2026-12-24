// Compiles a checked formula (ADR-0093) to one parameterized SQL expression for a reader. It must agree with the
// JavaScript evaluator in packages/shared on every shared case: the same null rules, the same number domain, the
// same rounding and date arithmetic (packages/shared/src/formula/runtime.ts holds the JavaScript twin of each rule).
//
// Nothing here may raise on a row's value, or one row would fail a whole page, filter or sort:
// - every number that leaves an operation goes through `num()`, which keeps it inside the domain where no float8
//   operation can overflow or underflow, referencing its operand once (so nesting does not repeat operands);
// - clamps use the strict float8larger / float8smaller (null in, null out), never casts of unbounded numbers;
// - an operand used more than once is bound once in a subquery when it is not a small expression (`bind`).

import {
  CASE_LOWER,
  CASE_UPPER,
  LAST_DAY,
  MAX_DIGITS,
  NUMBER_MAX,
  POW10,
  SCALE_DOWN,
  SCALE_UP,
  type Checked,
  type CheckedFormula,
  type FieldDef,
  type FormulaType,
  type ResolvedFilter,
  type ResultType,
} from "@coreline/shared";
import { compileFilter, fieldValueExpr, isComputedStorage, linkExpressions, type CompileOptions, type StorageResolver } from "./compile.ts";

export interface FormulaCompileOptions {
  /** Alias of the row's table in the surrounding query. */
  alias: string;
  /** Number of parameters already used by the surrounding query. */
  paramOffset?: number;
  /** Row permissions on every hop of a path, as in path filters (ADR-0009). */
  rowFilter?: (entityType: string) => ResolvedFilter | null;
  /** The value of a query field for the reader (ADR-0070), as in compileFilter. */
  computed?: CompileOptions["computed"];
  /** Field rights: if the reader may not read any field the formula reads, the whole value is null (ADR-0093). */
  canRead?: (owner: string, def: FieldDef) => boolean;
  /** What today() is (YYYY-MM-DD, the reader's date in their time zone); default: the UTC date. */
  today?: string;
  /** The formula field served: numbers are rounded to its decimals, as formulaValue does. */
  field?: Pick<FieldDef, "type" | "decimals">;
}

export interface CompiledFormula {
  /** A typed expression: float8, text, boolean, date or timestamptz. */
  sql: string;
  params: unknown[];
  type: ResultType;
}

const SQL_TYPE: Readonly<Record<FormulaType, string>> = {
  number: "float8",
  text: "text",
  boolean: "boolean",
  date: "date",
  datetime: "timestamptz",
  list: "jsonb",
  link: "text",
  file: "jsonb",
  null: "text",
};

const f8 = (n: number): string => `'${String(n)}'::float8`;
const MAX = f8(NUMBER_MAX);
const UP = f8(SCALE_UP);
const DOWN = f8(SCALE_DOWN);
const POWERS = `(ARRAY[${POW10.join(", ")}]::float8[])`;
const FIRST_DAY = "DATE '0001-01-01'";

/** The number domain (runtime.ts normalizeNumber): null from 10^15 or not finite, bits below 2^-500 dropped, no -0. */
function num(x: string): string {
  return `(trunc(NULLIF(NULLIF(LEAST(GREATEST(${x}, -${MAX}), ${MAX}), ${MAX}), -${MAX}) * ${UP}) * ${DOWN} + 0::float8)`;
}

/** A float8 clamped to [lo, hi] and truncated toward zero, as int; null stays null. */
function clampInt(x: string, lo: number, hi: number): string {
  return `float8smaller(float8larger(trunc(${x}), ${f8(lo)}), ${f8(hi)})::int`;
}

/** Text that is small enough to repeat in an expression. */
const isSmall = (sql: string): boolean => sql.length <= 200 && !/\bSELECT\b/.test(sql);

export function compileFormula(formula: CheckedFormula, storage: StorageResolver, options: FormulaCompileOptions): CompiledFormula {
  const params: unknown[] = [];
  const offset = options.paramOffset ?? 0;
  let aliases = 0;
  const param = (value: unknown, cast: string): string => {
    params.push(value);
    return `$${offset + params.length}::${cast}`;
  };
  const type = formula.type;

  if (options.canRead && formula.refs.some((r) => !options.canRead!(r.owner, r.field) || r.steps.some((s) => !options.canRead!(s.from, s.field))))
    return { sql: `NULL::${SQL_TYPE[type]}`, params, type };

  let sql = compile(formula.expr, type);
  if (type === "number" && options.field?.decimals !== undefined) {
    const p = f8(POW10[Math.min(Math.max(Math.trunc(options.field.decimals), 0), MAX_DIGITS)]!);
    sql = bind([sql], ([v]) => num(`sign(${v}) * floor(abs(${v}) * ${p} + 0.5) / ${p}`));
  }
  if (type === "text") sql = `NULLIF(${sql}, '')`;
  return { sql, params, type };

  /** Repeats small operands; binds others once in a subquery (OFFSET 0 keeps the planner from inlining them back). */
  function bind(values: string[], body: (refs: string[]) => string): string {
    if (values.every(isSmall)) return body(values);
    const b = `fb${++aliases}`;
    return `(SELECT ${body(values.map((_, i) => `${b}.v${i}`))} FROM (SELECT ${values.map((v, i) => `${v} AS v${i}`).join(", ")} OFFSET 0) ${b})`;
  }

  /** `want` types a null literal from its context. */
  function compile(e: Checked, want: FormulaType): string {
    switch (e.kind) {
      case "literal":
        if (e.value === null) return `NULL::${SQL_TYPE[want === "null" ? "text" : want]}`;
        if (typeof e.value === "boolean") return e.value ? "TRUE" : "FALSE";
        if (typeof e.value === "number") return param(e.value, "float8");
        return param(e.value, e.type === "date" ? "date" : "text");
      case "ref":
        return ref(e, (expr) => typed(expr, e.type));
      case "negate":
        return num(`-(${compile(e.arg, "number")})`);
      case "not":
        return `(NOT ${compile(e.arg, "boolean")})`;
      case "arith": {
        const a = compile(e.left, "number");
        const b = compile(e.right, "number");
        return num(e.op === "/" ? `(${a}) / NULLIF(${b}, 0::float8)` : `(${a}) ${e.op} (${b})`);
      }
      case "concat":
        return `(COALESCE(${compile(e.left, "text")}, '') || COALESCE(${compile(e.right, "text")}, ''))`;
      case "logic":
        return `(${compile(e.left, "boolean")} ${e.op === "and" ? "AND" : "OR"} ${compile(e.right, "boolean")})`;
      case "compare": {
        const op = e.op === "!=" ? "<>" : e.op;
        return `(${compile(e.left, e.on)} ${op} ${compile(e.right, e.on)})`;
      }
      case "call":
        return call(e, e.type === "null" ? want : e.type);
    }
  }

  /** `t` is the call's type, or the type its context wants when the call can only give null. */
  function call(e: Extract<Checked, { kind: "call" }>, t: FormulaType): string {
    const a = e.args;
    const arg = (i: number, t: FormulaType) => compile(a[i]!, t);
    switch (e.fn) {
      case "if":
        return `(CASE WHEN ${arg(0, "boolean")} THEN ${arg(1, t)} ELSE ${arg(2, t)} END)`;
      case "coalesce":
        return `COALESCE(${a.map((x) => compile(x, t)).join(", ")})`;
      case "min":
      case "max":
        return `${e.fn === "min" ? "LEAST" : "GREATEST"}(${a.map((x) => compile(x, t)).join(", ")})`;
      case "isblank":
        return blank(a[0]!);
      case "round": {
        const d = a.length > 1 ? arg(1, "number") : "0::float8";
        return bind([arg(0, "number"), d], ([x, digits]) => {
          const p = `${POWERS}[${clampInt(digits!, 0, MAX_DIGITS)} + 1]`;
          return num(`sign(${x}) * floor(abs(${x}) * ${p} + 0.5) / ${p}`);
        });
      }
      case "floor":
      case "ceil":
      case "abs":
        return num(`${e.fn}(${arg(0, "number")})`);
      case "len":
        return `char_length(${arg(0, "text")})::float8`;
      case "left":
      case "right":
        return `${e.fn}(${arg(0, "text")}, ${clampInt(arg(1, "number"), 0, 2147483647)})`;
      case "contains": {
        // The fixed case table of runtime.ts, not ILIKE: the collation's case mapping differs from JavaScript's.
        const fold = (t: string) => `translate(${t}, '${CASE_UPPER}', '${CASE_LOWER}')`;
        return `(strpos(${fold(arg(0, "text"))}, ${fold(arg(1, "text"))}) > 0)`;
      }
      case "text":
        return bind([arg(0, "number"), arg(1, "number")], ([x, digits]) => {
          const d = clampInt(digits!, 0, MAX_DIGITS);
          const k = `floor(abs(${x}) * ${POWERS}[${d} + 1] + 0.5)`;
          const s = `lpad(${k}::bigint::text, GREATEST(char_length(${k}::bigint::text), ${d} + 1), '0')`;
          const body = `CASE WHEN ${d} = 0 THEN ${s} ELSE left(${s}, -${d}) || '.' || right(${s}, ${d}) END`;
          return `(CASE WHEN ${k} < ${MAX} THEN (CASE WHEN ${x} < 0 AND ${k} > 0 THEN '-' ELSE '' END) || ${body} END)`;
        });
      case "today":
        return param(options.today ?? new Date().toISOString().slice(0, 10), "date");
      case "date":
        return "NULL::date";
      case "days_between":
        return `(${arg(1, "date")} - ${arg(0, "date")})::float8`;
      case "add_days": {
        const day = `(${arg(0, "date")} - ${FIRST_DAY}) + ${clampInt(arg(1, "number"), -(LAST_DAY + 1), LAST_DAY + 1)}`;
        return `(${FIRST_DAY} + NULLIF(NULLIF(LEAST(GREATEST(${day}, -1), ${LAST_DAY + 1}), -1), ${LAST_DAY + 1}))`;
      }
      case "year":
      case "month":
      case "day":
        return `extract(${e.fn} FROM ${arg(0, "date")})::float8`;
      case "seconds_between":
        return `trunc(extract(epoch FROM ${arg(1, "datetime")}) - extract(epoch FROM ${arg(0, "datetime")}))::float8`;
      case "count": {
        const list = a[0]!;
        if (list.kind !== "ref") return "0::float8";
        return `COALESCE(${ref(list, (x) => `CASE jsonb_typeof(${x}) WHEN 'array' THEN jsonb_array_length(${x}) ELSE 0 END`)}, 0)::float8`;
      }
      case "has": {
        const list = a[0]!;
        if (list.kind !== "ref") return "FALSE";
        const item = arg(1, "text");
        return `COALESCE(${ref(list, (x) => `(${x} @> jsonb_build_array(${item}))`)}, FALSE)`;
      }
    }
  }

  /** isblank: null, empty text, or an empty list; through a broken path, blank. */
  function blank(x: Checked): string {
    if (x.kind !== "ref") {
      const v = compile(x, x.type === "null" ? "text" : x.type);
      return x.type === "text" ? `(COALESCE(${v}, '') = '')` : `(${v} IS NULL)`;
    }
    const inner = (alias: string, owner: string): string => {
      const def = x.field;
      // A query field's latest record (ADR-0097) is read as its id.
      if (x.type === "link") return `(${isComputedStorage(storage.field(owner, def)) ? valueExpr(alias, owner, def) : linkExpressions(storage, alias, owner, def).id} IS NULL)`;
      if (x.type === "file") {
        const s = storage.field(owner, def);
        if (s.kind === "json") return `(COALESCE(${alias}.data->'${safeKey(def.key)}', 'null'::jsonb) IN ('null'::jsonb, '[]'::jsonb, '""'::jsonb))`;
      }
      const v = typed(valueExpr(alias, owner, def), x.type);
      if (x.type === "text") return `(COALESCE(${v}, '') = '')`;
      if (x.type === "list") return `(COALESCE(${v}, '[]'::jsonb) IN ('[]'::jsonb, 'null'::jsonb))`;
      return `(${v} IS NULL)`;
    };
    return x.steps.length ? `COALESCE(${hops(x, 0, options.alias, inner)}, TRUE)` : inner(options.alias, x.owner);
  }

  /** A reference: `inner` turns the field's expression into the value wanted, inside the last hop's subquery. */
  function ref(r: Extract<Checked, { kind: "ref" }>, inner: (expr: string) => string): string {
    return hops(r, 0, options.alias, (alias, owner) => inner(valueExpr(alias, owner, r.field)));
  }

  /**
   * Link hops as nested scalar subqueries (an id is unique, so at most one row): an empty link, a deleted record or
   * a record the reader may not see gives null, as the same path does in a filter.
   */
  function hops(r: Extract<Checked, { kind: "ref" }>, i: number, alias: string, inner: (alias: string, owner: string) => string): string {
    if (i === r.steps.length) return inner(alias, r.owner);
    const step = r.steps[i]!;
    const next = `fx${++aliases}`;
    const link = linkExpressions(storage, alias, step.from, step.field);
    const conds = [`${next}.id = ${link.id}`];
    if (link.type) conds.push(`${link.type} = ${param(step.to, "text")}`);
    conds.push(`${next}.deleted_at IS NULL`);
    const rows = options.rowFilter?.(step.to);
    if (rows) {
      const f = compileFilter(rows, storage, { alias: next, entityType: step.to, paramOffset: offset + params.length, ...(options.computed ? { computed: options.computed } : {}) });
      params.push(...f.params);
      conds.push(f.sql);
    }
    return `(SELECT ${hops(r, i + 1, next, inner)} FROM ${storage.table(step.to)} ${next} WHERE ${conds.join(" AND ")})`;
  }

  function valueExpr(alias: string, owner: string, def: FieldDef): string {
    if (isComputedStorage(storage.field(owner, def))) {
      if (!options.computed) throw new Error(`computed field "${def.key}" needs the reader to be compiled`);
      return options.computed(alias, owner, def, params, offset);
    }
    return fieldValueExpr(storage, alias, owner, def).expr;
  }
}

/** A field's SQL expression as its formula type. */
function typed(expr: string, type: FormulaType): string {
  switch (type) {
    case "number":
      return num(`(${expr})::float8`);
    case "date":
      return `(${expr})::date`;
    case "datetime":
      return `(${expr})::timestamptz`;
    default:
      return expr;
  }
}

function safeKey(key: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(key)) throw new Error(`unsafe field key: ${key}`);
  return key;
}

/**
 * The expression to select for a row's value: dates and date-times as text, so `formulaValue` reads the same text the
 * JavaScript evaluator gives (the driver would turn them into Date objects in the server's zone, with milliseconds).
 */
export function formulaOutputSql(compiled: CompiledFormula): string {
  if (compiled.type === "date") return `to_char(${compiled.sql}, 'YYYY-MM-DD')`;
  if (compiled.type === "datetime") return `to_char(${compiled.sql} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  return compiled.sql;
}
