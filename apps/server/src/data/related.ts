// Related records (ADR-0062): the records that link to a record through a link field, and the records that link to
// those, as the reader may see them. A shot's tasks and versions, and the notes about them; the record page rolls its
// activity and notes up from these.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { prepare } from "./query.ts";

export const MAX_RELATED = 2000;
const CHUNK = 500;

export interface Ref {
  type: string;
  id: number;
}

export interface RelatedResult {
  records: Ref[];
  /** More records were related than MAX_RELATED; the list stops there. */
  truncated: boolean;
}

/** Ids of the reader's visible records of `type` matching a filter, in id order, at most `limit`. */
async function ids(pool: pg.Pool, access: Access, type: string, filter: unknown, includeDeleted: boolean, limit: number): Promise<number[]> {
  const p = prepare(access.schema, { type, filter, includeDeleted }, access);
  const r = await pool.query(`SELECT t.id FROM "${p.type.table}" t WHERE ${p.where.join(" AND ") || "TRUE"} ORDER BY t.id LIMIT ${limit}`, p.params);
  return r.rows.map((x) => Number(x.id));
}

/**
 * The records linking to `type`/`id` (depth 1) and to those (depth 2), through link fields and records the reader may
 * see, without the record itself; `types` limits the answer, not the walk. Links that only group records (the
 * built-in project link) or tie records of one type together (task dependencies, note replies) are not followed: they
 * would lead from a shot to other shots' work. With `includeDeleted` (the activity feed), deleted records count too.
 * Null when the record is not visible. Only ids are read.
 */
export async function relatedRecords(
  pool: pg.Pool,
  access: Access,
  input: { type: string; id: number; depth?: number; types?: string[]; includeDeleted?: boolean },
): Promise<RelatedResult | null> {
  const schema = access.schema;
  if (!schema.types.has(input.type)) return null;
  const deleted = input.includeDeleted ?? false;
  if (!(await ids(pool, access, input.type, { field: "id", op: "is", value: input.id }, deleted, 1)).length) return null;

  const depth = input.depth ?? 2;
  const seen = new Set<string>([`${input.type}:${input.id}`]);
  const found: Ref[] = [];
  let truncated = false;
  let frontier: Ref[] = [{ type: input.type, id: input.id }];
  for (let level = 0; level < depth && frontier.length && !truncated; level++) {
    const next: Ref[] = [];
    const byType = new Map<string, number[]>();
    for (const r of frontier) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
    walk: for (const t of schema.types.values()) {
      for (const f of t.fields.values()) {
        const def = f.def;
        // A computed link (a query field's latest record, ADR-0097) only repeats a stored one the other way.
        if ((def.type !== "entity" && def.type !== "multi_entity") || f.builtin || def.computed) continue;
        for (const target of def.targets ?? []) {
          const list = byType.get(target);
          if (!list || target === t.key) continue;
          for (let i = 0; i < list.length; i += CHUNK) {
            const value = list.slice(i, i + CHUNK).map((id) => ({ type: target, id }));
            const filter = { field: def.key, op: def.type === "entity" ? "in" : "contains_any", value };
            // One more than room is left, to tell a full list from a cut one.
            for (const id of await ids(pool, access, t.key, filter, deleted, MAX_RELATED - found.length + 1)) {
              const key = `${t.key}:${id}`;
              if (seen.has(key)) continue;
              if (found.length >= MAX_RELATED) {
                truncated = true;
                break walk;
              }
              seen.add(key);
              const ref = { type: t.key, id };
              found.push(ref);
              next.push(ref);
            }
          }
        }
      }
    }
    frontier = next;
  }
  const keep = input.types ? new Set(input.types) : null;
  return { records: keep ? found.filter((r) => keep.has(r.type)) : found, truncated };
}
