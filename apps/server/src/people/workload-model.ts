// The workload model (ADR-0064): which type is a person, which task fields assign and bid, and which type and fields
// are bookings. A setting, so the workload works on any schema; no code names the starter schema's keys (rule 1). The
// task type and its dates come from the task model (ADR-0058).

import type { FieldType } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import type { TasksModel } from "../tasks/model.ts";

export interface BookingsModel {
  type: string;
  /** Link to the person booked. */
  person: string;
  /** Link to the project booked; empty on leave. */
  project: string | null;
  /** A choice saying what a booking is, and its values that are leave; without it, no project means leave. */
  kind: string | null;
  leave: string[];
  /** Dates, both included. */
  from: string;
  to: string;
  /** The share of each working day, 0 to 100; without it, the whole day. */
  percent: string | null;
}

export interface WorkloadModel {
  /** The type whose records are the rows. */
  person: string;
  /** An optional link on it to group and filter by (a department). */
  group: string | null;
  tasks: {
    /** Link or multi link from the task to the person type. */
    assignees: string;
    /** Days (a number field) or seconds (a duration field). */
    bid: string;
    /** Values of tasks.model.status whose tasks no longer count (done, omitted). */
    closed: string[];
  };
  bookings: BookingsModel | null;
  /** Hours in a working day, for duration bids. */
  hoursPerDay: number;
}

const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const CHOICE = /^[a-z0-9][a-z0-9_]{0,39}$/i;
const isKey = (v: unknown): v is string => typeof v === "string" && KEY.test(v);
const keyOrNull = (v: unknown) => v === undefined || v === null || isKey(v);

/** Shape only; `checkWorkloadModel` checks it against a schema. */
export function isWorkloadModel(v: unknown): v is WorkloadModel {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => !["person", "group", "tasks", "bookings", "hoursPerDay"].includes(k))) return false;
  if (!isKey(o.person) || !keyOrNull(o.group)) return false;
  if (o.hoursPerDay !== undefined && !(typeof o.hoursPerDay === "number" && o.hoursPerDay > 0 && o.hoursPerDay <= 24)) return false;
  const t = o.tasks as Record<string, unknown> | null;
  if (!t || typeof t !== "object" || Array.isArray(t) || Object.keys(t).some((k) => k !== "assignees" && k !== "bid" && k !== "closed") || !isKey(t.assignees) || !isKey(t.bid)) return false;
  if (t.closed !== undefined && !(Array.isArray(t.closed) && t.closed.length <= 20 && t.closed.every((x) => typeof x === "string" && CHOICE.test(x)))) return false;
  const b = o.bookings as Record<string, unknown> | null | undefined;
  if (b === undefined || b === null) return true;
  if (typeof b !== "object" || Array.isArray(b)) return false;
  if (Object.keys(b).some((k) => !["type", "person", "project", "kind", "leave", "from", "to", "percent"].includes(k))) return false;
  if (![b.type, b.person, b.from, b.to].every(isKey) || ![b.project, b.kind, b.percent].every(keyOrNull)) return false;
  return b.leave === undefined || (Array.isArray(b.leave) && b.leave.length <= 20 && b.leave.every((x) => typeof x === "string" && CHOICE.test(x)));
}

/** A model with every key present. */
export function normalizeWorkload(m: WorkloadModel): WorkloadModel {
  const b = m.bookings;
  return {
    person: m.person,
    group: m.group ?? null,
    tasks: { assignees: m.tasks.assignees, bid: m.tasks.bid, closed: m.tasks.closed ?? [] },
    bookings: b ? { type: b.type, person: b.person, project: b.project ?? null, kind: b.kind ?? null, leave: b.leave ?? [], from: b.from, to: b.to, percent: b.percent ?? null } : null,
    hoursPerDay: m.hoursPerDay ?? 8,
  };
}

type Types = LoadedSchema["types"];

/** A field of a type with one of the expected field types, or what is wrong. */
function fieldOf(types: Types, type: string, key: string, expect: readonly FieldType[], what: string) {
  const t = types.get(type);
  if (!t) return { problem: `${what}: unknown entity type "${type}"` };
  const f = t.fields.get(key);
  if (!f) return { problem: `${what}: "${type}" has no field "${key}"` };
  if (!expect.includes(f.def.type)) return { problem: `${what}: "${type}.${key}" is a ${f.def.type} field, expected ${expect.join(" or ")}` };
  return { def: f.def };
}

