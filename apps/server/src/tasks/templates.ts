// Task templates (ADR-0058): records of the template types named by `tasks.model`, applied to records as one journaled
// batch (undo restores the state before it). Applying again adds only the tasks a record is missing; a template never
// widens what a user may do, because the tasks are written with the caller's permissions.

import type pg from "pg";
import { evaluateFilter, isEntityRef, validateFilter, type EntityRef, type ResolvedFilter } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { queryRecords, QueryError } from "../data/query.ts";
import { applyBatch, type WriteOp } from "../data/write.ts";
import type { StoredRecord } from "../data/records.ts";
import { loadSettings } from "../settings.ts";
import { checkTasksModel, normalizeModel, TEMPLATE_ITEM_FIELDS, type TasksModel } from "./model.ts";

export const MAX_APPLY_RECORDS = 500;
export const MAX_APPLY_TASKS = 5000;

export interface TemplateItem {
  id: number;
  name: string;
  step: EntityRef | null;
  upstream: number[];
  order: number | null;
  /** Item fields that the task type also has, with the same field type: copied as defaults. */
  copy: Record<string, unknown>;
}

export interface Template {
  id: number;
  name: string;
  entityType: string;
  /** Null when the template applies to every record of its type. */
  condition: ResolvedFilter | null;
  /** Why the condition cannot be used; such a template applies to nothing. */
  problem: string | null;
  auto: boolean;
  /** Project ids; empty means every project. */
  projects: number[];
  items: TemplateItem[];
}

/** The task model when templates can run: a task type with link, name and template types that fit the schema. */
export async function templateModel(db: pg.Pool | pg.ClientBase, schema: LoadedSchema): Promise<(TasksModel & { link: string; name: string; templates: NonNullable<TasksModel["templates"]> }) | null> {
  const stored = (await loadSettings(db))["tasks.model"];
  if (!stored) return null;
  const m = normalizeModel(stored);
  if (!m.link || !m.name || !m.templates || checkTasksModel(schema, m) !== null) return null;
  return m as TasksModel & { link: string; name: string; templates: NonNullable<TasksModel["templates"]> };
}

/**
 * Every live template with its items, read as configuration (like notification rules): who may apply them is decided
 * by the writes they make, under the caller's permissions.
 */
export async function loadTemplates(db: pg.Pool, schema: LoadedSchema, model: NonNullable<Awaited<ReturnType<typeof templateModel>>>): Promise<Template[]> {
  const tmpl = await queryRecords(db, schema, { type: model.templates.type, limit: 1000, sort: [{ field: "id" }] });
  if (!tmpl.records.length) return [];
  const items = await queryRecords(db, schema, {
    type: model.templates.itemType,
    filter: { field: "template", op: "in", value: tmpl.records.map((t) => ({ type: model.templates.type, id: t.id })) },
    limit: 1000,
    sort: [{ field: "id" }],
  });
  const task = schema.types.get(model.type)!;
  const item = schema.types.get(model.templates.itemType)!;
  // Copied fields: an item field that the task has too, with the same type, other than the template's own fields.
  const copied = [...item.fields.values()].filter((f) => !f.builtin && !(f.def.key in TEMPLATE_ITEM_FIELDS) && task.fields.get(f.def.key)?.def.type === f.def.type).map((f) => f.def.key);
  const byTemplate = new Map<number, TemplateItem[]>();
  for (const r of items.records) {
    const t = r.fields.template;
    if (!isEntityRef(t)) continue;
    const list = byTemplate.get(t.id) ?? [];
    list.push({
      id: r.id,
      name: String(r.fields.name ?? ""),
      step: isEntityRef(r.fields.step) ? r.fields.step : null,
      upstream: Array.isArray(r.fields.upstream) ? (r.fields.upstream as unknown[]).filter(isEntityRef).map((x) => x.id) : [],
      order: typeof r.fields.order === "number" ? r.fields.order : null,
      copy: Object.fromEntries(copied.filter((k) => r.fields[k] !== null && r.fields[k] !== undefined).map((k) => [k, r.fields[k]])),
    });
    byTemplate.set(t.id, list);
  }
  return tmpl.records.map((r) => {
    const entityType = String(r.fields.entity_type ?? "");
    let condition: ResolvedFilter | null = null;
    let problem: string | null = schema.types.has(entityType) ? null : `unknown entity type "${entityType}"`;
    const text = r.fields.condition;
    if (!problem && typeof text === "string" && text.trim()) {
      try {
        // Relative dates and "me" have no meaning for a template: it is resolved once, without them.
        const v = validateFilter(JSON.parse(text), schema.schema, entityType, { relativeDates: false });
        if (v.ok) condition = v.filter;
        else problem = `condition: ${v.errors.map((e) => e.message).join("; ")}`;
      } catch {
        problem = "condition is not JSON";
      }
    }
    return {
      id: r.id,
      name: String(r.fields.name ?? ""),
      entityType,
      condition,
      problem,
      auto: r.fields.auto === true,
      projects: Array.isArray(r.fields.projects) ? (r.fields.projects as unknown[]).filter(isEntityRef).map((x) => x.id) : [],
      items: (byTemplate.get(r.id) ?? []).sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id - b.id),
    };
  });
}

