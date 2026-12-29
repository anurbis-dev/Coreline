// Schema export and import as one JSON document (ROADMAP M1/M4: move a schema to another server as one file).
// Import only adds: items that already exist must match, otherwise the import stops before changing anything.

import type pg from "pg";
import { FIELD_TYPES_FOR_RESULT, checkFormula, cleanNames, hasNames, isEntityRef, missingNames, namesProblem, type FieldDef, type FieldType, type Names, type Schema } from "@coreline/shared";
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
  /** Translations of the label (ADR-0119); an import adds the languages an existing field lacks. */
  names?: Names;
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
  /** Translations of the label and the plural label (ADR-0119). */
  names?: Names;
  pluralNames?: Names;
}

export interface ExportedStatusList {
  key: string;
  label: string;
  names?: Names;
  statuses: Array<{ key: string; label: string; color: string; hidden?: boolean; names?: Names }>;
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
    pool.query("SELECT key, label, names FROM status_lists ORDER BY key"),
    pool.query("SELECT list_key, key, label, color, hidden, names FROM statuses ORDER BY list_key, position"),
    pool.query("SELECT key, label, label_plural, project_scoped, description, core, project_default, searchable, thumbnail, names, plural_names FROM entity_types WHERE deleted_at IS NULL ORDER BY created_at, key"),
    pool.query("SELECT * FROM fields WHERE deleted_at IS NULL ORDER BY entity_type, position, key"),
  ]);
  return {
    format: SCHEMA_FORMAT,
    version: SCHEMA_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    statusLists: lists.rows.map((l) => ({
      key: l.key,
      label: l.label,
      ...namesOf("names", l.names),
      statuses: statuses.rows
        .filter((s) => s.list_key === l.key)
        .map((s) => ({ key: s.key, label: s.label, color: s.color, ...(s.hidden ? { hidden: true } : {}), ...namesOf("names", s.names) })),
    })),
    entityTypes: types.rows.map((t) => ({
      key: t.key,
      label: t.label,
      labelPlural: t.label_plural,
      ...namesOf("names", t.names),
      ...namesOf("pluralNames", t.plural_names),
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
          ...namesOf("names", f.names),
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
  /**
   * Existing items that gain translations for languages they lack (ADR-0119), as "type shot", "type shot (plural)",
   * "field shot.code", "choice task.priority.low", "status list task_status", "status task_status.wtg". A translation
   * an item already has is never changed.
   */
  names: string[];
}

/** Compares a document with the current schema. Nothing is changed. */
export async function planImport(pool: pg.Pool, doc: unknown): Promise<{ doc: SchemaDocument; plan: ImportPlan }> {
  const d = checkDocument(doc);
  const current = await exportSchema(pool);
  const plan: ImportPlan = { statusLists: [], entityTypes: [], fields: [], conflicts: [], names: [] };
  const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
  // Translations are checked before anything changes, so a bad one cannot leave an import half done (ADR-0119).
  const checkNames = (what: string, value: unknown) => {
    const problem = namesProblem(value);
    if (problem) plan.conflicts.push(`${what}: ${problem}`);
  };
  for (const list of d.statusLists) {
    checkNames(`status list "${list.key}"`, list.names);
    for (const st of list.statuses ?? []) checkNames(`status "${list.key}.${st.key}"`, st.names);
  }
  for (const type of d.entityTypes) {
    checkNames(`entity type "${type.key}"`, type.names);
    checkNames(`entity type "${type.key}" (plural)`, type.pluralNames);
    for (const field of type.fields ?? []) {
      checkNames(`field "${type.key}.${field.key}"`, field.names);
      for (const choice of choicesIn(field.settings)) checkNames(`choice "${type.key}.${field.key}.${choice.key}"`, choice.names);
    }
  }

  for (const list of d.statusLists) {
    const existing = current.statusLists.find((l) => l.key === list.key);
    if (!existing) plan.statusLists.push(list.key);
    else if (!same(existing.statuses.map((s) => s.key), list.statuses.map((s) => s.key))) plan.conflicts.push(`status list "${list.key}" has different statuses`);
    else {
      if (adds(existing.names, list.names)) plan.names.push(`status list ${list.key}`);
      for (const st of list.statuses) if (adds(existing.statuses.find((x) => x.key === st.key)?.names, st.names)) plan.names.push(`status ${list.key}.${st.key}`);
    }
  }
  for (const type of d.entityTypes) {
    const existing = current.entityTypes.find((t) => t.key === type.key);
    if (!existing) plan.entityTypes.push(type.key);
    else if (existing.projectScoped !== type.projectScoped) plan.conflicts.push(`entity type "${type.key}" differs in project scoping`);
    else {
      if (adds(existing.names, type.names)) plan.names.push(`type ${type.key}`);
      if (adds(existing.pluralNames, type.pluralNames)) plan.names.push(`type ${type.key} (plural)`);
    }
    for (const field of type.fields) {
      const ef = existing?.fields.find((f) => f.key === field.key);
      if (!ef) plan.fields.push(`${type.key}.${field.key}`);
      // A different default is no conflict: the existing field keeps its own (ADR-0030).
      else if (ef.type !== field.type || ef.filterable !== field.filterable || !same(compared(ef.settings), compared(field.settings ?? {})))
        plan.conflicts.push(`field "${type.key}.${field.key}" differs (type, filterable, or settings)`);
      else {
        if (adds(ef.names, field.names)) plan.names.push(`field ${type.key}.${field.key}`);
        for (const choice of choicesIn(field.settings)) if (adds(choicesIn(ef.settings).find((x) => x.key === choice.key)?.names, choice.names)) plan.names.push(`choice ${type.key}.${field.key}.${choice.key}`);
      }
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
        ...(type.names !== undefined ? { names: type.names } : {}),
        ...(type.pluralNames !== undefined ? { pluralNames: type.pluralNames } : {}),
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
  if (plan.names.length) await addNames(pool, meta, actorId, d);
  return plan;
}

/**
 * Adds the translations the document has and existing items lack (ADR-0119), one schema change per item; a translation
 * an item has is never changed. Read again here, so the items this import just created count as having theirs.
 */
async function addNames(pool: pg.Pool, meta: MetaService, actorId: number | null, d: SchemaDocument): Promise<void> {
  const current = await exportSchema(pool);
  for (const list of d.statusLists) {
    const held = current.statusLists.find((l) => l.key === list.key);
    if (!held) continue;
    const names = missingNames(held.names, list.names);
    const statusesChange = list.statuses.some((st) => adds(held.statuses.find((x) => x.key === st.key)?.names, st.names));
    if (!hasNames(names) && !statusesChange) continue;
    await meta.updateStatusList(actorId, list.key, {
      ...(hasNames(names) ? { names } : {}),
      ...(statusesChange
        ? {
            statuses: held.statuses.map((st) => {
              const extra = missingNames(st.names, list.statuses.find((x) => x.key === st.key)?.names);
              return { ...st, ...(hasNames(st.names) || hasNames(extra) ? { names: { ...st.names, ...extra } } : {}) };
            }),
          }
        : {}),
    });
  }
  for (const type of d.entityTypes) {
    const held = current.entityTypes.find((t) => t.key === type.key);
    if (!held) continue;
    const names = missingNames(held.names, type.names);
    const pluralNames = missingNames(held.pluralNames, type.pluralNames);
    if (hasNames(names) || hasNames(pluralNames)) await meta.updateEntityType(actorId, type.key, { ...(hasNames(names) ? { names } : {}), ...(hasNames(pluralNames) ? { pluralNames } : {}) });
    for (const field of type.fields) {
      const hf = held.fields.find((f) => f.key === field.key);
      if (!hf) continue;
      const fieldNames = missingNames(hf.names, field.names);
      const values = choicesIn(hf.settings);
      // A query field's choices are its summarized field's (ADR-0070): translated there, not here.
      const ownChoices = !("query" in hf.settings) && values.length > 0;
      const choicesChange = ownChoices && choicesIn(field.settings).some((c) => adds(values.find((x) => x.key === c.key)?.names, c.names));
      if (!hasNames(fieldNames) && !choicesChange) continue;
      await meta.updateField(actorId, type.key, field.key, {
        ...(hasNames(fieldNames) ? { names: fieldNames } : {}),
        ...(choicesChange
          ? {
              settings: {
                values: values.map((c) => {
                  const extra = missingNames(c.names, choicesIn(field.settings).find((x) => x.key === c.key)?.names);
                  return { ...c, ...(hasNames(c.names) || hasNames(extra) ? { names: { ...c.names, ...extra } } : {}) };
                }),
              },
            }
          : {}),
      });
    }
  }
}

/** Whether `extra` has a translation for a language `held` lacks. */
function adds(held: Names | undefined, extra: unknown): boolean {
  return hasNames(missingNames(held, cleanNames(extra)));
}

/** The choices in a field's settings (enum, multi_enum), or none. */
function choicesIn(settings: Record<string, unknown> | undefined): Array<{ key: string; label: string; color?: string; hidden?: boolean; names?: Names }> {
  const values = settings?.values;
  return Array.isArray(values) ? values.filter((v) => typeof v?.key === "string") : [];
}

/** `{ [key]: names }` when the stored map has a translation, else nothing (exports stay as before without them). */
function namesOf(key: "names" | "pluralNames", stored: unknown): Record<string, Names> {
  const names = cleanNames(stored);
  return hasNames(names) ? { [key]: names } : {};
}

/** Settings as compared on import: without the default (ADR-0030) and without choice translations (ADR-0119). */
function compared(settings: Record<string, unknown>): Record<string, unknown> {
  const rest = withoutDefault(settings);
  if (!Array.isArray(rest.values)) return rest;
  return { ...rest, values: rest.values.map((v: unknown) => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "names")) : v)) };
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
