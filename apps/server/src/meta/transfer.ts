// Schema export and import as one JSON document (ROADMAP M1/M4: move a schema to another server as one file).
// Import only adds: items that already exist must match, otherwise the import stops before changing anything.

import type pg from "pg";
import { FIELD_TYPES_FOR_RESULT, checkFormula, isEntityRef, type FieldDef, type FieldType, type Schema } from "@coreline/shared";
import { canonical } from "../data/records.ts";
import { MetaError, PROJECT_TYPE, type MetaService } from "./meta.ts";
import type { ThumbnailSource } from "./thumbnail.ts";

export const SCHEMA_FORMAT = "cuetrack-schema";
export const SCHEMA_FORMAT_VERSION = 1;

export interface ExportedField {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  filterable: boolean;
  settings: Record<string, unknown>;
  description?: string;
  /** False when new projects do not use the field (ADR-0031); absent means true. Not compared on import. */
  projectDefault?: boolean;
}

export interface ExportedEntityType {
  key: string;
  label: string;
  labelPlural: string;
  projectScoped: boolean;
  fields: ExportedField[];
  description?: string;
  core?: boolean;
  projectDefault?: boolean;
  searchable?: boolean;
  /** Thumbnail sources (ADR-0028); absent: the type's default. */
  thumbnail?: ThumbnailSource[];
}

export interface ExportedStatusList {
  key: string;
  label: string;
  statuses: Array<{ key: string; label: string; color: string; hidden?: boolean }>;
}

export interface SchemaDocument {
  format: typeof SCHEMA_FORMAT;
  version: typeof SCHEMA_FORMAT_VERSION;
  exportedAt: string;
  statusLists: ExportedStatusList[];
  entityTypes: ExportedEntityType[];
}

export async function exportSchema(pool: pg.Pool): Promise<SchemaDocument> {
  const [lists, statuses, types, fields] = await Promise.all([
    pool.query("SELECT key, label FROM status_lists ORDER BY key"),
    pool.query("SELECT list_key, key, label, color, hidden FROM statuses ORDER BY list_key, position"),
    pool.query("SELECT key, label, label_plural, project_scoped, description, core, project_default, searchable, thumbnail FROM entity_types WHERE deleted_at IS NULL ORDER BY created_at, key"),
    pool.query("SELECT * FROM fields WHERE deleted_at IS NULL ORDER BY entity_type, position, key"),
  ]);
  return {
    format: SCHEMA_FORMAT,
    version: SCHEMA_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    statusLists: lists.rows.map((l) => ({
      key: l.key,
      label: l.label,
      statuses: statuses.rows.filter((s) => s.list_key === l.key).map((s) => ({ key: s.key, label: s.label, color: s.color, ...(s.hidden ? { hidden: true } : {}) })),
    })),
    entityTypes: types.rows.map((t) => ({
      key: t.key,
      label: t.label,
      labelPlural: t.label_plural,
      projectScoped: t.project_scoped,
      ...(t.description ? { description: t.description } : {}),
      ...(t.core ? { core: true } : {}),
      ...(t.project_default ? {} : { projectDefault: false }),
      ...(t.searchable ? {} : { searchable: false }),
      ...(t.thumbnail ? { thumbnail: t.thumbnail } : {}),
      fields: fields.rows
        .filter((f) => f.entity_type === t.key)
        .map((f) => ({
          key: f.key,
          label: f.label,
          type: f.type,
          required: f.required,
          filterable: f.filterable,
          settings: exportedSettings(f.settings),
          ...(f.description ? { description: f.description } : {}),
          ...(f.project_default ? {} : { projectDefault: false }),
        })),
    })),
  };
}

export interface ImportPlan {
  statusLists: string[];
  entityTypes: string[];
  /** "type.field" */
  fields: string[];
  /** Items present on both sides that differ; any conflict blocks the import. */
  conflicts: string[];
}

