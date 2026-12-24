// Reading records: filter (ADR-0006), sort, keyset pagination, counts. Group counts and summaries: aggregate.ts.

import type pg from "pg";
import { NUMBER_TYPES, validateFilter, type FieldDef, type FieldType, type ResolvedCondition } from "@coreline/shared";
import { compileFilter, fieldValueExpr, linkExpressions } from "../filter/compile.ts";
import type { EntityTypeMeta, LoadedSchema } from "../meta/meta.ts";
import type { Access } from "../auth/permissions.ts";
import { rowToRecord, selectColumns, type StoredRecord } from "./records.ts";
import { selectiveTypes } from "./query-fields.ts";
import { computedSelectSql, computedSql } from "./computed.ts";

export interface SortKey {
  field: string;
  dir?: "asc" | "desc";
}

export interface QueryInput {
  type: string;
  filter?: unknown;
  sort?: readonly SortKey[];
  limit?: number;
  cursor?: string | null;
  includeDeleted?: boolean;
  /** IANA time zone for relative dates in the filter ("in the last 7 days"); default UTC. */
  timeZone?: string;
}

export interface QueryResult {
  records: StoredRecord[];
  /** Opaque; pass back to get the next page. Null on the last page. */
  nextCursor: string | null;
}

export class QueryError extends Error {}

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;
export const SORTABLE: ReadonlySet<FieldType> = new Set(["text", "url", "email", "color", ...NUMBER_TYPES, "checkbox", "date", "datetime", "enum", "status"]);
const ALIAS = "t";

export interface Prepared {
  type: EntityTypeMeta;
  where: string[];
  params: unknown[];
}

/**
 * Resolves the entity type and builds the WHERE parts. With an Access (ADR-0009), the user's view of the schema
 * hides types and fields they may not see, and their row condition for "view" is added, also on link paths.
 */
