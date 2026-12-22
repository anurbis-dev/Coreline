// The task model (ADR-0058): which entity types and fields mean "task", "step", "dependencies", "template". A setting,
// so step columns, rollups, templates and the Gantt work on any schema; no code names the starter schema's keys.

import { TEXT_TYPES, type FieldType } from "@coreline/shared";
import type { LoadedSchema } from "../meta/meta.ts";
import type { Access } from "../auth/permissions.ts";

export interface TasksModel {
  /** The task type. */
  type: string;
  /** Link from a task to the record it belongs to (a shot, an asset). */
  link: string | null;
  /** Link from a task to its pipeline step. */
  step: string | null;
  name: string | null;
  status: string | null;
  /** Date or date-time fields of the schedule. */
  start: string | null;
  end: string | null;
  /** Multi link from a task to the tasks it waits for. */
  dependencies: string | null;
  /** Day ranges with no work inside a split task (ADR-0071); needs date start and end fields. */
  pauses?: string | null;
  /** Per-link kind and lag of the dependencies (ADR-0075), a `link_terms` field; needs `dependencies`. */
  dependencyTerms?: string | null;
  /** A checkbox field: a checked task is a milestone, one date drawn as a diamond (ADR-0075). */
  milestone?: string | null;
  /** The template types (fields fixed by ADR-0058), or null without templates. */
  templates: { type: string; itemType: string } | null;
  /** Time logs (ADR-0059): their type and fields, and the task statuses that ask for the time spent. */
  timeLogs?: TimeLogsModel | null;
}

export interface TimeLogsModel {
  type: string;
  /** Link from a time log to its task. */
  task: string;
  person: string;
  date: string;
  /** Seconds (a duration field) or a plain number. */
  duration: string;
  /** Optional text field for a note. */
  description?: string | null;
  /** Values of `status`: setting a task to one of them asks for the time spent. */
  askOn: string[];
}

const TIME_LOG_KEYS = ["task", "person", "date", "duration"] as const;

function isTimeLogs(v: unknown): v is TimeLogsModel {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "type" && k !== "askOn" && k !== "description" && !(TIME_LOG_KEYS as readonly string[]).includes(k))) return false;
  if (o.description !== undefined && o.description !== null && (typeof o.description !== "string" || !KEY.test(o.description))) return false;
  if (![o.type, ...TIME_LOG_KEYS.map((k) => o[k])].every((x) => typeof x === "string" && KEY.test(x))) return false;
  return Array.isArray(o.askOn) && o.askOn.length <= 20 && o.askOn.every((x) => typeof x === "string" && x.length > 0 && x.length <= 40);
}

const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const FIELD_KEYS = ["link", "step", "name", "status", "start", "end", "dependencies", "pauses", "dependencyTerms", "milestone"] as const;

/**
 * The fields every template and item type must carry, with the field types allowed for each: a fixed contract of the
 * template types (ADR-0058), as publish records have one (ADR-0016). The types are named by the setting; their fields
 * are not, so a studio's template types are made from the starter's or follow this list.
 */
export const TEMPLATE_FIELDS: Readonly<Record<string, readonly FieldType[]>> = {
  name: ["text"],
  entity_type: ["text"],
  condition: ["longtext", "text"],
  auto: ["checkbox"],
  projects: ["multi_entity"],
};
export const TEMPLATE_ITEM_FIELDS: Readonly<Record<string, readonly FieldType[]>> = {
  template: ["entity"],
  name: ["text"],
  step: ["entity"],
  upstream: ["multi_entity"],
  order: ["number"],
};

/** Shape only (setting check, ADR-0015); `checkTasksModel` checks it against a schema. */
export function isTasksModel(v: unknown): v is TasksModel {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const allowed = new Set(["type", ...FIELD_KEYS, "templates", "timeLogs"]);
  if (Object.keys(o).some((k) => !allowed.has(k))) return false;
  if (typeof o.type !== "string" || !KEY.test(o.type)) return false;
  for (const k of FIELD_KEYS) if (o[k] !== undefined && o[k] !== null && (typeof o[k] !== "string" || !KEY.test(o[k] as string))) return false;
  if (o.timeLogs !== undefined && o.timeLogs !== null && !isTimeLogs(o.timeLogs)) return false;
  const t = o.templates;
  if (t === undefined || t === null) return true;
  if (typeof t !== "object" || Array.isArray(t)) return false;
  const tt = t as Record<string, unknown>;
  return Object.keys(tt).every((k) => k === "type" || k === "itemType") && typeof tt.type === "string" && KEY.test(tt.type) && typeof tt.itemType === "string" && KEY.test(tt.itemType);
}