/** The templates that apply to a record: its type, its project (or every project), and a condition it meets. */
export function templatesFor(templates: readonly Template[], type: string, fields: Record<string, unknown>, projectId: number | null): Template[] {
  return templates.filter(
    (t) =>
      t.entityType === type &&
      !t.problem &&
      (t.projects.length === 0 || (projectId !== null && t.projects.includes(projectId))) &&
      // Conditions see the record's own fields; a path through a link reads as empty.
      (!t.condition || evaluateFilter(t.condition, { type, id: 0, fields }, () => undefined)),
  );
}

type Model = NonNullable<Awaited<ReturnType<typeof templateModel>>>;

/**
 * Create operations for the tasks a record is missing. `record` is a link value (an id, or a ref created earlier in the
 * same batch); `existing` are its tasks now. Dependencies point at new or existing tasks of the same record.
 */
export function planTasks(
  model: Model,
  record: { link: { type: string; id: number } | { type: string; ref: string }; project: unknown; key: string },
  templates: readonly Template[],
  existing: ReadonlyArray<{ id: number; name: string; step: number | null }>,
): WriteOp[] {
  const slot = (name: string, step: EntityRef | null) => `${name}\u0000${step?.id ?? ""}`;
  const known = new Map<string, { type: string; id: number } | { type: string; ref: string }>(existing.map((t) => [`${t.name}\u0000${t.step ?? ""}`, { type: model.type, id: t.id }]));
  const ops: Array<WriteOp & { op: "create" }> = [];
  const byItem = new Map<number, { type: string; id: number } | { type: string; ref: string }>();
  const pending: Array<{ op: WriteOp & { op: "create" }; item: TemplateItem }> = [];
  for (const t of templates)
    for (const item of t.items) {
      const k = slot(item.name, item.step);
      const have = known.get(k);
      if (have) {
        byItem.set(item.id, have);
        continue;
      }
      const ref = `tpl:${record.key}:${item.id}`;
      const fields: Record<string, unknown> = { ...item.copy, [model.link]: record.link, [model.name]: item.name };
      if (model.step && item.step) fields[model.step] = item.step;
      if (record.project !== undefined && record.project !== null) fields.project = record.project;
      const op = { op: "create" as const, type: model.type, ref, fields };
      ops.push(op);
      pending.push({ op, item });
      known.set(k, { type: model.type, ref });
      byItem.set(item.id, { type: model.type, ref });
    }
  if (model.dependencies)
    for (const { op, item } of pending) {
      const up = item.upstream.map((id) => byItem.get(id)).filter((x): x is NonNullable<typeof x> => x !== undefined);
      if (up.length) op.fields[model.dependencies] = up;
    }
  return ops;
}

