// Outgoing webhooks (ADR-0091): the definition an administrator saves and its validation against the schema as the
// hook's service user sees it. Hooks are data; nothing here names an entity type.

import { validateFilter, type FilterError } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { formulaTriggerRefusal } from "../automation/rules.ts";

export const HOOK_OPS = ["create", "update", "delete", "restore", "purge"] as const;
export type HookOp = (typeof HOOK_OPS)[number];

export const HOOK_LIMITS = { types: 50, fields: 100, projects: 1000 } as const;

export interface HookDefinition {
  /** Entity types the hook is about (stable keys). */
  types: string[];
  ops: HookOp[];
  /** An update counts only when one of these fields changed; null: any visible field. */
  fields: string[] | null;
  /** A filter per type in the filter language; a type without one matches every record the service user sees. */
  filter: Record<string, unknown> | null;
  /** Project ids; null: every project (studio-wide types always match). */
  projects: number[] | null;
  /** Whether the payload carries the record as the service user reads it at send time. */
  include_record: boolean;
}

/** A definition that does not fit the schema as the service user sees it; `errors` point into the definition. */
export class HookDefinitionError extends Error {
  readonly errors: FilterError[];
  constructor(errors: FilterError[]) {
    super(errors.map((e) => `${e.at || "/"}: ${e.message}`).join("; "));
    this.errors = errors;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const KNOWN = new Set(["types", "ops", "fields", "filter", "projects", "include_record"]);

/**
 * Checks a hook definition against the schema the service user sees (`access.schema`): types, fields and filters may
 * name only what that user may read, so a hook can never be told to watch a hidden field. Returns the definition in
 * its normal form (absent keys filled, in a fixed order) or throws HookDefinitionError listing every problem.
 */
export function checkDefinition(access: Access, raw: unknown): HookDefinition {
  const errors: FilterError[] = [];
  const fail = (at: string, message: string) => {
    errors.push({ at, message });
  };
  if (!isObject(raw)) throw new HookDefinitionError([{ at: "", message: "a webhook definition is an object" }]);
  for (const k of Object.keys(raw)) if (!KNOWN.has(k)) fail(`/${k}`, `unknown key "${k}"; known are ${[...KNOWN].join(", ")}`);
  const schema = access.schema;

  const types: string[] = [];
  if (!Array.isArray(raw.types) || raw.types.length === 0) fail("/types", "list at least one entity type");
  else if (raw.types.length > HOOK_LIMITS.types) fail("/types", `at most ${HOOK_LIMITS.types} types`);
  else
    raw.types.forEach((t, i) => {
      if (typeof t !== "string" || !schema.types.has(t)) fail(`/types/${i}`, `"${String(t)}" is not an entity type the service user may see`);
      else if (types.includes(t)) fail(`/types/${i}`, `"${t}" is listed twice`);
      else types.push(t);
    });

  const ops: HookOp[] = [];
  if (!Array.isArray(raw.ops) || raw.ops.length === 0) fail("/ops", `list at least one of ${HOOK_OPS.join(", ")}`);
  else
    raw.ops.forEach((o, i) => {
      if (!(HOOK_OPS as readonly unknown[]).includes(o)) fail(`/ops/${i}`, `"${String(o)}" is not one of ${HOOK_OPS.join(", ")}`);
      else if (ops.includes(o as HookOp)) fail(`/ops/${i}`, `"${String(o)}" is listed twice`);
      else ops.push(o as HookOp);
    });
  ops.sort((a, b) => HOOK_OPS.indexOf(a) - HOOK_OPS.indexOf(b));

  let fields: string[] | null = null;
  if (raw.fields !== undefined && raw.fields !== null) {
    if (!Array.isArray(raw.fields) || raw.fields.length === 0) fail("/fields", "a list of field keys, or null for any field");
    else if (raw.fields.length > HOOK_LIMITS.fields) fail("/fields", `at most ${HOOK_LIMITS.fields} fields`);
    else {
      if (ops.length && !ops.includes("update")) fail("/fields", 'fields only narrow "update"; add it to ops or leave fields out');
      fields = [];
      raw.fields.forEach((f, i) => {
        if (typeof f !== "string" || !types.some((t) => schema.types.get(t)!.fields.has(f))) fail(`/fields/${i}`, `"${String(f)}" is not a field of the listed types that the service user may see`);
        else if (types.some((t) => schema.types.get(t)!.fields.get(f)?.def.formula)) fail(`/fields/${i}`, formulaTriggerRefusal(schema, types.find((t) => schema.types.get(t)!.fields.get(f)?.def.formula)!, f));
        else if (fields!.includes(f)) fail(`/fields/${i}`, `"${f}" is listed twice`);
        else fields!.push(f);
      });
    }
  }

  let filter: Record<string, unknown> | null = null;
  if (raw.filter !== undefined && raw.filter !== null) {
    if (!isObject(raw.filter)) fail("/filter", "an object of filters by entity type, or null");
    else {
      filter = {};
      for (const [t, f] of Object.entries(raw.filter)) {
        if (!types.includes(t)) {
          fail(`/filter/${t}`, `"${t}" is not one of the hook's types`);
          continue;
        }
        if (f === null) continue;
        const v = validateFilter(f, schema.schema, t, { me: access.user.person, myProjects: access.myProjects });
        if (!v.ok) for (const e of v.errors) fail(`/filter/${t}${e.at}`, e.message);
        else filter[t] = f;
      }
      if (!Object.keys(filter).length) filter = null;
    }
  }

  let projects: number[] | null = null;
  if (raw.projects !== undefined && raw.projects !== null) {
    if (!Array.isArray(raw.projects) || raw.projects.length === 0) fail("/projects", "a list of project ids, or null for every project");
    else if (raw.projects.length > HOOK_LIMITS.projects) fail("/projects", `at most ${HOOK_LIMITS.projects} projects`);
    else {
      projects = [];
      raw.projects.forEach((p, i) => {
        if (!Number.isSafeInteger(p) || (p as number) < 1) fail(`/projects/${i}`, "a project id is a positive integer");
        else if (!projects!.includes(p as number)) projects!.push(p as number);
      });
      projects.sort((a, b) => a - b);
    }
  }

  if (raw.include_record !== undefined && typeof raw.include_record !== "boolean") fail("/include_record", "true or false");
  if (errors.length) throw new HookDefinitionError(errors);
  return { types, ops, fields, filter, projects, include_record: raw.include_record !== false };
}
