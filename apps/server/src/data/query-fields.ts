// Query fields (ADR-0070): fields whose value is computed from the records that link to the row, as one SQL
// expression per reader. The same expression is shown, filtered and sorted by, so the three agree, and only records
// and fields the reader may see count (rule 3). Nothing is stored.

import type pg from "pg";
import { NUMBER_TYPES, TEXT_TYPES, validateFilter, type FieldDef, type FieldType, type ResolvedCondition, type ResolvedFilter } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { compileFilter, fieldValueExpr, linkExpressions } from "../filter/compile.ts";

export const QUERY_OPS = ["count", "sum", "avg", "min", "max", "latest"] as const;
export type QueryOp = (typeof QUERY_OPS)[number];

export interface QuerySpec {
  /** The child type: its records that link to the row through `via` are summarized. */
  type: string;
  via: string;
  op: QueryOp;
  /** The child field summarized; none for count, and none for latest when the field is the latest record itself (ADR-0097). */
  field?: string;
  /** Only these child records, in the shared filter language. */
  filter?: unknown;
  /** latest: which child comes first; default newest first by creation. */
  sort?: Array<{ field: string; dir?: "asc" | "desc" }>;
}

/** Child fields a summary can read, per operation. */
const ORDERED: ReadonlySet<FieldType> = new Set([...NUMBER_TYPES, "date", "datetime", "text", "url", "email"]);
const SCALAR: ReadonlySet<FieldType> = new Set([...[...TEXT_TYPES].filter((t) => t !== "longtext"), ...NUMBER_TYPES, "checkbox", "date", "datetime", "enum", "status"]);
/** Settings of the summarized field a derived field takes over, so it shows and filters the same way. */
const CARRIED = ["values", "statusList", "decimals", "currency", "fps"] as const;

export class QuerySpecError extends Error {}

/** The parts of a schema the checks read: the loaded schema itself, or the schema as one reader sees it. */
type SchemaView = Pick<LoadedSchema, "types" | "schema">;

/**
 * Checks a definition against the schema and returns it normalized, with the derived field type and the settings
 * the field takes over from the summarized field. Throws QuerySpecError with a message for the admin.
 */
