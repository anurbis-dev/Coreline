// Counting and summarizing records (ADR-0048): the one engine behind the filter panel's counts (/api/group-counts),
// column and group summaries (/api/aggregate), and later charts. A request is one SQL statement: each query (a panel
// section, or a summary request) becomes GROUP BY GROUPING SETS parts joined with UNION ALL, every link hop is a left
// join under the reader's row condition, and multi-value fields are counted per element.

import type pg from "pg";
import { CHOICE_TYPES, LIST_TYPES, NUMBER_TYPES, parseTree, TREE_TOP_TYPES, validateFilter, type FieldDef, type FieldType, type PathStep, type ResolvedCondition } from "@coreline/shared";
import { compileFilter, fieldValueExpr, linkExpressions } from "../filter/compile.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import type { Access } from "../auth/permissions.ts";
import { prepare, QueryError } from "./query.ts";
import { CountsCache } from "./counts-cache.ts";
import { selectiveTypes } from "./query-fields.ts";
import { computedSql, filterComputedTypes, todayIn } from "./computed.ts";

export const DATE_BUCKETS = ["day", "week", "month", "year"] as const;
export type Bucket = (typeof DATE_BUCKETS)[number] | { width: number };

export interface GroupLevel {
  /** A field path in the filter syntax: "status", "entity:shot.sequence", "assignees". */
  field: string;
  bucket?: Bucket;
}

export const AGGREGATE_OPS = ["count", "count_value", "count_empty", "count_distinct", "sum", "avg", "min", "max", "earliest", "latest", "breakdown", "percent"] as const;
export type AggregateOp = (typeof AGGREGATE_OPS)[number];

export interface AggregateSpec {
  key?: string;
  op: AggregateOp;
  field?: string;
  /** percent: the values counted (statuses, choices, or true / false). */
  values?: unknown[];
}

/** A one-level grouping of its own, for facets: many share one scan of the same records. */
export interface FacetLevel extends GroupLevel {
  limit?: number;
  order?: "value" | "count";
}

export interface AggregateQuery {
  filter?: unknown;
  /** Nested group levels: each level groups within the one before. */
  groupBy?: readonly GroupLevel[];
  /** Independent one-level groupings of the same records (not with groupBy); results come in `facets`. */
  facets?: readonly FacetLevel[];
  aggregates?: readonly AggregateSpec[];
  /** Most groups kept per level. */
  limit?: number;
  /** Order of groups in a level: by value (default, empty last) or by count, largest first. */
  order?: "value" | "count";
}

export interface AggregateGroup {
  by: unknown[];
  count: number;
  values: Record<string, unknown>;
}

export interface AggregateResult {
  /** Records matching the filter, each counted once. */
  count: number;
  values: Record<string, unknown>;
  /** One row per group at every level, ordered level by level; a row's level is `by.length`. */
  groups: AggregateGroup[];
  truncated: boolean;
  /** With `facets`: the groups of each, in order. */
  facets?: Array<{ groups: AggregateGroup[]; truncated: boolean }>;
}

export const MAX_LEVELS = 3;
export const MAX_FACETS = 20;
/** Parts of one request run on this many pool connections at once. */
const PARALLEL_PARTS = 4;
export const MAX_AGGREGATES = 20;
export const MAX_QUERIES = 20;
export const DEFAULT_GROUP_LIMIT = 1000;
export const MAX_GROUP_LIMIT = 5000;
export const BREAKDOWN_LIMIT = 100;
const UNCUT = 1_000_000_000;

/** Single-value field types that can be grouped without a bucket. */
const GROUPABLE: ReadonlySet<FieldType> = new Set(["text", "url", "email", "color", ...NUMBER_TYPES, "checkbox", "date", "enum", "status", "entity"]);
const ORDERED: ReadonlySet<FieldType> = new Set([...NUMBER_TYPES, "date", "datetime", "text", "url", "email"]);
const DATES: ReadonlySet<FieldType> = new Set(["date", "datetime"]);
const BREAKDOWN: ReadonlySet<FieldType> = new Set([...CHOICE_TYPES, "checkbox", "text", "color", "entity", ...LIST_TYPES]);
const PERCENT: ReadonlySet<FieldType> = new Set([...CHOICE_TYPES, "checkbox"]);

/** The key an aggregate's value is returned under. */
export function aggregateKey(a: AggregateSpec): string {
  return a.key ?? (a.field ? `${a.field}:${a.op}` : a.op);
}

/** Which field types an operation takes; count takes no field. */
function opAllows(op: AggregateOp, t: FieldType): boolean {
  switch (op) {
    case "count":
      return false;
    case "count_value":
    case "count_empty":
      return true;
    case "count_distinct":
      return GROUPABLE.has(t) || LIST_TYPES.has(t) || t === "datetime";
    case "sum":
    case "avg":
      return NUMBER_TYPES.has(t);
    case "min":
    case "max":
      return ORDERED.has(t);
    case "earliest":
    case "latest":
      return DATES.has(t);
    case "breakdown":
      return BREAKDOWN.has(t);
    case "percent":
      return PERCENT.has(t);
  }
}

/** A value read from SQL as JSON, in the form records carry it. */
type Normalize = (v: unknown) => unknown;
const asIs: Normalize = (v) => v ?? null;
/** Date-times as ISO instants; microseconds, which a Date would drop, are kept (as the pool's parser does). */
const instant: Normalize = (v) => {
  if (v === null || v === undefined) return null;
  const micro = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{4,6})\+00:00$/.exec(v as string);
  return micro ? `${micro[1]}${micro[2]}Z` : new Date(v as string).toISOString();
};

/**
 * A value as native SQL columns, so grouping, ordering and DISTINCT never compare JSON; it is turned into JSON once
 * per group. A link is two columns (id, type).
 */
interface Native {
  cols: string[];
  /** JSON of the value from references to its grouped columns. */
  json(refs: string[]): string;
  /** The record has a value. */
  present: string;
  def: FieldDef;
  /** For list fields: the jsonb array, counted per element through an unnest join. */
  list?: string;
  normalize: Normalize;
}

const scalarJson = (refs: string[]) => `to_jsonb(${refs[0]})`;
const linkJson = (refs: string[]) => `CASE WHEN ${refs[0]} IS NULL THEN NULL ELSE jsonb_build_object('type', ${refs[1]}, 'id', ${refs[0]}) END`;

/** One grouping set of a query: the columns it groups by, the unnest joins it needs, and what reads its rows. */
interface GroupSet {
  id: number;
  query: number;
  /** Grouped columns by name: g<chain>x<level> for levels, b<j> for breakdowns. */
  cols: string[];
  /** Unnest joins (aliases) it needs; sets with the same joins share one SQL part. */
  unnests: string[];
  /** Level rows (0 = totals) make the groups; breakdowns and list distinct counts fill them in. */
  roles: Role[];
  cap: number;
  byCount: boolean;
}
type Role =
  | { kind: "level"; chain: number; level: number; cap: number }
  | { kind: "breakdown"; chain: number; agg: number; col: number; level: number }
  | { kind: "distinct"; chain: number; agg: number; level: number };

interface Part {
  sets: GroupSet[];
  /**
   * A rough cost, to start the costliest parts first: on a few connections the panel takes as long as its last part
   * to finish, so a long part started last makes the whole wait for it.
   */
  weight: number;
  /** Renders the part with the statement's column shape. */
  render(shape: { levels: number; breakdowns: number; aggs: number }): string;
}

/**
 * Runs several aggregate queries over one entity type. Hidden types, fields and records follow the reader's
 * permissions (ADR-0009): fields must be visible, hops to records the reader may not see give empty values, and the
 * reader's row condition applies to the counted records. With a pool, the SQL parts run on a few connections at once;
 * with one client, they are one statement.
 */
