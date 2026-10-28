// Global search (ADR-0021): records of every searchable type the reader may see, by their display field.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { PROJECT_TYPE } from "../meta/meta.ts";
import { queryRecords, QueryError } from "./query.ts";

export interface SearchGroup {
  type: string;
  label: string;
  records: Array<{ id: number; display: string; project: number | null }>;
}

/**
 * Every part of `q` must appear in the record's display field (name, code, ...). Types are searched in parallel;
 * types an administrator excluded from search (`searchable: false`) and types without a display field are skipped.
 * Only the display field is searched so a filterable display field's trigram index keeps this fast on big projects;
 * the search filter on a type's own page searches all its text fields.
 */
export async function globalSearch(
  pool: pg.Pool,
  access: Access,
  input: { q: string; project?: number; types?: string[]; limit?: number },
): Promise<{ results: SearchGroup[] }> {
  const q = input.q.trim();
  if (!q) return { results: [] };
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
  const types = [...access.schema.types.values()].filter((t) => t.searchable && t.displayField && (!input.types || input.types.includes(t.key)));
  if (input.types) for (const k of input.types) if (!access.schema.types.has(k)) throw new QueryError(`unknown entity type "${k}"`);
  const groups = await Promise.all(
    types.map(async (t): Promise<SearchGroup | null> => {
      const parts: unknown[] = [{ search: q, fields: [t.displayField] }];
      if (input.project !== undefined && t.projectScoped) parts.push({ field: "project", op: "is", value: { type: PROJECT_TYPE, id: input.project } });
      if (input.project !== undefined && t.key === PROJECT_TYPE) parts.push({ field: "id", op: "is", value: input.project });
      const r = await queryRecords(pool, access.schema, { type: t.key, filter: { and: parts }, sort: [{ field: t.displayField! }], limit }, access);
      if (!r.records.length) return null;
      return {
        type: t.key,
        label: t.labelPlural,
        records: r.records.map((rec) => ({ id: rec.id, display: String(rec.fields[t.displayField!] ?? ""), project: rec.projectId })),
      };
    }),
  );
  return { results: groups.filter((g): g is SearchGroup => g !== null) };
}