export function checkQuerySpec(schema: SchemaView, parentType: string, raw: unknown): { spec: QuerySpec; type: FieldType; settings: Record<string, unknown> } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new QuerySpecError("query must be an object { type, via, op, field?, filter?, sort? }");
  const q = raw as Record<string, unknown>;
  for (const k of Object.keys(q)) if (!["type", "via", "op", "field", "filter", "sort"].includes(k)) throw new QuerySpecError(`query: unknown key "${k}"`);
  if (!schema.types.has(parentType)) throw new QuerySpecError(`unknown entity type "${parentType}"`);
  const child = typeof q.type === "string" ? schema.types.get(q.type) : undefined;
  if (!child) throw new QuerySpecError(`query.type: unknown entity type "${String(q.type)}"`);
  const via = typeof q.via === "string" ? child.fields.get(q.via) : undefined;
  if (!via) throw new QuerySpecError(`query.via: "${String(q.via)}" is not a field of "${child.key}"`);
  if (via.def.type !== "entity" && via.def.type !== "multi_entity") throw new QuerySpecError(`query.via: "${via.def.key}" is not a link`);
  if (!via.def.targets?.includes(parentType)) throw new QuerySpecError(`query.via: "${child.key}.${via.def.key}" does not link to "${parentType}"`);
  // Without its index every value would read the whole child table.
  if (via.storage.kind !== "column") throw new QuerySpecError(`query.via: "${child.key}.${via.def.key}" must be a fast filter (filterable) so it is indexed`);
  if (typeof q.op !== "string" || !(QUERY_OPS as readonly string[]).includes(q.op)) throw new QuerySpecError(`query.op must be one of ${QUERY_OPS.join(", ")}`);
  const op = q.op as QueryOp;
  const spec: QuerySpec = { type: child.key, via: via.def.key, op };

  let type: FieldType = "number";
  const settings: Record<string, unknown> = {};
  if (op === "count") {
    if (q.field !== undefined) throw new QuerySpecError("query.field: count takes no field");
    settings.decimals = 0;
  } else if (op === "latest" && q.field === undefined) {
    // The latest child record itself, as a link to it (ADR-0097).
    type = "entity";
    settings.targets = [child.key];
  } else {
    const f = typeof q.field === "string" ? child.fields.get(q.field) : undefined;
    if (!f) throw new QuerySpecError(`query.field: "${String(q.field)}" is not a field of "${child.key}"`);
    if (f.def.computed) throw new QuerySpecError(`query.field: "${f.def.key}" is a computed field; query fields read stored fields`);
    const allowed = op === "sum" || op === "avg" ? NUMBER_TYPES : op === "latest" ? SCALAR : ORDERED;
    if (!allowed.has(f.def.type)) throw new QuerySpecError(`query.field: ${op} does not apply to ${f.def.type} field "${f.def.key}"`);
    spec.field = f.def.key;
    // An average of whole frames is not a whole frame: averages of timecodes are plain numbers.
    type = op === "avg" && f.def.type === "timecode" ? "number" : f.def.type;
    for (const k of CARRIED) if (f.settings[k] !== undefined && !(op === "avg" && k === "decimals")) settings[k] = f.settings[k];
  }
  if (q.filter !== undefined) {
    const v = validateFilter(q.filter, schema.schema, child.key, { me: null, myProjects: [] });
    if (!v.ok) throw new QuerySpecError(`query.filter: ${v.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
    if (conditions(v.filter).some(usesQueryField)) throw new QuerySpecError("query.filter: computed fields cannot be used in a query field's filter");
    spec.filter = q.filter;
  }
  if (q.sort !== undefined) {
    if (op !== "latest") throw new QuerySpecError("query.sort goes with latest");
    if (!Array.isArray(q.sort) || q.sort.length === 0 || q.sort.length > 3) throw new QuerySpecError("query.sort: 1 to 3 keys");
    spec.sort = q.sort.map((s: unknown, i) => {
      const k = s as { field?: unknown; dir?: unknown };
      const f = typeof k?.field === "string" ? child.fields.get(k.field) : undefined;
      if (!f || f.def.computed || !ORDERED.has(f.def.type) && !["checkbox", "enum", "status"].includes(f.def.type)) throw new QuerySpecError(`query.sort ${i}: "${String(k?.field)}" cannot sort`);
      if (k.dir !== undefined && k.dir !== "asc" && k.dir !== "desc") throw new QuerySpecError(`query.sort ${i}: dir is asc or desc`);
      return { field: f.def.key, ...(k.dir ? { dir: k.dir as "asc" | "desc" } : {}) };
    });
  }
  return { spec, type, settings };
}

/** The child type and fields a definition reads: it cannot be retired or changed while the query field exists. */
export function queryReferences(schema: SchemaView, spec: QuerySpec): Array<{ type: string; field: string | null }> {
  const refs: Array<{ type: string; field: string | null }> = [{ type: spec.type, field: null }, { type: spec.type, field: spec.via }];
  if (spec.field) refs.push({ type: spec.type, field: spec.field });
  for (const s of spec.sort ?? []) refs.push({ type: spec.type, field: s.field });
  if (spec.filter !== undefined) {
    const v = validateFilter(spec.filter, schema.schema, spec.type, { me: null, myProjects: [] });
    if (v.ok)
      for (const c of conditions(v.filter)) {
        for (const st of c.steps) refs.push({ type: st.from, field: st.field.key }, { type: st.to, field: null });
        refs.push({ type: c.owner, field: c.field.key });
      }
  }
  return refs;
}

export interface QuerySqlContext {
  schema: LoadedSchema;
  access?: Access | undefined;
  /** Parameters of the surrounding statement; the expression appends its own, numbered after `offset` of them. */
  params: unknown[];
  /** Parameters used before `params` starts (a filter compiled into a larger statement); default 0. */
  offset?: number;
  timeZone?: string | undefined;
}

let aliases = 0;

export interface QuerySqlOptions {
  /**
   * Joins of the statement, for a value read for every row (a whole-set sort). Under a row condition on the child
   * type, the value is then one grouped pass over the children the reader may see, joined by the link, instead of a
   * lookup per row: the condition's own index (assignees, project) finds them at once, where a lookup per row reads
   * every child of every row to test the condition. Without a row condition the lookup reads the link's index alone
   * and stays (docs/benchmarks/2026-12-21-query-fields-grouped.md).
   */
  joins?: string[];
  /**
   * The rows the statement reads (its table and WHERE, aliased "t", without a keyset cursor): the grouped pass reads
   * only children of these, so a narrow view under a broad row condition does not group every visible child.
   */
  scope?: { table: string; where: string[] };
  /**
   * Child types whose row condition, for this reader, keeps few of their rows (`selectiveTypes`): only for these is
   * the grouped pass used. A condition that keeps most rows (a producer's whole project) reads most children either
   * way, and the lookup per row is as fast or faster there.
   */
  selective?: ReadonlySet<string>;
  /**
   * For `latest`: the id of the child record the value comes from, under the same WHERE and ORDER BY, instead of the
   * value (the drill-down, ADR-0104). Never grouped.
   */
  latestId?: boolean;
}

/** Share of a child type's rows a row condition may keep and still count as selective (tests may change it). */
export const selectivity = { share: 0.1 };
const SELECTIVE_TTL_MS = 5 * 60_000;
const selectiveCache = new Map<string, { selective: boolean; at: number }>();

/**
 * The child types, among those of the query fields a sort names on the record itself, whose row condition for this
 * reader keeps at most `selectivity.share` of their live rows. The rows are counted, not estimated (a condition on a
 * JSONB field has no statistics, and the planner's default guess calls nearly any such condition selective), but the
 * count stops one row past the share, so a condition that keeps most rows is settled after reading that many. The
 * table's size is the planner's estimate. Kept for 5 minutes per type and condition.
 */
export async function selectiveTypes(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, access: Access | undefined, owner: string, sort: readonly { field: string }[] | undefined): Promise<Set<string>> {
  const out = new Set<string>();
  if (!access || !Array.isArray(sort)) return out;
  for (const k of sort) {
    const f = typeof k?.field === "string" && !k.field.includes(".") ? schema.types.get(owner)?.fields.get(k.field) : undefined;
    if (!f || f.storage.kind !== "query") continue;
    const child = f.storage.spec.type;
    const rows = access.rows(child, "view");
    if (!rows || rows === "deny" || out.has(child)) continue;
    const key = `${child}|${selectivity.share}|${JSON.stringify(rows)}`;
    const hit = selectiveCache.get(key);
    if (hit && Date.now() - hit.at < SELECTIVE_TTL_MS) {
      if (hit.selective) out.add(child);
      continue;
    }
    const table = schema.storage.table(child);
    const compiled = compileFilter(rows, schema.storage, { alias: "c", entityType: child });
    const estimate = async (where: string, params: unknown[]) => {
      const r = await db.query(`EXPLAIN (FORMAT JSON) SELECT 1 FROM ${table} c WHERE ${where}`, params);
      const plan = (r.rows[0] as { "QUERY PLAN": Array<{ Plan: { "Plan Rows": number } }> })["QUERY PLAN"][0]!.Plan;
      return plan["Plan Rows"];
    };
    const all = await estimate("c.deleted_at IS NULL", []);
    const cap = Math.floor(all * selectivity.share);
    const counted = await db.query(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${table} c WHERE c.deleted_at IS NULL AND ${compiled.sql} LIMIT ${cap + 1}) x`,
      compiled.params,
    );
    const selective = all > 0 && Number(counted.rows[0].n) <= cap;
    if (selectiveCache.size > 10_000) selectiveCache.clear();
    selectiveCache.set(key, { selective, at: Date.now() });
    if (selective) out.add(child);
  }
  return out;
}