/** A model with every key present (missing ones null). */
export function normalizeModel(m: TasksModel): TasksModel {
  return {
    type: m.type,
    link: m.link ?? null,
    step: m.step ?? null,
    name: m.name ?? null,
    status: m.status ?? null,
    start: m.start ?? null,
    end: m.end ?? null,
    dependencies: m.dependencies ?? null,
    pauses: m.pauses ?? null,
    dependencyTerms: m.dependencyTerms ?? null,
    milestone: m.milestone ?? null,
    templates: m.templates ?? null,
    timeLogs: m.timeLogs ?? null,
  };
}

/**
 * The model as a reader sees it: null when the task type is hidden; a key whose field the reader may not see, or which
 * no longer fits the schema (a field retyped since the model was saved), reads as null, as do hidden template types.
 */
export function modelFor(model: TasksModel | null, access: Access): TasksModel | null {
  if (!model) return null;
  const m = normalizeModel(model);
  if (!access.schema.types.has(m.type)) return null;
  const out = { ...m };
  for (const k of FIELD_KEYS) if (out[k] !== null && keyProblem(access.schema, m, k) !== null) out[k] = null;
  if (!out.dependencies) out.dependencyTerms = null;
  if (out.templates && templateProblem(access.schema, out) !== null) out.templates = null;
  // A hidden note field reads as no note; a hidden time log type or field, or a hidden status to ask on, as no time logs.
  if (out.timeLogs?.description && !access.schema.types.get(out.timeLogs.type)?.fields.has(out.timeLogs.description)) out.timeLogs = { ...out.timeLogs, description: null };
  if (out.timeLogs && ((out.status === null && out.timeLogs.askOn.length > 0) || timeLogProblem(access.schema, out) !== null)) out.timeLogs = null;
  return out;
}

/** What is wrong with one field key of a model on this schema, or null. */
function keyProblem(schema: LoadedSchema, m: TasksModel, k: (typeof FIELD_KEYS)[number]): string | null {
  const key = m[k];
  if (key === null || key === undefined) return null;
  const task = schema.types.get(m.type);
  if (!task) return `unknown entity type "${m.type}"`;
  const f = task.fields.get(key);
  if (!f) return `${k}: "${m.type}" has no field "${key}"`;
  const types: readonly FieldType[] =
    k === "link" || k === "step" ? ["entity"] : k === "name" ? ([...TEXT_TYPES].filter((t) => t !== "longtext") as FieldType[]) : k === "status" ? ["status", "enum"] : k === "start" || k === "end" ? ["date", "datetime"] : k === "pauses" ? ["date_ranges"] : k === "dependencyTerms" ? ["link_terms"] : k === "milestone" ? ["checkbox"] : ["multi_entity"];
  if (!types.includes(f.def.type)) return `${k}: "${m.type}.${key}" is a ${f.def.type} field, expected ${types.join(" or ")}`;
  const targets = f.def.targets ?? [];
  if (k === "step" && targets.length !== 1) return `step: "${m.type}.${key}" must link to one type`;
  if (k === "dependencies" && !(targets.length === 1 && targets[0] === m.type)) return `dependencies: "${m.type}.${key}" must link to "${m.type}" only`;
  if (k === "dependencyTerms" && !m.dependencies) return "dependencyTerms: needs tasks.model.dependencies";
  // A split is in whole days (ADR-0071).
  if (k === "pauses" && !(m.start && m.end && task.fields.get(m.start)?.def.type === "date" && task.fields.get(m.end)?.def.type === "date")) return "pauses: needs start and end to be date fields";
  return null;
}

