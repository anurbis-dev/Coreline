// Reading records: filter (ADR-0006), sort, keyset pagination, counts and group counts.

import type pg from "pg";
import { NUMBER_TYPES, validateFilter, type FieldDef, type FieldType } from "@cuetrack/shared";
import { compileFilter, fieldValueExpr } from "../filter/compile.ts";
import type { EntityTypeMeta, LoadedSchema } from "../meta/meta.ts";
import type { Access } from "../auth/permissions.ts";
import { rowToRecord, selectColumns, type StoredRecord } from "./records.ts";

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
const SORTABLE: ReadonlySet<FieldType> = new Set(["text", "url", "email", "color", ...NUMBER_TYPES, "checkbox", "date", "datetime", "enum", "status"]);
const GROUPABLE: ReadonlySet<FieldType> = new Set(["text", "url", "email", "color", ...NUMBER_TYPES, "checkbox", "date", "enum", "status", "entity"]);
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
export function prepare(schema: LoadedSchema, input: { type: string; filter?: unknown; includeDeleted?: boolean; timeZone?: string }, access?: Access): Prepared {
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
  if (access) {
    const own = access.rows(type.key, "view");
    if (own === "deny") throw new QueryError(`unknown entity type "${input.type}"`);
    if (own) {
      const compiled = compileFilter(own, schema.storage, { alias: ALIAS, entityType: type.key, paramOffset: params.length });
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
      paramOffset: params.length,
      ...(rowFilter ? { rowFilter } : {}),
    });
    where.push(compiled.sql);
    params.push(...compiled.params);
  }
  return { type, where, params };
}

export async function queryRecords(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, input: QueryInput, access?: Access): Promise<QueryResult> {
  const { type, where, params } = prepare(schema, input, access);
  const limit = input.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new QueryError(`limit must be 1..${MAX_LIMIT}`);

  const { keys, idDesc, order } = sortOrder(schema, type, input.sort);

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

  const sql = `SELECT ${selectColumns(type, ALIAS)} FROM "${type.table}" ${ALIAS}
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order.join(", ")} LIMIT ${limit + 1}`;
  const res = await db.query(sql, params);
  const records = res.rows.slice(0, limit).map((r) => rowToRecord(type, r));
  const last = records[records.length - 1];
  const nextCursor = res.rows.length > limit && last ? encodeCursor(keys.map((k) => sortValue(k.def, last.fields[k.def.key])), last.id) : null;
  return { records, nextCursor };
}

function sortOrder(schema: LoadedSchema, type: EntityTypeMeta, sort: readonly SortKey[] | undefined) {
  const keys = (sort ?? []).map((s) => {
    const f = type.fields.get(s.field);
    if (!f) throw new QueryError(`unknown sort field "${s.field}"`);
    if (!SORTABLE.has(f.def.type)) throw new QueryError(`cannot sort by ${f.def.type} field "${s.field}"`);
    if (s.dir !== undefined && s.dir !== "asc" && s.dir !== "desc") throw new QueryError(`sort direction must be asc or desc`);
    return { def: f.def, desc: s.dir === "desc", ...fieldValueExpr(schema.storage, ALIAS, type.key, f.def) };
  });
  // id breaks ties, in the direction of the first key, so the order is total and pagination is stable.
  const idDesc = keys[0]?.desc ?? false;
  const order = [...keys.map((k) => `${k.expr} ${k.desc ? "DESC NULLS FIRST" : "ASC NULLS LAST"}`), `${ALIAS}.id ${idDesc ? "DESC" : "ASC"}`];
  return { keys, idDesc, order };
}

export const MAX_VIEW_IDS = 100_000;

/**
 * Ordered ids of every record in a view (realtime subscriptions, ADR-0010). Optionally restricted to some ids.
 * Throws when the view holds more than MAX_VIEW_IDS records.
 */
export async function queryIds(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; sort?: readonly SortKey[]; onlyIds?: readonly number[]; timeZone?: string },
  access?: Access,
): Promise<number[]> {
  const { type, where, params } = prepare(schema, input, access);
  const { order } = sortOrder(schema, type, input.sort);
  if (input.onlyIds) {
    params.push(input.onlyIds);
    where.push(`${ALIAS}.id = ANY($${params.length}::bigint[])`);
  }
  const res = await db.query(
    `SELECT ${ALIAS}.id FROM "${type.table}" ${ALIAS} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order.join(", ")} LIMIT ${MAX_VIEW_IDS + 1}`,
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

export interface GroupCount {
  value: unknown;
  count: number;
}

/** Counts per value of one field, for grid grouping and totals. Ordered by value, empty last. */
export async function groupCounts(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  input: { type: string; filter?: unknown; field: string; timeZone?: string },
  access?: Access,
): Promise<GroupCount[]> {
  const { type, where, params } = prepare(schema, input, access);
  const f = type.fields.get(input.field);
  if (!f) throw new QueryError(`unknown field "${input.field}"`);
  if (!GROUPABLE.has(f.def.type)) throw new QueryError(`cannot group by ${f.def.type} field "${input.field}"`);
  const filterSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  if (f.def.type === "entity") {
    const s = schema.storage.field(type.key, f.def);
    const id = s.kind === "column" ? `${ALIAS}."${s.column}"` : `((${ALIAS}.data->'${f.def.key}')->>'id')::bigint`;
    const t = s.kind === "column" ? (s.typeColumn ? `${ALIAS}."${s.typeColumn}"` : `'${f.def.targets?.[0] ?? ""}'`) : `((${ALIAS}.data->'${f.def.key}')->>'type')`;
    const res = await db.query(
      `SELECT ${t} AS type, ${id} AS id, count(*) AS n FROM "${type.table}" ${ALIAS} ${filterSql} GROUP BY 1, 2 ORDER BY 1 NULLS LAST, 2 NULLS LAST`,
      params,
    );
    return res.rows.map((r) => ({ value: r.id === null ? null : { type: r.type, id: r.id }, count: Number(r.n) }));
  }
  const { expr } = fieldValueExpr(schema.storage, ALIAS, type.key, f.def);
  const res = await db.query(`SELECT ${expr} AS v, count(*) AS n FROM "${type.table}" ${ALIAS} ${filterSql} GROUP BY 1 ORDER BY 1 NULLS LAST`, params);
  return res.rows.map((r) => ({ value: r.v ?? null, count: Number(r.n) }));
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