/** Forgets the estimates (tests, after ANALYZE). */
export function forgetSelectivity(): void {
  selectiveCache.clear();
}

/**
 * The value of a query field of the record at `alias` as one SQL expression for this reader, or a typed NULL when
 * the reader may not see what it reads (the child type, the summarized field, a field of the filter or the sort).
 */
export function querySql(ctx: QuerySqlContext, alias: string, parentType: string, def: FieldDef, opts: QuerySqlOptions = {}): string {
  const { schema, access, params } = ctx;
  const at = () => (ctx.offset ?? 0) + params.length;
  const meta = schema.types.get(parentType)?.fields.get(def.key);
  if (!meta || meta.storage.kind !== "query") throw new Error(`"${parentType}.${def.key}" is not a query field`);
  const spec = meta.storage.spec;
  const latestId = opts.latestId === true && spec.op === "latest";
  const none = latestId ? "NULL::bigint" : `NULL::${sqlType(def)}`;
  const view = access?.schema ?? schema;
  const child = view.types.get(spec.type);
  if (!child || !child.fields.has(spec.via) || (spec.field && !child.fields.has(spec.field)) || (spec.sort ?? []).some((s) => !child.fields.has(s.field))) return none;
  const rows = access?.rows(spec.type, "view") ?? null;
  if (rows === "deny") return none;
  // Read as this reader: a field of the filter they may not see makes the value unknown to them, not an error. Checked
  // before any parameter is added, so an unknown value leaves the statement's parameters as they were.
  const checkedFilter = spec.filter === undefined ? null : validateFilter(spec.filter, view.schema, spec.type, { me: access?.user.person ?? null, myProjects: access?.myProjects ?? [], ...(ctx.timeZone ? { timeZone: ctx.timeZone } : {}) });
  if (checkedFilter && !checkedFilter.ok) return none;
  const param = (value: unknown, cast: string): string => {
    params.push(value);
    return `$${at()}::${cast}`;
  };
  const c = `qf${(aliases = (aliases + 1) % 1_000_000)}`;
  const storage = schema.storage;
  const via = schema.types.get(spec.type)!.fields.get(spec.via)!.def;
  const conds: string[] = [];
  const grouped = !latestId && opts.joins !== undefined && rows !== null && !!opts.selective?.has(spec.type);
  /** The grouped pass: the parent id each child row counts for, and the join that gives one row per element of a list. */
  let key = "";
  let elements = "";
  if (via.type === "entity") {
    const link = linkExpressions(storage, c, spec.type, via);
    if (grouped) key = link.id;
    else conds.push(`${link.id} = ${alias}.id`);
    if (link.type) conds.push(`${link.type} = ${param(parentType, "text")}`);
  } else {
    const list = fieldValueExpr(storage, c, spec.type, via).expr;
    if (grouped) {
      // Lists hold no duplicates (the write path drops them), so each element counts its record once.
      elements = `CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) AS ${c}e(x)`;
      key = `(${c}e.x->>'id')::bigint`;
      conds.push(`(${c}e.x->>'type') = ${param(parentType, "text")}`);
    } else conds.push(`${list} @> jsonb_build_array(jsonb_build_object('type', ${param(parentType, "text")}, 'id', ${alias}.id))`);
  }
  conds.push(`${c}.deleted_at IS NULL`);
  if (rows) {
    const compiled = compileFilter(rows, storage, { alias: c, entityType: spec.type, paramOffset: at() });
    params.push(...compiled.params);
    conds.push(compiled.sql);
  }
  if (checkedFilter?.ok) {
    const v = checkedFilter;
    const rowFilter = access
      ? (t: string) => {
          const r = access.rows(t, "view");
          return r === "deny" ? ({ kind: "or", children: [] } as const) : r;
        }
      : undefined;
    const compiled = compileFilter(v.filter, storage, { alias: c, entityType: spec.type, paramOffset: at(), ...(rowFilter ? { rowFilter } : {}) });
    params.push(...compiled.params);
    conds.push(compiled.sql);
  }
  const from = `FROM ${storage.table(spec.type)} ${c} ${elements} WHERE ${conds.join(" AND ")}`;
  // latest without a field: the child record itself, read as its id (ADR-0097).
  const value = spec.field && !latestId ? fieldValueExpr(storage, c, spec.type, schema.types.get(spec.type)!.fields.get(spec.field)!.def).expr : `${c}.id`;
  const latestOrder = () => {
    const keys = spec.sort?.length ? spec.sort : [{ field: "created_at", dir: "desc" as const }];
    return keys.map((k) => {
      const f = schema.types.get(spec.type)!.fields.get(k.field)!;
      return `${fieldValueExpr(storage, c, spec.type, f.def).expr} ${k.dir === "desc" ? "DESC" : "ASC"} NULLS LAST`;
    });
  };
  if (grouped) {
    const g = `${c}g`;
    // Driven by the rows in scope, joined to their children: for a few rows the planner looks each up by the link's
    // index, for many it hashes the reader's children once. Without a scope, every visible child is grouped.
    const from = opts.scope
      ? `FROM "${opts.scope.table}" t JOIN ${storage.table(spec.type)} ${c} ON TRUE ${elements} WHERE ${[...opts.scope.where, `${key} = t.id`, ...conds].join(" AND ")}`
      : `FROM ${storage.table(spec.type)} ${c} ${elements} WHERE ${conds.join(" AND ")}`;
    const sub =
      spec.op === "latest"
        ? `SELECT DISTINCT ON (${key}) ${key} AS k, (${value})::${sqlType(def)} AS v ${from} ORDER BY ${[key, ...latestOrder(), `${c}.id DESC`].join(", ")}`
        : `SELECT ${key} AS k, ${spec.op === "count" ? "count(*)::int" : `${spec.op}(${value})::${sqlType(def)}`} AS v ${from} GROUP BY 1`;
    opts.joins!.push(`LEFT JOIN (${sub}) ${g} ON ${g}.k = ${alias}.id`);
    return spec.op === "count" ? `COALESCE(${g}.v, 0)` : `${g}.v`;
  }
  switch (spec.op) {
    case "count":
      return `(SELECT count(*)::int ${from})`;
    case "sum":
    case "avg":
    case "min":
    case "max":
      return `(SELECT ${spec.op}(${value})::${sqlType(def)} ${from})`;
    case "latest":
      return `(SELECT (${value})::${latestId ? "bigint" : sqlType(def)} ${from} ORDER BY ${[...latestOrder(), `${c}.id DESC`].join(", ")} LIMIT 1)`;
  }
}