/** What is wrong with a model on this schema, or null. */
export function checkTasksModel(schema: LoadedSchema, model: TasksModel, parts: { timeLogs?: boolean } = {}): string | null {
  const m = normalizeModel(model);
  if (!schema.types.has(m.type)) return `unknown entity type "${m.type}"`;
  for (const k of FIELD_KEYS) {
    const problem = keyProblem(schema, m, k);
    if (problem) return problem;
  }
  // Features that do not use time logs pass `timeLogs: false`, so a time log key gone stale switches off only time logs.
  return templateProblem(schema, m) ?? (parts.timeLogs === false ? null : timeLogProblem(schema, m));
}

function timeLogProblem(schema: LoadedSchema, m: TasksModel): string | null {
  const tl = m.timeLogs;
  if (!tl) return null;
  const t = schema.types.get(tl.type);
  if (!t) return `timeLogs: unknown entity type "${tl.type}"`;
  const expect: Record<(typeof TIME_LOG_KEYS)[number], readonly FieldType[]> = { task: ["entity"], person: ["entity"], date: ["date"], duration: ["duration", "number"] };
  for (const k of TIME_LOG_KEYS) {
    const f = t.fields.get(tl[k]);
    if (!f) return `timeLogs.${k}: "${tl.type}" has no field "${tl[k]}"`;
    if (!expect[k].includes(f.def.type)) return `timeLogs.${k}: "${tl.type}.${tl[k]}" is a ${f.def.type} field, expected ${expect[k].join(" or ")}`;
  }
  if (tl.description) {
    const f = t.fields.get(tl.description);
    if (!f) return `timeLogs.description: "${tl.type}" has no field "${tl.description}"`;
    if (!TEXT_TYPES.has(f.def.type)) return `timeLogs.description: "${tl.type}.${tl.description}" is a ${f.def.type} field, expected a text field`;
  }
  if (t.projectScoped !== schema.types.get(m.type)!.projectScoped) return `timeLogs: "${tl.type}" and "${m.type}" must both be project-scoped or both not`;
  if (!t.fields.get(tl.task)!.def.targets?.includes(m.type)) return `timeLogs.task: "${tl.type}.${tl.task}" must link to "${m.type}"`;
  if (tl.askOn.length) {
    const status = m.status ? schema.types.get(m.type)?.fields.get(m.status)?.def : undefined;
    if (!status) return "timeLogs.askOn needs tasks.model.status";
    for (const v of tl.askOn) if (!status.values?.includes(v)) return `timeLogs.askOn: "${v}" is not a value of "${m.type}.${m.status}"`;
  }
  return null;
}

function templateProblem(schema: LoadedSchema, m: TasksModel): string | null {
  if (!m.templates) return null;
  const check = (typeKey: string, fields: Readonly<Record<string, readonly FieldType[]>>, what: string): string | null => {
    const t = schema.types.get(typeKey);
    if (!t) return `${what}: unknown entity type "${typeKey}"`;
    for (const [key, types] of Object.entries(fields)) {
      const f = t.fields.get(key);
      if (!f) return `${what}: "${typeKey}" has no field "${key}"`;
      if (!types.includes(f.def.type)) return `${what}: "${typeKey}.${key}" is a ${f.def.type} field, expected ${types.join(" or ")}`;
    }
    return null;
  };
  const problem = check(m.templates.type, TEMPLATE_FIELDS, "templates.type") ?? check(m.templates.itemType, TEMPLATE_ITEM_FIELDS, "templates.itemType");
  if (problem) return problem;
  const item = schema.types.get(m.templates.itemType)!;
  if (!item.fields.get("template")!.def.targets?.includes(m.templates.type)) return `templates: "${m.templates.itemType}.template" must link to "${m.templates.type}"`;
  if (!item.fields.get("upstream")!.def.targets?.includes(m.templates.itemType)) return `templates: "${m.templates.itemType}.upstream" must link to "${m.templates.itemType}"`;
  if (m.step) {
    const taskStep = schema.types.get(m.type)!.fields.get(m.step)!.def.targets ?? [];
    const itemStep = item.fields.get("step")!.def.targets ?? [];
    if (!itemStep.every((t) => taskStep.includes(t))) return `templates: "${m.templates.itemType}.step" must link to what "${m.type}.${m.step}" links to`;
  }
  return null;
}