/** Each record's tasks now (name and step), read as configuration so a task the caller cannot see is not duplicated. */
async function existingTasks(db: pg.Pool, schema: LoadedSchema, model: Model, type: string, ids: number[]): Promise<Map<number, Array<{ id: number; name: string; step: number | null }>>> {
  const out = new Map<number, Array<{ id: number; name: string; step: number | null }>>(ids.map((id) => [id, []]));
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(db, schema, {
        type: model.type,
        filter: { field: model.link, op: "in", value: chunk.map((id) => ({ type, id })) },
        limit: 1000,
        cursor,
      });
      for (const t of page.records) {
        const link = t.fields[model.link];
        if (!isEntityRef(link)) continue;
        const step = model.step ? t.fields[model.step] : null;
        out.get(link.id)?.push({ id: t.id, name: String(t.fields[model.name] ?? ""), step: isEntityRef(step) ? step.id : null });
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  return out;
}

export interface ApplyResult {
  /** The transaction to undo; null when nothing was created. */
  tx: number | null;
  created: number;
  skipped: Array<{ id: number; reason: string }>;
}

/** Applies templates to existing records (ADR-0058): their own, or one chosen, as one batch with the caller's rights. */
export async function applyTemplates(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  input: { type: string; ids: number[]; template?: number },
): Promise<ApplyResult> {
  const model = await templateModel(pool, schema);
  if (!model) throw new QueryError("task templates are off: set tasks.model with link, name and templates (ADR-0058)");
  if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > MAX_APPLY_RECORDS) throw new QueryError(`expected 1 to ${MAX_APPLY_RECORDS} ids`);
  const ids = [...new Set(input.ids)];
  // The records must be visible to the caller; the rest are reported, not touched.
  const visible = await queryRecords(pool, schema, { type: input.type, filter: { field: "id", op: "in", value: ids }, limit: ids.length }, access);
  const records = new Map<number, StoredRecord>(visible.records.map((r) => [r.id, r]));
  const templates = await loadTemplates(pool, schema, model);
  let chosen: Template | null = null;
  if (input.template !== undefined) {
    chosen = templates.find((t) => t.id === input.template) ?? null;
    if (!chosen) throw new QueryError(`unknown template ${input.template}`);
    if (chosen.entityType !== input.type) throw new QueryError(`template ${input.template} applies to "${chosen.entityType}", not "${input.type}"`);
    if (chosen.problem) throw new QueryError(`template ${input.template}: ${chosen.problem}`);
  }
  const existing = await existingTasks(pool, schema, model, input.type, [...records.keys()]);
  const skipped: ApplyResult["skipped"] = [];
  const ops: WriteOp[] = [];
  for (const id of ids) {
    const r = records.get(id);
    if (!r) {
      skipped.push({ id, reason: "not found" });
      continue;
    }
    const list = chosen ? [chosen] : templatesFor(templates, input.type, r.fields, r.projectId);
    if (!list.length) {
      skipped.push({ id, reason: "no template applies" });
      continue;
    }
    const planned = planTasks(model, { link: { type: input.type, id }, project: r.projectId === null ? undefined : { type: "project", id: r.projectId }, key: String(id) }, list, existing.get(id) ?? []);
    if (!planned.length) skipped.push({ id, reason: "nothing missing" });
    ops.push(...planned);
  }
  if (ops.length > MAX_APPLY_TASKS) throw new QueryError(`this would create ${ops.length} tasks; at most ${MAX_APPLY_TASKS} at once`);
  if (!ops.length) return { tx: null, created: 0, skipped };
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_APPLY_TASKS });
  return { tx: res.seq?.first ?? null, created: ops.length, skipped };
}

/**
 * The `auto` templates of the records a batch creates (ADR-0058), as more operations in the same batch: the records and
 * their tasks commit, fail and undo together. A record whose tasks the caller may not create gets none, and says so.
 */
export async function withAutoTemplates(pool: pg.Pool, schema: LoadedSchema, access: Access, ops: readonly WriteOp[]): Promise<{ ops: WriteOp[]; created: number; skipped: Array<{ index: number; reason: string }> }> {
  const creates = ops.map((op, index) => ({ op, index })).filter((x): x is { op: WriteOp & { op: "create" }; index: number } => x.op.op === "create");
  if (!creates.length) return { ops: [...ops], created: 0, skipped: [] };
  const model = await templateModel(pool, schema);
  if (!model) return { ops: [...ops], created: 0, skipped: [] };
  const auto = (await loadTemplates(pool, schema, model)).filter((t) => t.auto && !t.problem);
  if (!auto.some((t) => creates.some((c) => c.op.type === t.entityType))) return { ops: [...ops], created: 0, skipped: [] };
  const out: WriteOp[] = [...ops];
  const extra: WriteOp[] = [];
  const skipped: Array<{ index: number; reason: string }> = [];
  const canCreate = access.rows(model.type, "create") !== "deny";
  for (const { op, index } of creates) {
    const project = op.fields.project;
    // A project created in the same batch has no id yet: only templates for every project apply.
    const projectId = isEntityRef(project) ? project.id : null;
    const list = templatesFor(auto, op.type, op.fields, projectId);
    if (!list.length) continue;
    if (!canCreate) {
      skipped.push({ index, reason: `you may not create ${model.type} records` });
      continue;
    }
    const ref = op.ref ?? `auto:${index}`;
    if (!op.ref) out[index] = { ...op, ref };
    const planned = planTasks(model, { link: { type: op.type, ref }, project, key: `n${index}` }, list, []);
    const denied = planned.flatMap((p) => Object.keys((p as { fields: Record<string, unknown> }).fields)).find((k) => k !== "project" && !access.canEditField(model.type, k));
    if (denied) {
      skipped.push({ index, reason: `field "${denied}" of ${model.type} is not editable for you` });
      continue;
    }
    extra.push(...planned);
  }
  return { ops: [...out, ...extra], created: extra.length, skipped };
}
