// The records behind a query field's value for one record (ADR-0104): the filter, in the shared filter language, that
// selects exactly the child records the reader's value is computed from, and for `latest` the record itself. The
// client feeds the filter to its normal live view, so paging and realtime come for free.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { queryReadable } from "./computed.ts";
import { QueryError, queryRecords } from "./query.ts";
import { querySql, type QueryOp } from "./query-fields.ts";

export interface QueryDrill {
  field: string;
  source: { type: string; id: number };
  op: QueryOp;
  /** The reader's value of the field, as a record read gives it. */
  value: unknown;
  /** The child type and its link to the source record. */
  type: string;
  via: string;
  filter: unknown;
  /** `latest` only: the record the value comes from, or null. */
  latest?: { type: string; id: number } | null;
}

/**
 * The drill-down of `type.field` for record `id`, as the reader sees it; null (a 404) when the record is not one they
 * may see, the field is not one they may see, or its value is unknown to them. A visible field that is not a query
 * field is a QueryError (a 400).
 */
export async function queryDrill(
  db: pg.Pool | pg.ClientBase,
  schema: LoadedSchema,
  access: Access,
  input: { type: string; id: number; field: string; timeZone?: string | undefined },
): Promise<QueryDrill | null> {
  const { type, id, field } = input;
  // Field permissions (finance fields included, ADR-0088) are in the reader's schema: a hidden field is not there.
  if (!access.schema.types.get(type)?.fields.has(field)) return null;
  const meta = schema.types.get(type)?.fields.get(field);
  if (!meta) return null;
  if (meta.storage.kind !== "query") throw new QueryError(`"${type}.${field}" is not a query field`);
  // The value is null for a reader who may not see what it reads (ADR-0070): nothing to list.
  if (!queryReadable(schema, access, meta)) return null;
  const spec = meta.storage.spec;
  const tz = input.timeZone ? { timeZone: input.timeZone } : {};
  const res = await queryRecords(db, schema, { type, filter: { field: "id", op: "is", value: id }, limit: 1, ...tz }, access);
  const record = res.records[0];
  if (!record) return null;
  const via = schema.types.get(spec.type)!.fields.get(spec.via)!.def;
  const link = { field: via.key, op: via.type === "multi_entity" ? "contains" : "is", value: { type, id } };
  const filter = spec.filter === undefined ? link : { and: [link, spec.filter] };
  const out: QueryDrill = { field, source: { type, id }, op: spec.op, value: record.fields[field] ?? null, type: spec.type, via: via.key, filter };
  if (spec.op === "latest") {
    // The same expression as the value, reading the record's id: the same order, nulls and ties.
    const params: unknown[] = [];
    const expr = querySql({ schema, access, params, ...tz }, "t", type, meta.def, { latestId: true });
    params.push(id);
    const r = await db.query(`SELECT ${expr} AS v FROM ${schema.storage.table(type)} t WHERE t.id = $${params.length}::bigint`, params);
    const v = r.rows[0]?.v;
    out.latest = v === null || v === undefined ? null : { type: spec.type, id: Number(v) };
  }
  return out;
}