/** Compares a document with the current schema. Nothing is changed. */
export async function planImport(pool: pg.Pool, doc: unknown): Promise<{ doc: SchemaDocument; plan: ImportPlan }> {
  const d = checkDocument(doc);
  const current = await exportSchema(pool);
  const plan: ImportPlan = { statusLists: [], entityTypes: [], fields: [], conflicts: [] };
  const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

  for (const list of d.statusLists) {
    const existing = current.statusLists.find((l) => l.key === list.key);
    if (!existing) plan.statusLists.push(list.key);
    else if (!same(existing.statuses.map((s) => s.key), list.statuses.map((s) => s.key))) plan.conflicts.push(`status list "${list.key}" has different statuses`);
  }
  for (const type of d.entityTypes) {
    const existing = current.entityTypes.find((t) => t.key === type.key);
    if (!existing) plan.entityTypes.push(type.key);
    else if (existing.projectScoped !== type.projectScoped) plan.conflicts.push(`entity type "${type.key}" differs in project scoping`);
    for (const field of type.fields) {
      const ef = existing?.fields.find((f) => f.key === field.key);
      if (!ef) plan.fields.push(`${type.key}.${field.key}`);
      // A different default is no conflict: the existing field keeps its own (ADR-0030).
      else if (ef.type !== field.type || ef.filterable !== field.filterable || !same(withoutDefault(ef.settings), withoutDefault(field.settings ?? {})))
        plan.conflicts.push(`field "${type.key}.${field.key}" differs (type, filterable, or settings)`);
    }
  }
  // Thumbnail sources are set after every field exists, so they are checked here, before anything changes.
  const fieldOf = (type: string, key: string) =>
    d.entityTypes.find((t) => t.key === type)?.fields.find((f) => f.key === key) ?? current.entityTypes.find((t) => t.key === type)?.fields.find((f) => f.key === key);
  const isFile = (f: ExportedField | undefined) => f?.type === "file" || f?.type === "image";
  for (const type of d.entityTypes) {
    if (!plan.entityTypes.includes(type.key) || !type.thumbnail) continue;
    for (const s of type.thumbnail) {
      const ok =
        "field" in s
          ? isFile(fieldOf(type.key, s.field))
          : "link" in s
            ? fieldOf(type.key, s.link)?.type === "entity"
            : "path" in s
              ? fieldOf(type.key, s.path.split(".")[0]!.split(":")[0]!)?.type === "entity"
              : "latest" in s
                ? isFile(fieldOf(s.latest.type, s.latest.field)) && ["entity", "multi_entity"].includes(fieldOf(s.latest.type, s.latest.via)?.type ?? "")
                : false;
      if (!ok) plan.conflicts.push(`thumbnail source ${JSON.stringify(s)} of "${type.key}" names a missing or unsuitable field`);
    }
  }
  // Query fields (ADR-0070) are created after every stored field; what they read must be in the document or here.
  const isQuery = (f: ExportedField | undefined) => !!f?.settings && typeof f.settings === "object" && "query" in f.settings;
  for (const type of d.entityTypes)
    for (const field of type.fields) {
      if (!plan.fields.includes(`${type.key}.${field.key}`) || !isQuery(field)) continue;
      const q = field.settings.query as { type?: unknown; via?: unknown; field?: unknown };
      const via = typeof q?.type === "string" && typeof q.via === "string" ? fieldOf(q.type, q.via) : undefined;
      const summarized = typeof q?.type === "string" && typeof q.field === "string" ? fieldOf(q.type, q.field) : undefined;
      const ok =
        !!via &&
        (via.type === "entity" || via.type === "multi_entity") &&
        via.filterable &&
        Array.isArray(via.settings?.targets) &&
        (via.settings.targets as unknown[]).includes(type.key) &&
        (q.field === undefined || (!!summarized && !isQuery(summarized) && !(!!summarized.settings && "formula" in summarized.settings)));
      if (!ok) plan.conflicts.push(`query field "${type.key}.${field.key}" reads a missing or unsuitable field`);
    }
  // Formula fields (ADR-0093) are checked against the document and the current schema together, so a formula that
  // names a missing field stops the import before anything changes.
  const isFormula = (f: ExportedField | undefined) => !!f?.settings && typeof f.settings === "object" && "formula" in f.settings;
  const combined = combinedSchema(d, current);
  for (const type of d.entityTypes)
    for (const field of type.fields) {
      if (!plan.fields.includes(`${type.key}.${field.key}`) || !isFormula(field)) continue;
      const r = checkFormula(String(field.settings.formula), combined, type.key);
      if (!r.ok) plan.conflicts.push(`formula field "${type.key}.${field.key}": ${r.errors.map((e) => e.message).join(" ")}`);
      else if (!FIELD_TYPES_FOR_RESULT[r.formula.type].includes(field.type)) plan.conflicts.push(`formula field "${type.key}.${field.key}" gives values for ${FIELD_TYPES_FOR_RESULT[r.formula.type].join(", ")} fields, not ${field.type}`);
    }
  return { doc: d, plan };
}