/** The SQL type of a query field's value, as its derived field type reads (dates stay text, as in JSONB). */
function sqlType(def: FieldDef): string {
  if (NUMBER_TYPES.has(def.type)) return "numeric";
  if (def.type === "entity") return "bigint";
  if (def.type === "checkbox") return "boolean";
  if (def.type === "date") return "date";
  if (def.type === "datetime") return "timestamptz";
  return "text";
}

/** Normalizes a value read from SQL to the API's format for the field type. */
export function queryValue(def: FieldDef, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  // The latest record (ADR-0097): a link to the one target type.
  if (def.type === "entity") return { type: def.targets?.[0] ?? "", id: Number(v) };
  if (def.type === "datetime") return new Date(v as string).toISOString();
  if (def.type === "date" && typeof v === "string") return v.slice(0, 10);
  return v;
}

function conditions(f: ResolvedFilter): ResolvedCondition[] {
  if (f.kind === "condition") return [f];
  if (f.kind === "not") return conditions(f.child);
  if (f.kind === "related") return conditions(f.where);
  if (f.kind === "reviewSource") return f.visible.flatMap((e) => (e.where ? conditions(e.where) : []));
  return f.children.flatMap(conditions);
}

function usesQueryField(c: ResolvedCondition): boolean {
  return !!c.field.computed || c.steps.some((s) => !!s.field.computed);
}

/**
 * Types whose changes can change a query field's value for this reader: the child type, the types its filter goes
 * through, and the types the reader's row condition on the child type goes through.
 */
export function queryFieldTypes(schema: LoadedSchema, access: Access | undefined, owner: string, key: string): string[] {
  const f = schema.types.get(owner)?.fields.get(key);
  if (!f || f.storage.kind !== "query") return [];
  const spec = f.storage.spec;
  // A reader who may not see the child type always reads null: nothing they could see changes it.
  if (access && (!access.schema.types.has(spec.type) || access.rows(spec.type, "view") === "deny")) return [];
  const out = new Set<string>([spec.type]);
  for (const r of queryReferences(schema, spec)) out.add(r.type);
  const rows = access?.rows(spec.type, "view");
  if (rows && rows !== "deny") for (const c of conditions(rows)) for (const s of c.steps) out.add(s.to);
  return [...out];
}