export async function runAggregates(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; timeZone?: string; queries: readonly AggregateQuery[] },
  access?: Access,
): Promise<AggregateResult[]> {
  const view = access?.schema ?? schema;
  const type = view.types.get(input.type);
  if (!type) throw new QueryError(`unknown entity type "${input.type}"`);
  if (!Array.isArray(input.queries) || input.queries.length === 0 || input.queries.length > MAX_QUERIES) throw new QueryError(`expected 1 to ${MAX_QUERIES} queries`);
  const timeZone = input.timeZone ?? "UTC";
  // Query fields of the type itself that the queries group by or summarize (ADR-0070): under a selective row condition
  // on their child type, one grouped pass over the reader's children instead of a lookup per record.
  const own = (input.queries ?? []).flatMap((q) => [
    ...(Array.isArray(q?.groupBy) ? q.groupBy : []),
    ...(Array.isArray(q?.facets) ? q.facets : []),
    ...(Array.isArray(q?.aggregates) ? q.aggregates : []),
  ]);
  const fieldsNamed = own.map((l) => (typeof l === "string" ? l : (l as { field?: unknown } | null)?.field)).filter((f): f is string => typeof f === "string");
  const selective = await selectiveTypes(db, schema, access, input.type, fieldsNamed.map((field) => ({ field })));
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new QueryError(`unknown time zone "${timeZone}"`);
  }

  const params: unknown[] = [];
  const param = (value: unknown, cast: string): string => {
    params.push(value);
    return `$${params.length}::${cast}`;
  };
  const storage = schema.storage;
  const parts: Part[] = [];
  const allSets: GroupSet[] = [];
  const plans: Array<{ keys: string[]; ops: AggregateOp[]; listDistinct: boolean[]; normalize: Map<string, Normalize>; facets: boolean; chains: number }> = [];
  const shape = { levels: 0, breakdowns: 0, aggs: 0 };

  for (const [qi, q] of input.queries.entries()) {
    const at = input.queries.length > 1 ? `query ${qi}: ` : "";
    const aggs = q.aggregates ?? [];
    if (q.groupBy !== undefined && q.facets !== undefined) throw new QueryError(`${at}give groupBy or facets, not both`);
    if (q.groupBy !== undefined && (!Array.isArray(q.groupBy) || q.groupBy.length > MAX_LEVELS)) throw new QueryError(`${at}at most ${MAX_LEVELS} group levels`);
    // Ordered by count, a nested level's groups can only be cut once their parents' order is known, which SQL here
    // does not do: every child of every parent would come back. Nested levels are ordered by value.
    if (q.order === "count" && (q.groupBy?.length ?? 0) > 1) throw new QueryError(`${at}order "count" works with one group level`);
    if (q.facets !== undefined && (!Array.isArray(q.facets) || q.facets.length === 0 || q.facets.length > MAX_FACETS)) throw new QueryError(`${at}expected 1 to ${MAX_FACETS} facets`);
    if (!Array.isArray(aggs) || aggs.length > MAX_AGGREGATES) throw new QueryError(`${at}at most ${MAX_AGGREGATES} aggregates`);
    const checkLimit = (limit: unknown, where: string) => {
      if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_GROUP_LIMIT)) throw new QueryError(`${at}${where}limit must be 1..${MAX_GROUP_LIMIT}`);
    };
    const checkOrder = (order: unknown, where: string) => {
      if (order !== undefined && order !== "value" && order !== "count") throw new QueryError(`${at}${where}order must be "value" or "count"`);
    };
    checkLimit(q.limit, "");
    checkOrder(q.order, "");
    // A chain is a list of nested levels: groupBy is one chain, each facet is a chain of one level.
    const chains: Array<{ levels: GroupLevel[]; limit: number; byCount: boolean }> = q.facets
      ? q.facets.map((f: FacetLevel, c: number) => {
          checkLimit(f?.limit, `facet ${c}: `);
          checkOrder(f?.order, `facet ${c}: `);
          return { levels: [f], limit: f?.limit ?? q.limit ?? DEFAULT_GROUP_LIMIT, byCount: (f?.order ?? q.order) === "count" };
        })
      : [{ levels: [...(q.groupBy ?? [])], limit: q.limit ?? DEFAULT_GROUP_LIMIT, byCount: q.order === "count" }];

    // The counted records: the same WHERE as /api/query, numbered after the parameters used so far.
    const base = prepare(schema, { type: type.key, ...(q.filter !== undefined ? { filter: q.filter } : {}), timeZone }, access, params.length);
    params.push(...base.params);

    // Link hops, shared by every value of this query that goes through the same links.
    const hops = new Map<string, { alias: string; sql: string }>();
    const hop = (steps: readonly PathStep[]): { alias: string; owner: string } => {
      let alias = "t";
      let owner = type.key;
      let chain = "";
      for (const step of steps) {
        chain += `.${step.field.key}:${step.to}`;
        let j = hops.get(chain);
        if (!j) {
          const a = `h${hops.size + 1}`;
          const inner = `${a}i`;
          const link = linkExpressions(storage, alias, owner, step.field);
          const conds = [`${inner}.id = ${link.id}`];
          if (link.type) conds.push(`${link.type} = ${param(step.to, "text")}`);
          conds.push(`${inner}.deleted_at IS NULL`);
          // The reader's row condition on the linked type: a record they may not see reads as no record.
          const rows = access?.rows(step.to, "view") ?? null;
          if (rows === "deny") conds.push("FALSE");
          else if (rows) {
            const c = compileFilter(rows, storage, { alias: inner, entityType: step.to, paramOffset: params.length });
            params.push(...c.params);
            conds.push(c.sql);
          }
          j = { alias: a, sql: `LEFT JOIN LATERAL (SELECT ${inner}.* FROM ${storage.table(step.to)} ${inner} WHERE ${conds.join(" AND ")}) ${a} ON TRUE` };
          hops.set(chain, j);
        }
        alias = j.alias;
        owner = step.to;
      }
      return { alias, owner };
    };
    const resolve = (path: unknown, where: string): ResolvedCondition => {
      if (typeof path !== "string" || path === "") throw new QueryError(`${at}${where}: expected a field path`);
      const v = validateFilter({ field: path, op: "is_null" }, view.schema, type.key);
      if (!v.ok) throw new QueryError(`${at}${where}: ${v.errors.map((e) => e.message).join("; ")}`);
      return v.filter as ResolvedCondition;
    };
    const valueOf = (c: ResolvedCondition): Native => {
      const { alias, owner } = hop(c.steps);
      const def = c.field;
      // A computed field (ADR-0070, ADR-0093) groups and sums by the reader's own value: the expression shown, filtered
      // and sorted by.
      if (def.computed) {
        const joins: string[] = [];
        const value = computedSql({ schema, access, params, timeZone }, alias, owner, def, c.steps.length ? {} : { joins, scope: { table: type.table, where: base.where }, selective });
        // A grouped pass is a join like a hop: a part takes it only when one of its columns reads it.
        for (const sql of joins) hops.set(`query:${hops.size}`, { alias: /\) (qf\d+g) ON /.exec(sql)![1]!, sql });
        // Through a link, no linked record (or one the reader may not see) is no value, not a count of 0.
        const expr = c.steps.length ? `(CASE WHEN ${alias}.id IS NULL THEN NULL ELSE ${value} END)` : value;
        // A query field's latest record (ADR-0097) groups as a link: its id and its one target type.
        if (def.type === "entity") return { cols: [expr, param(def.targets?.[0] ?? "", "text")], json: linkJson, present: `${expr} IS NOT NULL`, def, normalize: asIs };
        return { cols: [expr], json: scalarJson, present: `${expr} IS NOT NULL`, def, normalize: def.type === "datetime" ? instant : asIs };
      }
      if (def.type === "entity") {
        const link = linkExpressions(storage, alias, owner, def);
        const t = link.type ?? param(def.targets?.[0] ?? "", "text");
        return { cols: [link.id, t], json: linkJson, present: `${link.id} IS NOT NULL`, def, normalize: asIs };
      }
      const { expr } = fieldValueExpr(storage, alias, owner, def);
      if (LIST_TYPES.has(def.type)) return { cols: [expr], json: scalarJson, present: `(jsonb_typeof(${expr}) = 'array' AND jsonb_array_length(${expr}) > 0)`, def, list: expr, normalize: asIs };
      return { cols: [expr], json: scalarJson, present: `${expr} IS NOT NULL`, def, normalize: def.type === "datetime" ? instant : asIs };
    };

    // Unnest joins: a list's elements, one row each; an empty list gives one row with no value. Lists hold no
    // duplicates (the write path drops them, values.ts), so a record counts once per value without a DISTINCT.
    const unnests = new Map<string, { alias: string; sql: string; list: string; element: string }>();
    const elementsOf = (v: Native, path: string): Native & { unnest: string } => {
      let u = unnests.get(path);
      const link = v.def.type === "multi_entity";
      if (!u) {
        const a = `u${unnests.size + 1}`;
        const list = v.list!;
        const element = link ? `(e.x->>'id')::bigint AS c0, (e.x->>'type') AS c1` : `(e.x #>> '{}') AS c0`;
        u = { alias: a, sql: unnestJoin(a, list, element), list, element };
        unnests.set(path, u);
      }
      const cols = link ? [`${u.alias}.c0`, `${u.alias}.c1`] : [`${u.alias}.c0`];
      return { cols, json: link ? linkJson : scalarJson, present: `${cols[0]} IS NOT NULL`, def: v.def, normalize: asIs, unnest: u.alias };
    };

    const normalize = new Map<string, Normalize>();
    /**
     * Inner columns: name and SQL, and the unnest join they need. A bucket over a field with few distinct values also
     * has its raw value and the bucket over it, so counts alone can count records per raw value first.
     */
    const inner: Array<{ name: string; sql: string; unnest?: string; raw?: { sql: string; bucket: (ref: string) => string } }> = [];
    /** Per chain and level: native column names, how to make JSON of them, and the unnest join of a list level. */
    const levelCols: Array<Array<{ names: string[]; json: (refs: string[]) => string; unnest?: string }>> = [];
    for (const [ci, chain] of chains.entries()) {
      const cols: (typeof levelCols)[number] = [];
      levelCols.push(cols);
      for (const [i, level] of chain.levels.entries()) {
        const where = q.facets ? `facet ${ci}` : `groupBy ${i}`;
        const spec = typeof level === "string" ? { field: level as string } : level;
        if (!spec || typeof spec !== "object") throw new QueryError(`${at}${where}: expected a field path or { field, bucket }`);
        const c = resolve(spec.field, where);
        const t = c.field.type;
        let v = valueOf(c);
        let unnest: string | undefined;
        let raw: { sql: string; bucket: (ref: string) => string } | undefined;
        if (spec.bucket !== undefined) {
          const b = spec.bucket;
          const e = v.cols[0]!;
          if (DATES.has(t)) {
            if (typeof b !== "string" || !(DATE_BUCKETS as readonly string[]).includes(b)) throw new QueryError(`${at}${where}: a date bucket is one of ${DATE_BUCKETS.join(", ")}`);
            const tz = t === "datetime" ? param(timeZone, "text") : "";
            const of = (r: string) => {
              const local = t === "datetime" ? `(${r} AT TIME ZONE ${tz})` : `(${r})::date`;
              return b === "day" ? `(${local})::date` : `date_trunc('${b}', ${local})::date`;
            };
            v = { ...v, cols: [of(e)], normalize: asIs };
            // A project's dates are a few hundred days; its date-times are nearly all distinct, so counting per raw
            // value first would only add a pass.
            if (t === "date") raw = { sql: e, bucket: of };
          } else if (NUMBER_TYPES.has(t)) {
            const width = typeof b === "object" && b !== null ? (b as { width?: unknown }).width : undefined;
            if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) throw new QueryError(`${at}${where}: a number bucket is { "width": n } with n > 0`);
            const w = param(width, "numeric");
            const of = (r: string) => `floor((${r}) / ${w}) * ${w}`;
            v = { ...v, cols: [of(e)] };
            if (aggs.length === 0 && (await fewValues(db, storage, hop(c.steps).owner, c.field))) raw = { sql: e, bucket: of };
          } else throw new QueryError(`${at}${where}: buckets apply to date, date-time and number fields`);
        } else if (LIST_TYPES.has(t)) {
          const el = elementsOf(v, spec.field);
          v = el;
          unnest = el.unnest;
        } else {
          if (t === "datetime") throw new QueryError(`${at}${where}: group date-times by a bucket (day, week, month, year)`);
          if (!GROUPABLE.has(t)) throw new QueryError(`${at}${where}: cannot group by ${t} field "${c.field.key}"`);
        }
        const names = v.cols.map((col, m) => {
          // Two facets on the same value share its columns.
          const name = `g${ci}x${i}_${m}`;
          inner.push({ name, sql: col, ...(unnest ? { unnest } : {}), ...(raw && v.cols.length === 1 ? { raw } : {}) });
          return name;
        });
        cols.push({ names, json: v.json, ...(unnest ? { unnest } : {}) });
        normalize.set(`g${ci}x${i}`, v.normalize);
      }
    }
    const depth = Math.max(0, ...chains.map((c) => c.levels.length));

    // Aggregates: inner input columns and the aggregate over them (per part: list ones only where their join is).
    const keys: string[] = [];
    const ops: AggregateOp[] = [];
    const listDistinct: boolean[] = [];
    const outer: Array<(own: Set<string>) => string | null> = [];
    const breakdowns: Array<{ agg: number; names: string[]; json: (refs: string[]) => string; unnest?: string }> = [];
    const distinctLists: Array<{ agg: number; unnest: string }> = [];
    for (const [k, a] of aggs.entries()) {
      const where = `aggregate ${k}`;
      if (!a || typeof a !== "object" || !(AGGREGATE_OPS as readonly string[]).includes(a.op)) throw new QueryError(`${at}${where}: op must be one of ${AGGREGATE_OPS.join(", ")}`);
      const key = aggregateKey(a);
      if (keys.includes(key)) throw new QueryError(`${at}${where}: key "${key}" is used twice`);
      if (key === "__proto__" || key === "constructor" || key === "prototype") throw new QueryError(`${at}${where}: "${key}" cannot be a key`);
      if (a.values !== undefined && a.op !== "percent") throw new QueryError(`${at}${where}: "values" goes with percent only`);
      keys.push(key);
      ops.push(a.op);
      listDistinct.push(false);
      if (a.op === "count") {
        if (a.field !== undefined) throw new QueryError(`${at}${where}: count takes no field`);
        outer.push(() => "count(*)");
        continue;
      }
      const c = resolve(a.field, where);
      if (!opAllows(a.op, c.field.type)) throw new QueryError(`${at}${where}: ${a.op} does not apply to ${c.field.type} field "${c.field.key}"`);
      const v = valueOf(c);
      const vk = `v${k}`;
      normalize.set(`a${k}`, a.op === "min" || a.op === "max" || a.op === "earliest" || a.op === "latest" ? v.normalize : asIs);
      switch (a.op) {
        case "count_value":
        case "count_empty":
          inner.push({ name: vk, sql: `(${v.present})` });
          outer.push(() => (a.op === "count_value" ? `count(*) FILTER (WHERE x.${vk})` : `count(*) FILTER (WHERE x.${vk} IS NOT TRUE)`));
          break;
        case "count_distinct": {
          // Its own unnest, apart from a level's of the same list, so a group's records' other elements count too.
          const el = v.list ? elementsOf(v, `aggregate:${a.field as string}`) : null;
          const cols = el ? el.cols : v.cols;
          const names = cols.map((col, m) => {
            inner.push({ name: `${vk}_${m}`, sql: col, ...(el ? { unnest: el.unnest } : {}) });
            return `x.${vk}_${m}`;
          });
          // A row with any column is not null as a row, so empty values are filtered out explicitly.
          const sql = `count(DISTINCT ${names.length > 1 ? `(${names.join(", ")})` : names[0]}) FILTER (WHERE ${names[0]} IS NOT NULL)`;
          if (el) {
            listDistinct[k] = true;
            distinctLists.push({ agg: k, unnest: el.unnest });
            outer.push((own) => (own.has(el.unnest) ? sql : null));
          } else outer.push(() => sql);
          break;
        }
        case "sum":
        case "avg":
        case "min":
        case "max":
        case "earliest":
        case "latest":
          inner.push({ name: vk, sql: v.cols[0]! });
          outer.push(() => `${a.op === "earliest" ? "min" : a.op === "latest" ? "max" : a.op}(x.${vk})`);
          break;
        case "percent": {
          if (!Array.isArray(a.values) || a.values.length === 0 || a.values.length > 100) throw new QueryError(`${at}${where}: percent needs "values", 1 to 100 of them`);
          for (const value of a.values) {
            const check = validateFilter({ field: a.field, op: "is", value }, view.schema, type.key);
            if (!check.ok) throw new QueryError(`${at}${where}: ${check.errors.map((e) => e.message).join("; ")}`);
          }
          const cast = c.field.type === "checkbox" ? "boolean" : "text";
          inner.push({ name: vk, sql: `(${v.cols[0]} = ANY (${param(a.values, `${cast}[]`)}))` });
          outer.push(() => `100.0 * count(*) FILTER (WHERE x.${vk}) / NULLIF(count(*), 0)`);
          break;
        }
        case "breakdown": {
          const j = breakdowns.length;
          const el = v.list ? elementsOf(v, `aggregate:${a.field as string}`) : null;
          const src = el ?? v;
          const names = src.cols.map((col, m) => {
            inner.push({ name: `b${j}_${m}`, sql: col, ...(el ? { unnest: el.unnest } : {}) });
            return `b${j}_${m}`;
          });
          breakdowns.push({ agg: k, names, json: src.json, ...(el ? { unnest: el.unnest } : {}) });
          normalize.set(`b${j}`, src.normalize);
          outer.push(() => null);
          break;
        }
      }
    }
    shape.levels = Math.max(shape.levels, depth);
    shape.breakdowns = Math.max(shape.breakdowns, breakdowns.length);
    shape.aggs = Math.max(shape.aggs, aggs.length);
    plans.push({ keys, ops, listDistinct, normalize, facets: q.facets !== undefined, chains: chains.length });

    // Grouping sets: totals; per chain every level prefix, the breakdowns and list distinct counts at every level.
    const mine: GroupSet[] = [];
    const prefix = (ci: number, n: number) => levelCols[ci]!.slice(0, n).map((_, i) => `g${ci}x${i}`);
    const prefixUnnests = (ci: number, n: number) => levelCols[ci]!.slice(0, n).flatMap((l) => (l.unnest ? [l.unnest] : []));
    const add = (cols: string[], unnestList: string[], role: Role, cap: number, byCount: boolean) => {
      const unnestKey = [...new Set(unnestList)].sort();
      // The same columns over the same joins is one set; another reader of it adds no SQL.
      const same = mine.find((s) => s.cols.join() === cols.join() && s.unnests.join() === unnestKey.join());
      if (same) {
        same.roles.push(role);
        same.cap = Math.max(same.cap, cap);
        same.byCount ||= byCount;
        return;
      }
      const s: GroupSet = { id: allSets.length + 1, query: qi, cols, unnests: unnestKey, roles: [role], cap, byCount };
      allSets.push(s);
      mine.push(s);
    };
    add([], [], { kind: "level", chain: 0, level: 0, cap: 1 }, 1, false);
    chains.forEach((chain, ci) => {
      for (let n = 1; n <= chain.levels.length; n++) add(prefix(ci, n), prefixUnnests(ci, n), { kind: "level", chain: ci, level: n, cap: chain.limit }, chain.limit, chain.byCount);
      breakdowns.forEach((b, j) => {
        for (let n = ci === 0 ? 0 : 1; n <= chain.levels.length; n++)
          add([...prefix(ci, n), `b${j}`], [...prefixUnnests(ci, n), ...(b.unnest ? [b.unnest] : [])], { kind: "breakdown", chain: ci, agg: b.agg, col: j, level: n }, BREAKDOWN_LIMIT, true);
      });
      // Distinct counts are read into the groups the level rows made, so they are not cut themselves.
      for (const d of distinctLists)
        for (let n = ci === 0 ? 0 : 1; n <= chain.levels.length; n++) add(prefix(ci, n), [...prefixUnnests(ci, n), d.unnest], { kind: "distinct", chain: ci, agg: d.agg, level: n }, UNCUT, false);
    });

    // One SQL part per distinct set of unnest joins, all its sets in one GROUPING SETS pass.
    // Facets each get their own parts too: at project scale the cost is hashing rows into groups, not reading them,
    // so separate parts on separate connections finish sooner than one pass with many grouping sets.
    const byJoins = new Map<string, GroupSet[]>();
    const chainOf = (s: GroupSet) => (q.facets ? Math.max(0, ...s.roles.map((r) => r.chain)) : 0);
    for (const s of mine) {
      const key = `${chainOf(s)}|${s.unnests.join()}`;
      byJoins.set(key, [...(byJoins.get(key) ?? []), s]);
    }
    const colNames = (c: string): string[] => {
      if (c[0] === "b") return breakdowns[Number(c.slice(1))]!.names;
      const [ci, i] = c.slice(1).split("x").map(Number) as [number, number];
      return levelCols[ci]![i]!.names;
    };
    // GROUPING() takes at most 31 columns: sets beyond that go into another part over the same joins.
    const chunks: GroupSet[][] = [];
    for (const sets of byJoins.values()) {
      let chunk: GroupSet[] = [];
      for (const s of sets) {
        const natives = new Set([...chunk, s].flatMap((x) => x.cols.flatMap(colNames)));
        if (chunk.length && natives.size > 31) {
          chunks.push(chunk);
          chunk = [];
        }
        chunk.push(s);
      }
      if (chunk.length) chunks.push(chunk);
    }
    for (const group of chunks) {
      const own = new Set(group[0]!.unnests);
      const used = [...new Set(group.flatMap((s) => s.cols))];
      const usedNatives = used.flatMap(colNames);
      const where = base.where.length ? `WHERE ${base.where.join(" AND ")}` : "";
      // Only the link hops this part's columns go through (and the hops those go through): an unused hop would still
      // read the link column of every row and keep a section over an indexed column from reading the index alone.
      const partCols = inner.filter((c) => (!c.unnest || own.has(c.unnest)) && (c.name[0] === "v" || usedNatives.includes(c.name)));
      const reads = [...partCols.map((c) => c.sql), ...[...unnests.values()].filter((u) => own.has(u.alias)).map((u) => u.list)].join(" ");
      const hopList = [...hops.values()];
      const wanted = new Set<string>();
      for (let k = hopList.length - 1; k >= 0; k--) {
        const h = hopList[k]!;
        const refs = `${reads} ${hopList.filter((x) => wanted.has(x.alias)).map((x) => x.sql).join(" ")}`;
        if (new RegExp(`\\b${h.alias}\\.`).test(refs)) wanted.add(h.alias);
      }
      const hopJoins = hopList.filter((h) => wanted.has(h.alias)).map((h) => h.sql);
      // Counts alone over a list: the records are first counted per distinct list value (a project's tasks share a few
      // hundred assignee lists, a handful of tag lists), and only those lists are unnested, each element weighing its
      // list's count. Unnesting every record's list cost most of a cold panel (docs/benchmarks/2026-12-15-counts.md).
      // The same for a bucket over a field with few distinct values (a date, a bid): the records are counted per raw
      // value, and the bucket is worked out once per value instead of once per record.
      // Lists are grouped as text: hashing and comparing jsonb values costs more than printing them.
      const needed = new Set(usedNatives);
      const plain = inner.filter((c) => !c.unnest && needed.has(c.name));
      const preCounted = aggs.length === 0 && (own.size > 0 || hopJoins.length > 0 || plain.some((c) => c.raw));
      let from: string;
      if (preCounted) {
        const lists = [...unnests.values()].filter((u) => own.has(u.alias));
        // Link hops after the count, too: the records are counted per link column (a project's 100k tasks are on
        // 12k shots), and each linked record is looked up once. Only when the hops start from stored columns
        // (grouping by a whole JSONB data column would cost more) and no list here is read through them.
        const onHop = (sql: string) => [...wanted].some((a) => new RegExp(`\\b${a}\\.`).test(sql));
        const rootRefs = [...new Set(hopJoins.flatMap((j) => [...j.matchAll(/\bt\.("[^"]+"|\w+)/g)].map((m) => m[0])))];
        const lift = hopJoins.length > 0 && rootRefs.every((r) => r.startsWith('t."')) && !lists.some((u) => onHop(u.list));
        const before = lift ? plain.filter((c) => !onHop(c.sql)) : plain;
        const after = lift ? plain.filter((c) => onHop(c.sql)) : [];
        const grouped = [
          ...before.map((c) => (c.raw ? `${c.raw.sql} AS ${c.name}_r` : `${c.sql} AS ${c.name}`)),
          ...(lift ? rootRefs.map((r, k) => `${r} AS _h${k}`) : []),
          ...lists.map((u) => `(${u.list})::text AS ${u.alias}_l`),
        ];
        const pre = `SELECT ${grouped.join(", ")}, count(*) AS _n FROM "${type.table}" t ${lift ? "" : hopJoins.join(" ")} ${where} GROUP BY ${grouped.map((_, i) => i + 1).join(", ")}`;
        const outerHops = lift ? hopJoins.map((j) => rootRefs.reduce((sql, r, k) => sql.replace(new RegExp(`\\b${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"), `p._h${k}`), j)) : [];
        const cols = [
          ...before.map((c) => (c.raw ? `${c.raw.bucket(`p.${c.name}_r`)} AS ${c.name}` : `p.${c.name}`)),
          ...after.map((c) => `${c.sql} AS ${c.name}`),
          ...inner.filter((c) => c.unnest && own.has(c.unnest)).map((c) => `${c.sql} AS ${c.name}`),
          "p._n",
        ];
        from = `SELECT ${cols.join(", ")} FROM (${pre}) p ${outerHops.join(" ")} ${lists.map((u) => unnestJoin(u.alias, `(p.${u.alias}_l)::jsonb`, u.element)).join(" ")} OFFSET 0`;
      } else {
        // Only the columns the sets read: a section over an indexed column then reads the index alone, not the rows.
        // Aggregate inputs (v…) are read by every set; level and breakdown columns (g…, b…) only by the sets that group by them.
        const innerCols = inner.filter((c) => (!c.unnest || own.has(c.unnest)) && (c.name[0] === "v" || needed.has(c.name))).map((c) => `${c.sql} AS ${c.name}`);
        if (innerCols.length === 0) innerCols.push("1 AS _one");
        const joins = [...hopJoins, ...[...unnests.values()].filter((u) => own.has(u.alias)).map((u) => u.sql)];
        // OFFSET 0 keeps the subquery from being flattened: flattened, two columns with the same expression (a level and
        // a breakdown of the same field) would become one grouping expression and the sets could not be told apart.
        from = `SELECT ${innerCols.join(", ")} FROM "${type.table}" t ${joins.join(" ")} ${where} OFFSET 0`;
      }
      const countExpr = preCounted ? "sum(x._n)::bigint" : "count(*)";
      // GROUPING() of every grouped column tells the sets apart: a bit is 1 for a column the set does not group by.
      const sExpr = usedNatives.length
        ? `CASE GROUPING(${usedNatives.map((c) => `x.${c}`).join(", ")}) ${group.map((s) => `WHEN ${groupingMask(usedNatives, s.cols.flatMap(colNames))} THEN ${s.id}`).join(" ")} END`
        : `${group[0]!.id}`;
      const groupBy = usedNatives.length ? `GROUP BY GROUPING SETS (${group.map((s) => `(${s.cols.flatMap(colNames).map((c) => `x.${c}`).join(", ")})`).join(", ")})` : "";
      // Rows are cut per parent: a level n group among the groups of its level n - 1 parent, a breakdown or distinct
      // count within its group. So the partition holds the parent's level values.
      const prefixOf = (s: GroupSet): number => Math.max(0, ...s.roles.map((r) => (r.kind === "level" ? r.level - 1 : r.level)));
      const partition = [sExpr];
      chains.forEach((chain, ci) => {
        for (let i = 0; i < chain.levels.length; i++) {
          const ids = group.filter((s) => s.roles.some((r) => r.chain === ci) && prefixOf(s) > i).map((s) => s.id);
          if (ids.length) partition.push(...levelCols[ci]![i]!.names.map((c) => `CASE WHEN ${sExpr} IN (${ids.join(", ")}) THEN x.${c} END`));
        }
      });
      // In a chain ordered by value, a row whose first-level group is beyond the limit has no kept ancestor: dropped
      // here, so nested levels and breakdowns of thousands of groups do not all come back.
      const firstLevel = chains.flatMap((chain, ci) => (chain.levels.length && !chain.byCount ? levelCols[ci]![0]!.names.filter((c) => usedNatives.includes(c)).map((c) => `x.${c} ASC NULLS LAST`) : []));
      const rankedChain = (s: GroupSet): number | null => {
        const r = s.roles.find((x) => x.level >= 1);
        return r && !chains[r.chain]!.byCount ? r.chain : null;
      };
      const ranked = group.filter((s) => rankedChain(s) !== null);
      const rootCaps = ranked.length ? `CASE s ${ranked.map((s) => `WHEN ${s.id} THEN ${chains[rankedChain(s)!]!.limit + 1}`).join(" ")} ELSE ${UNCUT} END` : `${UNCUT}`;
      const counted = group.filter((s) => s.byCount).map((s) => s.id);
      const order = [...(counted.length ? [`CASE WHEN ${sExpr} IN (${counted.join(", ")}) THEN -${countExpr} END`] : []), ...usedNatives.map((c) => `x.${c} ASC NULLS LAST`)];
      const caps = `CASE s ${group.map((s) => `WHEN ${s.id} THEN ${s.cap + 1}`).join(" ")} END`;
      // Level i of the output: the one chain grouped in a set (the others' columns are null there).
      const levelJson = (i: number): string | null => {
        const list = chains.flatMap((_, ci) => (used.includes(`g${ci}x${i}`) ? [levelCols[ci]![i]!.json(levelCols[ci]![i]!.names.map((c) => `x.${c}`))] : []));
        return list.length === 0 ? null : list.length === 1 ? list[0]! : `COALESCE(${list.join(", ")})`;
      };
      const bkJson = (j: number) => (used.includes(`b${j}`) ? breakdowns[j]!.json(breakdowns[j]!.names.map((c) => `x.${c}`)) : null);
      parts.push({
        sets: group,
        // Lists and links are the costly groupings: an unnested list, a link hop, a link column ordered by count (many
        // groups, all ranked).
        weight: 2 * own.size + 2 * hopJoins.length + (group.some((s) => s.byCount) ? 3 : 0),
        render: (sh) => {
          const cols = [
            `${qi} AS q`,
            `${sExpr} AS s`,
            ...range(sh.levels).map((i) => `${(i < depth && levelJson(i)) || "NULL::jsonb"} AS g${i}`),
            ...range(sh.breakdowns).map((j) => `${(j < breakdowns.length && bkJson(j)) || "NULL::jsonb"} AS b${j}`),
            `${countExpr} AS n`,
            ...range(sh.aggs).map((k) => {
              const e = k < outer.length ? outer[k]!(own) : null;
              return `${e ? `to_jsonb(${e})` : "NULL::jsonb"} AS a${k}`;
            }),
            `row_number() OVER (PARTITION BY ${partition.join(", ")} ORDER BY ${order.join(", ") || "1"}) AS rn`,
            // Ranking the first level matters only where a chain ordered by value is cut by it; elsewhere it would sort
            // every group again for nothing (a 12,500-shot link: a fifth of its section's time).
            ranked.length ? `dense_rank() OVER (PARTITION BY ${sExpr} ORDER BY ${firstLevel.join(", ") || "1"}) AS r0` : "1 AS r0",
          ];
          return `SELECT * FROM (SELECT ${cols.join(", ")} FROM (${from}) x ${groupBy}) p WHERE rn <= ${caps} AND r0 <= ${rootCaps}`;
        },
      });
    }
  }

  const order = parts.map((p, i) => ({ p, i })).sort((a, b) => b.p.weight - a.p.weight || a.i - b.i);
  const rows = await runParts(db, order.map(({ p }) => p.render(shape)), params);

  // Level rows first (they make the groups), then breakdowns and distinct counts fill them in.
  const results: AggregateResult[] = plans.map((p) => ({ count: 0, values: {}, groups: [], truncated: false, ...(p.facets ? { facets: range(p.chains).map(() => ({ groups: [], truncated: false })) } : {}) }));
  const index = plans.map(() => new Map<string, { values: Record<string, unknown> }>());
  const places = new Map<AggregateGroup, number>();
  const setById = new Map(allSets.map((s) => [s.id, s]));
  rows.sort((a, b) => Number(a.q) - Number(b.q) || rank(setById.get(Number(a.s))) - rank(setById.get(Number(b.s))) || Number(a.s) - Number(b.s) || Number(a.rn) - Number(b.rn));
  for (const row of rows) {
    const set = setById.get(Number(row.s));
    if (!set) continue;
    const qi = set.query;
    const plan = plans[qi]!;
    const res = results[qi]!;
    for (const role of set.roles) {
      const by = range(role.level).map((i) => (plan.normalize.get(`g${role.chain}x${i}`) ?? asIs)(row[`g${i}`]));
      // Totals are one entry for every chain.
      const id = role.level === 0 ? "total" : `${role.chain}|${JSON.stringify(by)}`;
      const out = plan.facets ? res.facets![role.chain]! : res;
      if (role.kind === "level") {
        if (role.level === 0) {
          if (index[qi]!.has(id)) continue;
        } else if (Number(row.rn) > role.cap || (role.level > 1 && !index[qi]!.has(`${role.chain}|${JSON.stringify(by.slice(0, -1))}`))) {
          // Beyond the limit within its parent, or its parent was cut.
          out.truncated = true;
          continue;
        }
        const values: Record<string, unknown> = {};
        plan.keys.forEach((key, k) => {
          const op = plan.ops[k]!;
          values[key] = op === "breakdown" ? [] : plan.listDistinct[k] ? 0 : finish(op, (plan.normalize.get(`a${k}`) ?? asIs)(row[`a${k}`]));
        });
        if (role.level === 0) {
          res.count = Number(row.n);
          res.values = values;
        } else {
          const g = { by, count: Number(row.n), values };
          out.groups.push(g);
          places.set(g, Number(row.rn));
        }
        index[qi]!.set(id, { values });
        continue;
      }
      const target = index[qi]!.get(id);
      if (!target) continue;
      const key = plan.keys[role.agg]!;
      if (role.kind === "distinct") {
        target.values[key] = Number(row[`a${role.agg}`] ?? 0);
        continue;
      }
      if (Number(row.rn) > BREAKDOWN_LIMIT) {
        out.truncated = true;
        continue;
      }
      (target.values[key] as Array<{ value: unknown; count: number }>).push({ value: (plan.normalize.get(`b${role.col}`) ?? asIs)(row[`b${role.col}`]), count: Number(row.n) });
    }
  }
  // Level by level; within a level, by the parent's place, then by the place among its siblings.
  for (const res of results) for (const out of [res, ...(res.facets ?? [])]) out.groups = orderLevels(out.groups, places);
  return results;
}

/** Planner statistics per column, "table|column" to a verdict, refreshed every few minutes. */
const fewCache = new Map<string, { few: boolean; at: number }>();
const FEW_TTL_MS = 5 * 60_000;

/**
 * Whether a stored number column has few distinct values (at most a thousand, or one per ten rows, by PostgreSQL's
 * planner statistics), so counting records per raw value before bucketing them saves work. Nearly distinct values (a
 * duration to the frame) would make it a second pass instead, so without statistics the answer is no.
 */
async function fewValues(db: pg.Pool | pg.ClientBase, storage: LoadedSchema["storage"], owner: string, def: FieldDef): Promise<boolean> {
  const s = storage.field(owner, def);
  if (s.kind !== "column") return false;
  const table = storage.table(owner);
  const key = `${table}|${s.column}`;
  const hit = fewCache.get(key);
  if (hit && Date.now() - hit.at < FEW_TTL_MS) return hit.few;
  const r = await db.query(
    `SELECT s.n_distinct::float8 AS d, c.reltuples::float8 AS n FROM pg_stats s
       JOIN pg_class c ON c.relname = s.tablename JOIN pg_namespace ns ON ns.oid = c.relnamespace AND ns.nspname = s.schemaname
      WHERE c.oid = to_regclass($1) AND s.attname = $2`,
    [table, s.column],
  );
  const row = r.rows[0] as { d: number; n: number } | undefined;
  // n_distinct: a positive count, or minus the share of rows when the count grows with the table.
  const distinct = row ? (row.d < 0 ? -row.d * Math.max(0, row.n) : row.d) : Infinity;
  const few = distinct <= Math.max(1000, 0.1 * (row?.n ?? 0));
  fewCache.set(key, { few, at: Date.now() });
  return few;
}

/** Forgets the statistics read so far (tests, after ANALYZE). */
export function forgetColumnStatistics(): void {
  fewCache.clear();
}

/** A lateral join giving a list's elements, one row each; an empty list gives one row with no value. */
function unnestJoin(alias: string, list: string, element: string): string {
  return `LEFT JOIN LATERAL (SELECT ${element} FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) AS e(x)) ${alias} ON TRUE`;
}

/**
 * Runs the parts: with a pool, each as its own statement on up to PARALLEL_PARTS connections (each part is one scan,
 * so separate connections use separate cores), all in one exported snapshot so totals and sections agree, in the
 * order given (costliest first). When the parts fill every connection, PostgreSQL's per-query parallel workers are
 * off; with fewer parts they keep the idle cores busy. With one client, as one statement. Parameters are renumbered per statement, which is safe because every placeholder is
 * written `$n::type` and nothing else in the SQL contains a "$".
 */
async function runParts(db: pg.Pool | pg.ClientBase, parts: string[], params: unknown[]): Promise<Array<Record<string, unknown>>> {
  const run = async (c: pg.Pool | pg.ClientBase, sql: string, values: unknown[]) => {
    try {
      return (await c.query(sql, values)).rows as Array<Record<string, unknown>>;
    } catch (e) {
      // PostgreSQL knows fewer time zones than browsers do, and a bucket can overflow a number.
      const code = (e as { code?: string }).code;
      if (code === "22023" || code === "22003" || code === "22P02" || code === "22008") throw new QueryError((e as Error).message);
      throw e;
    }
  };
  const isPool = typeof (db as pg.Pool).totalCount === "number";
  if (!isPool || parts.length === 1) return run(db, parts.map((p) => `(${p})`).join(" UNION ALL "), params);
  const statements = parts.map((sql) => {
    const used = new Map<number, number>();
    const text = sql.replace(/\$(\d+)::/g, (_, n: string) => {
      const i = Number(n);
      if (!used.has(i)) used.set(i, used.size + 1);
      return `$${used.get(i)}::`;
    });
    return { text, values: [...used.keys()].map((i) => params[i - 1]) };
  });
  const pool = db as pg.Pool;
  const out: Array<Record<string, unknown>> = [];
  let next = 0;
  const work = async (c: pg.PoolClient) => {
    while (next < statements.length) {
      const st = statements[next++]!;
      for (const row of await run(c, st.text, st.values)) out.push(row);
    }
  };
  const first = await pool.connect();
  const others: pg.PoolClient[] = [];
  try {
    await first.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // Parts on every connection already use every core: PostgreSQL's own parallel workers on top only crowd them.
    const crowded = statements.length >= PARALLEL_PARTS;
    if (crowded) await first.query("SET LOCAL max_parallel_workers_per_gather = 0");
    const snapshot = String((await first.query("SELECT pg_export_snapshot() AS s")).rows[0].s);
    if (!/^[0-9A-F-]+$/i.test(snapshot)) throw new Error(`unexpected snapshot id "${snapshot}"`);
    const more = Math.min(PARALLEL_PARTS, statements.length) - 1;
    await Promise.all([
      work(first),
      ...range(more).map(async () => {
        const c = await pool.connect();
        others.push(c);
        await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await c.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`);
        if (crowded) await c.query("SET LOCAL max_parallel_workers_per_gather = 0");
        await work(c);
      }),
    ]);
  } finally {
    for (const c of [first, ...others]) {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  }
  return out;
}

function orderLevels(groups: AggregateGroup[], places: Map<AggregateGroup, number>): AggregateGroup[] {
  const ordered: AggregateGroup[] = [];
  let parents = new Map<string, number>([["[]", 0]]);
  for (let level = 1; ; level++) {
    const these = groups.filter((g) => g.by.length === level);
    if (!these.length) break;
    const parentOf = (g: AggregateGroup) => parents.get(JSON.stringify(g.by.slice(0, -1))) ?? Number.MAX_SAFE_INTEGER;
    these.sort((a, b) => parentOf(a) - parentOf(b) || (places.get(a) ?? 0) - (places.get(b) ?? 0));
    parents = new Map(these.map((g, i) => [JSON.stringify(g.by), i]));
    ordered.push(...these);
  }
  return ordered;
}

/** Rows of sets that make groups come before rows that only fill them in. */
function rank(s: GroupSet | undefined): number {
  return s?.roles.some((r) => r.kind === "level") ? 0 : 1;
}

function finish(op: AggregateOp, v: unknown): unknown {
  if (op === "count" || op === "count_value" || op === "count_empty" || op === "count_distinct") return Number(v ?? 0);
  if (op === "sum" || op === "avg" || op === "percent") return v === null || v === undefined ? null : Number(v);
  return v ?? null;
}

/** GROUPING() bit mask of a set: a bit is 1 for each column it does not group by, the first column highest. */
function groupingMask(all: string[], cols: string[]): number {
  return all.reduce((mask, c) => (mask << 1) | (cols.includes(c) ? 0 : 1), 0);
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

export interface GroupCount {
  value: unknown;
  count: number;
}

export interface FacetSection {
  /** The key its counts are returned under; default the field (with the bucket). */
  key?: string;
  field: string;
  bucket?: Bucket;
  /** The section's own clause (the values ticked in it): applied to every other section, not to this one. */
  selection?: unknown;
  /**
   * A condition this section alone counts under (ADR-0094): a tree section's level under one node. Not applied to the
   * other sections.
   */
  within?: unknown;
  /**
   * Sections of one group are pieces of one panel section (a tree's levels, ADR-0094): their selections are not
   * applied to each other, so each piece ignores the section's own ticks.
   */
  group?: string;
  order?: "value" | "count";
  limit?: number;
}

export interface FacetCounts {
  groups: GroupCount[];
  /** Records counted, each once (lists count a record once per value, so this is not the sum of the groups). */
  total: number;
  truncated: boolean;
}

export const MAX_SECTIONS = MAX_QUERIES;
export const DEFAULT_FACET_LIMIT = 200;
export const MAX_FACET_LIMIT = 1000;

export function sectionKey(s: FacetSection): string {
  if (s.key) return s.key;
  const b = s.bucket;
  return b === undefined ? s.field : `${s.field}:${typeof b === "string" ? b : `width=${b.width}`}`;
}

/**
 * Why a section's field and bucket cannot be counted for this reader, or null: the same checks as the engine, so
 * stored default sections can be filtered before a panel asks for them, and errors name the section.
 */
export function sectionProblem(view: LoadedSchema, type: string, s: { field: unknown; bucket?: unknown }): string | null {
  if (typeof s.field !== "string" || s.field === "") return "expected a field path";
  if (!view.types.has(type)) return `unknown entity type "${type}"`;
  const v = validateFilter({ field: s.field, op: "is_null" }, view.schema, type);
  if (!v.ok) return v.errors.map((e) => e.message).join("; ");
  const t = (v.filter as ResolvedCondition).field.type;
  const b = s.bucket;
  if (b === undefined) {
    if (t === "datetime") return "group date-times by a bucket (day, week, month, year)";
    return GROUPABLE.has(t) || LIST_TYPES.has(t) ? null : `cannot group by ${t} field "${s.field}"`;
  }
  if (DATES.has(t)) return typeof b === "string" && (DATE_BUCKETS as readonly string[]).includes(b) ? null : `a date bucket is one of ${DATE_BUCKETS.join(", ")}`;
  if (NUMBER_TYPES.has(t)) {
    const w = typeof b === "object" && b !== null ? (b as { width?: unknown }).width : undefined;
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? null : 'a number bucket is { "width": n } with n > 0';
  }
  return "buckets apply to date, date-time and number fields";
}

/**
 * Why a stored panel section cannot be counted for this reader, or null: a field section as `sectionProblem` checks
 * it, or a tree (ADR-0094) whose every level is a single value the reader can group by, every level but the top a link.
 */
export function panelSectionProblem(view: LoadedSchema, type: string, s: { field: unknown; bucket?: unknown }): string | null {
  if (typeof s.field !== "string" || !s.field.includes(">")) return sectionProblem(view, type, s);
  const tree = parseTree(s.field);
  if (!tree) return "expected a tree: a link path, then 1 to 3 parent fields, joined by >";
  if (s.bucket !== undefined) return "a tree takes no bucket";
  for (const [i, field] of tree.fields.entries()) {
    const problem = sectionProblem(view, type, { field });
    if (problem) return `level ${i + 1}: ${problem}`;
    const v = validateFilter({ field, op: "is_null" }, view.schema, type);
    const t = v.ok ? (v.filter as ResolvedCondition).field.type : null;
    if (t !== null && LIST_TYPES.has(t)) return `level ${i + 1}: a tree level holds one value, not a list`;
    if (i > 0 && t !== "entity") return `level ${i + 1}: every level below the top is a link`;
    if (i === 0 && t !== null && !TREE_TOP_TYPES.includes(t)) return `level 1: the top level is a link, a status, a choice or a checkbox, not ${t}`;
  }
  if (tree.scope && !validateFilter(tree.scope, view.schema, type).ok) return `the leaf link cannot be of type "${tree.leafType}"`;
  return null;
}

/**
 * Counts per value for the filter panel's sections (ADR-0048). Section i counts the records
 * matching `filter` and the selection of every other section, so a section's counts ignore its own ticks.
 */
export async function facetCounts(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; timeZone?: string; sections: readonly FacetSection[] },
  access?: Access,
  /** The most groups a section may ask for; the one-field form of /api/group-counts allows more. */
  maxLimit = MAX_FACET_LIMIT,
  /** Section counts kept until the journal shows a change they depend on (ADR-0048); used with a pool only. */
  cache?: CountsCache,
): Promise<Record<string, FacetCounts>> {
  const sections = input.sections;
  if (!Array.isArray(sections) || sections.length === 0 || sections.length > MAX_SECTIONS) throw new QueryError(`expected 1 to ${MAX_SECTIONS} sections`);
  const view = access?.schema ?? schema;
  const keys = sections.map(sectionKey);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup !== undefined) throw new QueryError(`section key "${dup}" is used twice`);
  for (const [i, s] of sections.entries()) {
    if (s.limit !== undefined && (!Number.isInteger(s.limit) || s.limit < 1 || s.limit > maxLimit)) throw new QueryError(`section ${i}: limit must be 1..${maxLimit}`);
    if (!view.types.has(input.type)) throw new QueryError(`unknown entity type "${input.type}"`);
    const problem = sectionProblem(view, input.type, s);
    if (problem) throw new QueryError(`section ${i}: ${problem}`);
    if (s.group !== undefined && (typeof s.group !== "string" || s.group === "")) throw new QueryError(`section ${i}: group must be a non-empty string`);
    if (s.within !== undefined) {
      const w = validateFilter(s.within, view.schema, input.type, { ...(input.timeZone ? { timeZone: input.timeZone } : {}) });
      if (!w.ok) throw new QueryError(`section ${i} within: ${w.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
    }
    if (s.selection === undefined) continue;
    // Checked on its own first, so an error names the section rather than a position in the combined filter.
    const v = validateFilter(s.selection, view.schema, input.type, { ...(input.timeZone ? { timeZone: input.timeZone } : {}) });
    if (!v.ok) throw new QueryError(`section ${i} selection: ${v.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
  }
  // Sections whose effective filter is the same (the base and the same other selections) share one scan: every
  // section without a selection of its own sees all the selections, so with three ticked sections there are four.
  // A section's own `within` narrows it alone; pieces of one group (a tree) do not apply each other's selection.
  const filterOf = (i: number): unknown => {
    const me = sections[i]!;
    const others = sections.filter((o, j) => j !== i && o.selection !== undefined && (me.group === undefined || o.group !== me.group)).map((o) => o.selection);
    const parts = [...(input.filter !== undefined ? [input.filter] : []), ...others, ...(me.within !== undefined ? [me.within] : [])];
    return parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { and: parts };
  };
  const out: Record<string, FacetCounts> = {};
  // With a cache, each section is looked up on its own: ticking a value changes the other sections' filters, not its
  // own, so its counts come from the cache while only the others are counted again.
  let missing = sections.map((_, i) => i);
  const useCache = cache !== undefined && typeof (db as pg.Pool).totalCount === "number";
  let position = 0;
  const cacheKeys: string[] = [];
  if (useCache) {
    position = await cache.position();
    const fp = access ? cache.fingerprint(access) : `unrestricted:${schema.version}`;
    missing = [];
    sections.forEach((s, i) => {
      // The reader's date too: a formula with today() (ADR-0093) counts differently from one day to the next.
      cacheKeys[i] = JSON.stringify([fp, input.type, input.timeZone ?? "UTC", todayIn(input.timeZone), filterOf(i) ?? null, s.field, s.bucket ?? null, s.limit ?? DEFAULT_FACET_LIMIT, s.order ?? "value"]);
      const hit = cache.get<FacetCounts>(cacheKeys[i]!);
      if (hit) out[keys[i]!] = hit;
      else missing.push(i);
    });
  }
  const groups = new Map<string, { filter: unknown; members: number[] }>();
  missing.forEach((i) => {
    const filter = filterOf(i);
    const key = JSON.stringify(filter ?? null);
    const g = groups.get(key) ?? { filter, members: [] };
    g.members.push(i);
    groups.set(key, g);
  });
  const list = [...groups.values()];
  if (!list.length) return Object.fromEntries(keys.map((k) => [k, out[k]!]));
  const queries: AggregateQuery[] = list.map((g) => ({
    ...(g.filter !== undefined ? { filter: g.filter } : {}),
    facets: g.members.map((i) => {
      const s = sections[i]!;
      return { field: s.field, ...(s.bucket !== undefined ? { bucket: s.bucket } : {}), limit: s.limit ?? DEFAULT_FACET_LIMIT, ...(s.order ? { order: s.order } : {}) };
    }),
  }));
  const results = await runAggregates(db, schema, { type: input.type, ...(input.timeZone ? { timeZone: input.timeZone } : {}), queries }, access);
  const context = { me: access?.user.person ?? null, myProjects: access?.myProjects ?? [], ...(input.timeZone ? { timeZone: input.timeZone } : {}) };
  list.forEach((g, qi) => {
    const r = results[qi]!;
    // What the counts depend on: the type, the records the group's filter and each section's path go through, and
    // those the reader's row conditions go through. The filter is resolved once per group.
    const resolved = useCache && g.filter !== undefined ? validateFilter(g.filter, view.schema, input.type, context) : null;
    g.members.forEach((i, c) => {
      const f = r.facets![c]!;
      out[keys[i]!] = { groups: f.groups.map((x) => ({ value: x.by[0] ?? null, count: x.count })), total: r.count, truncated: f.truncated };
      if (!useCache || (resolved && !resolved.ok)) return;
      const path = validateFilter({ field: sections[i]!.field, op: "is_null" }, view.schema, input.type);
      // A filter on a query field (ADR-0070) depends on the records it counts, and so does a section over one.
      const counted = [...(resolved?.ok ? filterComputedTypes(schema, access, resolved.filter) : []), ...(path.ok ? filterComputedTypes(schema, access, path.filter) : [])];
      const deps = CountsCache.dependencies(access, [input.type, ...counted], [...(resolved?.ok ? [resolved.filter] : []), ...(path.ok ? [path.filter] : [])]);
      cache!.set(cacheKeys[i]!, deps, position, out[keys[i]!]);
    });
  });
  // In the order the sections were asked for.
  return Object.fromEntries(keys.map((k) => [k, out[k]!]));
}

/**
 * Counts per value of one field (or path), ordered by value, empty last: the single-section form of facetCounts, with
 * up to MAX_GROUP_LIMIT groups; `truncated` says more were cut.
 */
export async function groupCountsWithLimit(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; field: string; bucket?: Bucket; timeZone?: string },
  access?: Access,
): Promise<{ groups: GroupCount[]; truncated: boolean }> {
  const r = await facetCounts(
    db,
    schema,
    { type: input.type, ...(input.filter !== undefined ? { filter: input.filter } : {}), ...(input.timeZone ? { timeZone: input.timeZone } : {}), sections: [{ key: "f", field: input.field, ...(input.bucket !== undefined ? { bucket: input.bucket } : {}), limit: MAX_GROUP_LIMIT }] },
    access,
    MAX_GROUP_LIMIT,
  );
  return { groups: r.f!.groups, truncated: r.f!.truncated };
}

/** groupCountsWithLimit's groups alone. */
export async function groupCounts(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; field: string; bucket?: Bucket; timeZone?: string },
  access?: Access,
): Promise<GroupCount[]> {
  return (await groupCountsWithLimit(db, schema, input, access)).groups;
}