/** Applies a document: status lists, then entity types, then fields (so link targets exist). */
export async function importSchema(pool: pg.Pool, meta: MetaService, actorId: number | null, doc: unknown): Promise<ImportPlan> {
  const { doc: d, plan } = await planImport(pool, doc);
  if (plan.conflicts.length > 0) throw new MetaError(`import blocked by conflicts: ${plan.conflicts.join("; ")}`);
  for (const list of d.statusLists) if (plan.statusLists.includes(list.key)) await meta.createStatusList(actorId, list);
  for (const type of d.entityTypes) {
    if (plan.entityTypes.includes(type.key) && type.key !== PROJECT_TYPE) {
      await meta.createEntityType(actorId, {
        key: type.key,
        label: type.label,
        labelPlural: type.labelPlural,
        projectScoped: type.projectScoped,
        ...(type.description !== undefined ? { description: type.description } : {}),
        ...(type.core !== undefined ? { core: type.core } : {}),
        ...(type.projectDefault !== undefined ? { projectDefault: type.projectDefault } : {}),
        ...(type.searchable !== undefined ? { searchable: type.searchable } : {}),
        // The document lists every field, the thumbnail field included when it has one.
        thumbnailField: false,
      });
    }
  }
  // Stored fields first, then query fields (ADR-0070), which read stored fields of other types, then formula fields
  // (ADR-0093), which may read both and each other.
  const kindOf = (f: ExportedField) => (!!f.settings && typeof f.settings === "object" ? ("query" in f.settings ? 1 : "formula" in f.settings ? 2 : 0) : 0);
  const formulas: Array<{ type: string; field: ExportedField }> = [];
  for (const pass of [0, 1])
    for (const type of d.entityTypes) {
      for (const field of type.fields) {
        if (!plan.fields.includes(`${type.key}.${field.key}`)) continue;
        if (kindOf(field) === 2 && pass === 0) formulas.push({ type: type.key, field });
        if (kindOf(field) === pass) await meta.createField(actorId, type.key, field);
      }
    }
  // A formula reading another formula of the document waits for it: rounds until none is left or none can be made.
  while (formulas.length) {
    const before = formulas.length;
    let refusal: MetaError | null = null;
    for (const item of [...formulas]) {
      try {
        await meta.createField(actorId, item.type, item.field);
        formulas.splice(formulas.indexOf(item), 1);
      } catch (e) {
        if (!(e instanceof MetaError)) throw e;
        refusal ??= e;
      }
    }
    // No progress in a full round: the first refusal says why.
    if (formulas.length === before && refusal) throw refusal;
  }
  // Thumbnail sources name fields and links, so they are set once every field exists.
  for (const type of d.entityTypes) {
    if (plan.entityTypes.includes(type.key) && type.thumbnail) await meta.updateEntityType(actorId, type.key, { thumbnail: type.thumbnail });
  }
  return plan;
}

/** Settings as exported: a default naming records by id is left out, because ids differ between servers (ADR-0030). */
function exportedSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const d = settings.default;
  const names = (Array.isArray(d) ? d : [d]).some(isEntityRef);
  return names ? withoutDefault(settings) : settings;
}

function withoutDefault(settings: Record<string, unknown>): Record<string, unknown> {
  const { default: _, ...rest } = settings;
  return rest;
}

function checkDocument(doc: unknown): SchemaDocument {
  const d = doc as Partial<SchemaDocument> | null;
  if (!d || d.format !== SCHEMA_FORMAT) throw new MetaError(`not a ${SCHEMA_FORMAT} document`);
  if (d.version !== SCHEMA_FORMAT_VERSION) throw new MetaError(`unsupported schema format version ${String(d.version)}`);
  if (!Array.isArray(d.statusLists) || !Array.isArray(d.entityTypes)) throw new MetaError("statusLists and entityTypes must be arrays");
  for (const t of d.entityTypes) if (!Array.isArray(t?.fields)) throw new MetaError(`entity type "${String(t?.key)}" has no fields array`);
  return d as SchemaDocument;
}

/** The document's types and fields over the current schema's, as the formula checker reads a schema (ADR-0093). */
function combinedSchema(d: SchemaDocument, current: SchemaDocument): Schema {
  const statuses = new Map<string, string[]>();
  for (const l of [...current.statusLists, ...d.statusLists]) statuses.set(l.key, l.statuses.map((x) => x.key));
  const out: Record<string, { key: string; fields: FieldDef[] }> = {};
  for (const t of [...current.entityTypes, ...d.entityTypes]) {
    const fields = new Map<string, FieldDef>((out[t.key]?.fields ?? []).map((f) => [f.key, f]));
    if (!out[t.key]) {
      fields.set("id", { key: "id", type: "number" });
      fields.set("created_at", { key: "created_at", type: "datetime" });
      fields.set("updated_at", { key: "updated_at", type: "datetime" });
      if (t.projectScoped) fields.set("project", { key: "project", type: "entity", targets: [PROJECT_TYPE] });
    }
    for (const f of t.fields) {
      const st = f.settings ?? {};
      const def: FieldDef = { key: f.key, type: f.type };
      if (Array.isArray(st.targets)) def.targets = st.targets as string[];
      if (Array.isArray(st.values)) def.values = (st.values as Array<{ key: string }>).map((v) => v.key);
      if (f.type === "status" && typeof st.statusList === "string") def.values = statuses.get(st.statusList) ?? [];
      if ("query" in st || "formula" in st) def.computed = true;
      fields.set(f.key, def);
    }
    out[t.key] = { key: t.key, fields: [...fields.values()] };
  }
  return out;
}