/** What is wrong with the model's people and task parts on this schema, or null. */
function coreProblem(types: Types, m: WorkloadModel, tasks: TasksModel | null): string | null {
  if (!types.get(m.person)) return `unknown entity type "${m.person}"`;
  if (!tasks || !types.get(tasks.type)) return "the workload needs tasks.model";
  if (!tasks.start || !tasks.end) return "the workload needs tasks.model.start and tasks.model.end";
  if (m.tasks.closed.length) {
    const status = tasks.status ? types.get(tasks.type)?.fields.get(tasks.status)?.def : undefined;
    if (!status) return "tasks.closed needs tasks.model.status";
    for (const v of m.tasks.closed) if (!status.values?.includes(v)) return `tasks.closed: "${v}" is not a value of "${tasks.type}.${tasks.status}"`;
  }
  if (m.group) {
    const g = fieldOf(types, m.person, m.group, ["entity"], "group");
    if ("problem" in g) return g.problem;
  }
  const a = fieldOf(types, tasks.type, m.tasks.assignees, ["entity", "multi_entity"], "tasks.assignees");
  if ("problem" in a) return a.problem;
  if (!a.def.targets?.includes(m.person)) return `tasks.assignees: "${tasks.type}.${m.tasks.assignees}" must link to "${m.person}"`;
  const bid = fieldOf(types, tasks.type, m.tasks.bid, ["number", "duration"], "tasks.bid");
  return "problem" in bid ? bid.problem : null;
}

/** What is wrong with the bookings part on this schema, or null. */
function bookingsProblem(types: Types, m: WorkloadModel): string | null {
  const b = m.bookings;
  if (!b) return null;
  const person = fieldOf(types, b.type, b.person, ["entity"], "bookings.person");
  if ("problem" in person) return person.problem;
  if (!person.def.targets?.includes(m.person)) return `bookings.person: "${b.type}.${b.person}" must link to "${m.person}"`;
  for (const k of ["from", "to"] as const) {
    const f = fieldOf(types, b.type, b[k], ["date"], `bookings.${k}`);
    if ("problem" in f) return f.problem;
  }
  if (b.project) {
    const f = fieldOf(types, b.type, b.project, ["entity"], "bookings.project");
    if ("problem" in f) return f.problem;
  }
  if (b.percent) {
    const f = fieldOf(types, b.type, b.percent, ["number", "percent"], "bookings.percent");
    if ("problem" in f) return f.problem;
  }
  if (b.kind) {
    const f = fieldOf(types, b.type, b.kind, ["enum", "status"], "bookings.kind");
    if ("problem" in f) return f.problem;
    for (const v of b.leave) if (!f.def.values?.includes(v)) return `bookings.leave: "${v}" is not a value of "${b.type}.${b.kind}"`;
  } else if (b.leave.length) return "bookings.leave needs bookings.kind";
  return null;
}

/** What is wrong with a model on this schema, or null. */
export function checkWorkloadModel(schema: LoadedSchema, model: WorkloadModel, tasks: TasksModel | null): string | null {
  const m = normalizeWorkload(model);
  return coreProblem(schema.types, m, tasks) ?? bookingsProblem(schema.types, m);
}

/**
 * The model as a reader sees it: null when they may not see the person or task type or a field the grid needs; the
 * group as null when its field is hidden; bookings as null when the booking type or one of its fields is hidden.
 */
export function workloadFor(model: WorkloadModel | null, tasks: TasksModel | null, access: Access): WorkloadModel | null {
  if (!model) return null;
  const m = normalizeWorkload(model);
  const types = access.schema.types;
  if (!tasks?.start || !tasks.end || coreProblem(types, { ...m, group: null }, tasks) !== null) return null;
  if (!types.get(tasks.type)?.fields.has(tasks.start) || !types.get(tasks.type)?.fields.has(tasks.end)) return null;
  const out = { ...m };
  if (out.group && !types.get(m.person)?.fields.has(out.group)) out.group = null;
  if (out.bookings && bookingsProblem(types, out) !== null) out.bookings = null;
  return out;
}
