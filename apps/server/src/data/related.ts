// Related records (ADR-0062): the records that link to a record through any link field, and the records that link to
// those, as the reader may see them. A shot's tasks and versions, and the notes about them; the record page rolls its
// activity and notes up from these.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { queryRecords } from "./query.ts";

export const MAX_RELATED = 2000;
const CHUNK = 500;

export interface Ref {
  type: string;
  id: number;
}

export interface RelatedResult {
  records: Ref[];
  /** The walk stopped at MAX_RELATED records. */
  truncated: boolean;
}

/**
 * The records linking to `type`/`id` (depth 1) and to those (depth 2), through link fields and records the reader may
 * see, without the record itself; `types` limits the answer, not the walk. Null when the record is not visible.
 */
export async function relatedRecords(pool: pg.Pool, access: Access, input: { type: string; id: number; depth?: number; types?: string[] }): Promise<RelatedResult | null> {
  const schema = access.schema;
  if (!schema.types.has(input.type)) return null;
  const self = await queryRecords(pool, schema, { type: input.type, filter: { field: "id", op: "is", value: input.id }, limit: 1 }, access);
  if (!self.records.length) return null;

  const depth = input.depth ?? 2;
  const seen = new Set<string>([`${input.type}:${input.id}`]);
  const found: Ref[] = [];
  let truncated = false;
  let frontier: Ref[] = [{ type: input.type, id: input.id }];
  for (let level = 0; level < depth && frontier.length && !truncated; level++) {
    const next: Ref[] = [];
    const byType = new Map<string, number[]>();
    for (const r of frontier) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
    // Every visible link field, of every visible type, that can point at a type in the frontier.
    walk: for (const t of schema.types.values()) {
      for (const f of t.fields.values()) {
        const def = f.def;
        if (def.type !== "entity" && def.type !== "multi_entity") continue;
        for (const target of def.targets ?? []) {
          const ids = byType.get(target);
          if (!ids) continue;
          for (let i = 0; i < ids.length; i += CHUNK) {
            const value = ids.slice(i, i + CHUNK).map((id) => ({ type: target, id }));
            const filter = { field: def.key, op: def.type === "entity" ? "in" : "contains_any", value };
            let cursor: string | null = null;
            do {
              const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(pool, schema, { type: t.key, filter, limit: 1000, cursor }, access);
              for (const r of page.records) {
                const key = `${t.key}:${r.id}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const ref = { type: t.key, id: r.id };
                found.push(ref);
                next.push(ref);
                if (found.length >= MAX_RELATED) {
                  truncated = true;
                  break walk;
                }
              }
              cursor = page.nextCursor;
            } while (cursor);
          }
        }
      }
    }
    frontier = next;
  }
  const keep = input.types ? new Set(input.types) : null;
  return { records: keep ? found.filter((r) => keep.has(r.type)) : found, truncated };
}
