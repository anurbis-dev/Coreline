// Mapping between entity table rows and records (field values keyed by field key).

import { formulaValue, type EntityRef } from "@coreline/shared";
import { PROJECT_TYPE, type EntityTypeMeta, type FieldMeta } from "../meta/meta.ts";
import { queryValue } from "./query-fields.ts";

export interface StoredRecord {
  type: string;
  id: number;
  version: number;
  projectId: number | null;
  createdAt: string;
  updatedAt: string;
  deleted: boolean;
  /** Field values by field key, built-in fields included (id, project, created_at, updated_at). */
  fields: Record<string, unknown>;
}

/** Column list for SELECT: system columns, data, and every promoted field column. */
export function selectColumns(type: EntityTypeMeta, alias = ""): string {
  const a = alias ? `${alias}.` : "";
  const cols = ["id", "project_id", "version", "created_at", "updated_at", "deleted_at", "data"].map((c) => `${a}"${c}"`);
  for (const f of type.fields.values()) {
    if (f.builtin || f.storage.kind !== "column") continue;
    cols.push(`${a}"${f.storage.column}"`);
    if (f.storage.typeColumn) cols.push(`${a}"${f.storage.typeColumn}"`);
  }
  return cols.join(", ");
}

export function rowToRecord(type: EntityTypeMeta, row: Record<string, unknown>): StoredRecord {
  const data = (row.data ?? {}) as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const f of type.fields.values()) {
    if (f.builtin) continue;
    // Computed fields (ADR-0070, ADR-0093) only when the read computed them: a record from a write or a delta leaves
    // them out, so a client keeps the value it has rather than taking a null.
    if (f.def.computed) {
      const v = row[`q:${f.def.key}`];
      if (v !== undefined) fields[f.def.key] = f.storage.kind === "formula" ? formulaValue(f.def, v) : queryValue(f.def, v);
      continue;
    }
    fields[f.def.key] = f.storage.kind === "json" ? (data[f.def.key] ?? null) : columnValue(f, row);
  }
  fields.id = row.id;
  fields.created_at = row.created_at;
  fields.updated_at = row.updated_at;
  if (type.projectScoped) fields.project = row.project_id == null ? null : { type: PROJECT_TYPE, id: row.project_id };
  return {
    type: type.key,
    id: row.id as number,
    version: row.version as number,
    projectId: (row.project_id as number | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    deleted: row.deleted_at != null,
    fields,
  };
}

function columnValue(f: FieldMeta, row: Record<string, unknown>): unknown {
  if (f.storage.kind !== "column") throw new Error("not a column field");
  const v = row[f.storage.column];
  if (v === null || v === undefined) return null;
  if (f.def.type === "entity") {
    const type = f.storage.typeColumn ? (row[f.storage.typeColumn] as string) : (f.def.targets?.[0] ?? "");
    return { type, id: v as number } satisfies EntityRef;
  }
  // Field date-times use one format whatever the storage: ISO 8601 UTC with milliseconds (as normalized on write).
  if (f.def.type === "datetime") return new Date(v as string).toISOString();
  return v;
}

/** Canonical JSON for change detection: object keys sorted. */
export function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
}