export function prepare(
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; includeDeleted?: boolean; timeZone?: string },
  access?: Access,
  /** Parameters already used by a surrounding statement; the returned SQL numbers its own after them. */
  paramOffset = 0,
): Prepared {
  const view = access?.schema ?? schema;
  const type = view.types.get(input.type);
  if (!type) throw new QueryError(`unknown entity type "${input.type}"`);
  const where: string[] = input.includeDeleted ? [] : [`${ALIAS}.deleted_at IS NULL`];
  const params: unknown[] = [];
  const rowFilter = access
    ? (t: string) => {
        const r = access.rows(t, "view");
        return r === "deny" ? ({ kind: "or", children: [] } as const) : r;
      }
    : undefined;
  const computed = computedFor(schema, access, input.timeZone);
  if (access) {
    const own = access.rows(type.key, "view");
    if (own === "deny") throw new QueryError(`unknown entity type "${input.type}"`);
    if (own) {
      const compiled = compileFilter(own, schema.storage, { alias: ALIAS, entityType: type.key, paramOffset: paramOffset + params.length });
      where.push(compiled.sql);
      params.push(...compiled.params);
    }
  }
  if (input.filter !== undefined) {
    // Relative dates count calendar days in the reader's time zone (default UTC).
    const v = validateFilter(input.filter, view.schema, type.key, { me: access?.user.person ?? null, myProjects: access?.myProjects ?? [], ...(input.timeZone ? { timeZone: input.timeZone } : {}) });
    if (!v.ok) throw new QueryError(`invalid filter: ${v.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
    const compiled = compileFilter(v.filter, schema.storage, {
      alias: ALIAS,
      entityType: type.key,
      paramOffset: paramOffset + params.length,
      ...(rowFilter ? { rowFilter } : {}),
      computed,
    });
    where.push(compiled.sql);
    params.push(...compiled.params);
  }
  return { type, where, params };
}

/**
 * Query field (ADR-0070) and formula field (ADR-0093) values for compiled filters: the reader's expression, with the
 * filter's own parameters.
 */
export function computedFor(schema: LoadedSchema, access: Access | undefined, timeZone?: string) {
  return (alias: string, owner: string, def: FieldDef, params: unknown[], offset: number): string => computedSql({ schema, access, params, offset, timeZone }, alias, owner, def);
}

/**
 * Select-list entries with the values of the type's computed fields the reader may see (query fields, ADR-0070;
 * formula fields, ADR-0093), named "q:key"; rowToRecord puts them in the record's fields. PostgreSQL works them out
 * after the sort and limit, for the page only.
 */
export function querySelects(schema: LoadedSchema, type: EntityTypeMeta, access: Access | undefined, params: unknown[], alias = ALIAS, timeZone?: string): string[] {
  const view = (access?.schema ?? schema).types.get(type.key);
  const out: string[] = [];
  for (const f of type.fields.values()) {
    if (!f.def.computed || !view?.fields.has(f.def.key)) continue;
    out.push(`${computedSelectSql({ schema, access, params, timeZone }, alias, type.key, f)} AS "q:${f.def.key}"`);
  }
  return out;
}

export async function queryRecords(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, input: QueryInput, access?: Access): Promise<QueryResult> {
  const { type, where, params } = prepare(schema, input, access);
  const limit = input.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new QueryError(`limit must be 1..${MAX_LIMIT}`);

  // The rows in scope, before a cursor narrows them: a query field's grouped pass reads only their children.
  const selective = await selectiveTypes(db, schema, access, type.key, input.sort);
  const { keys, idDesc, order, joins } = sortOrder(schema, type, input.sort, access, params, input.timeZone, where.slice(), selective);

  if (input.cursor) {
    const c = decodeCursor(input.cursor, keys.length);
    const p = (value: unknown, cast: string) => {
      params.push(value);
      return `$${params.length}::${cast}`;
    };
    // Lexicographic "after" over (k1, k2, ..., id), null-aware: ASC puts nulls last, DESC puts them first.
    let after = idDesc ? `${ALIAS}.id < ${p(c.id, "bigint")}` : `${ALIAS}.id > ${p(c.id, "bigint")}`;
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i]!;
      const v = c.values[i];
      let gt: string;
      let eq: string;
      if (v === null) {
        gt = k.desc ? `${k.expr} IS NOT NULL` : "FALSE";
        eq = `${k.expr} IS NULL`;
      } else {
        const val = p(v, k.cast);
        gt = k.desc ? `${k.expr} < ${val}` : `(${k.expr} > ${val} OR ${k.expr} IS NULL)`;
        eq = `${k.expr} = ${val}`;
      }
      after = `(${gt} OR (${eq} AND ${after}))`;
    }
    where.push(after);
  }

  // Values of path keys are not fields of the record: they are read alongside it, for the next page's cursor.
  const pathValues = keys.flatMap((k, i) => (k.path ? [`to_jsonb(${k.expr}) AS "_sort${i}"`] : []));
  const computedValues = querySelects(schema, type, access, params, ALIAS, input.timeZone);
  const sql = `SELECT ${[selectColumns(type, ALIAS), ...pathValues, ...computedValues].join(", ")} FROM "${type.table}" ${ALIAS} ${joins.join(" ")}
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order.join(", ")} LIMIT ${limit + 1}`;
  const res = await db.query(sql, params);
  const records = res.rows.slice(0, limit).map((r) => rowToRecord(type, r));
  const last = records[records.length - 1];
  const lastRow = res.rows[limit - 1] as Record<string, unknown> | undefined;
  const nextCursor =
    res.rows.length > limit && last ? encodeCursor(keys.map((k, i) => (k.path ? (lastRow?.[`_sort${i}`] ?? null) : sortValue(k.def, last.fields[k.def.key]))), last.id) : null;
  return { records, nextCursor };
}

/**
 * The whole ordered read of a view as one statement, without limit or cursor, for a server-side cursor that streams it
 * (CSV export, ADR-0084): the same filter, row conditions, sort and query field values as queryRecords. `onlyIds`
 * narrows it to some records (an export of a selection).
 */
export async function recordsSql(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; sort?: readonly SortKey[]; onlyIds?: readonly number[]; timeZone?: string },
  access?: Access,
): Promise<{ type: EntityTypeMeta; sql: string; params: unknown[] }> {
  const { type, where, params } = prepare(schema, input, access);
  if (input.onlyIds) {
    params.push(input.onlyIds);
    where.push(`${ALIAS}.id = ANY($${params.length}::bigint[])`);
  }
  const selective = await selectiveTypes(db, schema, access, type.key, input.sort);
  const { order, joins } = sortOrder(schema, type, input.sort, access, params, input.timeZone, where.slice(), selective);
  const computedValues = querySelects(schema, type, access, params, ALIAS, input.timeZone);
  const sql = `SELECT ${[selectColumns(type, ALIAS), ...computedValues].join(", ")} FROM "${type.table}" ${ALIAS} ${joins.join(" ")}
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order.join(", ")}`;
  return { type, sql, params };
}

/**
 * Sort keys: fields of the type, or paths through single links (ADR-0048). A path is a correlated subquery per hop,
 * under the reader's row condition for the linked type, so a hidden or missing record sorts as empty.
 */
function sortOrder(schema: LoadedSchema, type: EntityTypeMeta, sort: readonly SortKey[] | undefined, access: Access | undefined, params: unknown[], timeZone?: string, where: string[] = [], selective: ReadonlySet<string> = new Set()) {
  if (sort !== undefined && !Array.isArray(sort)) throw new QueryError("sort must be a list");
  const view = access?.schema ?? schema;
  /** Grouped passes for query field sort keys (ADR-0070), joined to the type's table. */
  const joins: string[] = [];
  const keys = (sort ?? []).map((s, index) => {
    if (!s || typeof s.field !== "string") throw new QueryError("a sort key needs a field");
    if (s.dir !== undefined && s.dir !== "asc" && s.dir !== "desc") throw new QueryError(`sort direction must be asc or desc`);
    const desc = s.dir === "desc";
    if (!s.field.includes(".")) {
      const f = type.fields.get(s.field);
      if (!f) throw new QueryError(`unknown sort field "${s.field}"`);
      if (!SORTABLE.has(f.def.type)) throw new QueryError(`cannot sort by ${f.def.type} field "${s.field}"`);
      // A computed field sorts by the reader's own value (ADR-0070, ADR-0093); like a path, its value is read alongside
      // the record.
      if (f.def.computed) {
        if (!view.types.get(type.key)?.fields.has(f.def.key)) throw new QueryError(`unknown sort field "${s.field}"`);
        return { def: f.def, desc, path: true, expr: computedSql({ schema, access, params, timeZone }, ALIAS, type.key, f.def, { joins, scope: { table: type.table, where }, selective }), cast: sqlCast(f.def) };
      }
      return { def: f.def, desc, path: false, ...fieldValueExpr(schema.storage, ALIAS, type.key, f.def) };
    }
    const v = validateFilter({ field: s.field, op: "is_null" }, view.schema, type.key);
    if (!v.ok) throw new QueryError(`sort "${s.field}": ${v.errors.map((e) => e.message).join("; ")}`);
    const c = v.filter as ResolvedCondition;
    if (!SORTABLE.has(c.field.type)) throw new QueryError(`cannot sort by ${c.field.type} field "${s.field}"`);
    return { def: c.field, desc, path: true, ...pathExpr(schema, c, access, params, index, timeZone) };
  });
  // id breaks ties, in the direction of the first key, so the order is total and pagination is stable.
  const idDesc = keys[0]?.desc ?? false;
  const order = [...keys.map((k) => `${k.expr} ${k.desc ? "DESC NULLS FIRST" : "ASC NULLS LAST"}`), `${ALIAS}.id ${idDesc ? "DESC" : "ASC"}`];
  return { keys, idDesc, order, joins };
}

/** A field through links as one SQL value: nested scalar subqueries, one per hop, each under the reader's row condition. */
function pathExpr(schema: LoadedSchema, c: ResolvedCondition, access: Access | undefined, params: unknown[], key: number, timeZone?: string): { expr: string; cast: string } {
  const aliases = c.steps.map((_, i) => `s${key}_${i}`);
  const last = aliases[aliases.length - 1]!;
  const value = c.field.computed ? { expr: computedSql({ schema, access, params, timeZone }, last, c.owner, c.field), cast: sqlCast(c.field) } : fieldValueExpr(schema.storage, last, c.owner, c.field);
  let expr = value.expr;
  for (let i = c.steps.length - 1; i >= 0; i--) {
    const step = c.steps[i]!;
    const alias = aliases[i]!;
    const from = i === 0 ? ALIAS : aliases[i - 1]!;
    const link = linkExpressions(schema.storage, from, step.from, step.field);
    const conds = [`${alias}.id = ${link.id}`, `${alias}.deleted_at IS NULL`];
    if (link.type) {
      params.push(step.to);
      conds.push(`${link.type} = $${params.length}::text`);
    }
    const rows = access?.rows(step.to, "view") ?? null;
    if (rows === "deny") conds.push("FALSE");
    else if (rows) {
      const compiled = compileFilter(rows, schema.storage, { alias, entityType: step.to, paramOffset: params.length });
      params.push(...compiled.params);
      conds.push(compiled.sql);
    }
    expr = `(SELECT ${expr} FROM ${schema.storage.table(step.to)} ${alias} WHERE ${conds.join(" AND ")})`;
  }
  return { expr, cast: value.cast };
}

export const MAX_VIEW_IDS = 100_000;

/**
 * Ordered ids of every record in a view (realtime subscriptions, ADR-0010). Optionally restricted to some ids.
 * Throws when the view holds more than MAX_VIEW_IDS records.
 */
export async function queryIds(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; sort?: readonly SortKey[]; onlyIds?: readonly number[]; includeDeleted?: boolean; timeZone?: string },
  access?: Access,
): Promise<number[]> {
  const { type, where, params } = prepare(schema, input, access);
  if (input.onlyIds) {
    params.push(input.onlyIds);
    where.push(`${ALIAS}.id = ANY($${params.length}::bigint[])`);
  }
  const selective = await selectiveTypes(db, schema, access, type.key, input.sort);
  const { order, joins } = sortOrder(schema, type, input.sort, access, params, input.timeZone, where.slice(), selective);
  const res = await db.query(
    `SELECT ${ALIAS}.id FROM "${type.table}" ${ALIAS} ${joins.join(" ")} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order.join(", ")} LIMIT ${MAX_VIEW_IDS + 1}`,
    params,
  );
  if (res.rows.length > MAX_VIEW_IDS) throw new QueryError(`the view has more than ${MAX_VIEW_IDS} records; narrow the filter`);
  return res.rows.map((r) => r.id as number);
}

export async function countRecords(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; timeZone?: string },
  access?: Access,
): Promise<number> {
  const { type, where, params } = prepare(schema, input, access);
  const res = await db.query(`SELECT count(*) AS n FROM "${type.table}" ${ALIAS} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`, params);
  return Number(res.rows[0].n);
}

/** The cast for cursor values of a query field, as its value expression reads. */
function sqlCast(def: FieldDef): string {
  if (NUMBER_TYPES.has(def.type)) return "numeric";
  if (def.type === "checkbox") return "boolean";
  if (def.type === "date") return "date";
  if (def.type === "datetime") return "timestamptz";
  return "text";
}

function sortValue(def: FieldDef, v: unknown): unknown {
  return v === undefined ? null : def.type === "date" && typeof v === "string" ? v.slice(0, 10) : v;
}

function encodeCursor(values: unknown[], id: number): string {
  return Buffer.from(JSON.stringify({ v: values, id })).toString("base64url");
}

function decodeCursor(cursor: string, keyCount: number): { values: unknown[]; id: number } {
  try {
    const c = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { v: unknown[]; id: number };
    if (Array.isArray(c.v) && c.v.length === keyCount && Number.isInteger(c.id)) return { values: c.v, id: c.id };
  } catch {
    // fall through
  }
  throw new QueryError("invalid cursor (it must come from the same query)");
}
