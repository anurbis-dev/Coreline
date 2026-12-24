// Automation rules (ADR-0087): the definition an administrator saves, its validation against the schema, and the
// compiled form the write path runs. Rules are data; nothing here names an entity type.

import {
  FILE_TYPES,
  LIST_TYPES,
  NUMBER_TYPES,
  checkFieldDefault,
  dynamicDefault,
  findField,
  validateFilter,
  type Checked,
  type CheckedFormula,
  type FieldDef,
  type FieldType,
  type FilterError,
  type FormulaError,
  type FormulaErrorCode,
  formulaError,
  type PathStep,
  type ResolvedCondition,
  type ResultType,
  type Schema,
} from "@coreline/shared";
import type { LoadedSchema } from "../meta/meta.ts";
import { checkFormulaDefinition } from "../meta/formulas.ts";
import { isFinanceField, readsFinance, usesFinance } from "../auth/permissions.ts";
import type { FieldChange } from "../data/write.ts";

export const RULE_LIMITS = { triggers: 10, actions: 10, setFields: 30, linkHops: 3, targetsPerAction: 5_000, rounds: 8, opsPerTransaction: 20_000 } as const;

export type TriggerDef = { on: "create" } | { on: "update"; fields?: string[] } | { on: "related"; via: string; fields?: string[] };

export type TargetDef = "self" | { link: string } | { related: string; where?: unknown };

export interface ActionDef {
  target: TargetDef;
  /**
   * Field values: a literal, a dynamic value ({ today } / { now } / { me }), a copy from the subject, a formula on the
   * subject ({ formula: "cut_out - cut_in + 1" }, ADR-0093), or null.
   */
  set?: Record<string, unknown>;
  compute?: Record<string, FieldChange>;
}

export interface RuleDefinition {
  /** Project ids the rule runs in; null: every project. */
  projects: number[] | null;
  triggers: TriggerDef[];
  /** A filter on the subject type; null: every subject that triggered. */
  condition: unknown;
  actions: ActionDef[];
}

/** A rule as stored and listed. */
export interface RuleRecord {
  id: number;
  key: string;
  name: string;
  description: string;
  type: string;
  enabled: boolean;
  position: number;
  version: number;
  definition: RuleDefinition;
  createdAt: string;
  updatedAt: string;
  /** Why the rule cannot run under the current schema; null when it can. */
  broken: string | null;
}

/** A value an action writes, resolved per subject at run time. */
export type ValueSpec =
  | { kind: "literal"; value: unknown }
  | { kind: "dynamic"; value: unknown }
  | { kind: "copy"; steps: readonly PathStep[]; field: FieldDef; add: number | null }
  /** A formula evaluated on the subject in SQL, inside the write transaction (ADR-0093, step 5). */
  | { kind: "formula"; source: string; formula: CheckedFormula };

/**
 * Field types a formula's result can be written into (ADR-0093, step 5): the formula field table, plus text into the
 * other text types and into choice fields (the key is checked by the write path, or on save when it is a literal).
 */
export const TARGET_TYPES_FOR_RESULT: Readonly<Record<ResultType, ReadonlySet<FieldType>>> = {
  number: NUMBER_TYPES as ReadonlySet<FieldType>,
  text: new Set<FieldType>(["text", "longtext", "url", "email", "enum", "status"]),
  boolean: new Set<FieldType>(["checkbox"]),
  date: new Set<FieldType>(["date"]),
  datetime: new Set<FieldType>(["datetime"]),
};

/** A problem in a rule definition; a formula error also carries its place in the formula's source. */
export interface RuleProblem extends FilterError {
  formula?: Pick<FormulaError, "at" | "length" | "code" | "params">;
}

export type CompiledTarget =
  | { kind: "self"; type: string }
  | { kind: "link"; steps: readonly PathStep[]; type: string }
  | { kind: "related"; type: string; via: FieldDef; where: unknown };

export interface CompiledAction {
  target: CompiledTarget;
  set: ReadonlyMap<string, { def: FieldDef; value: ValueSpec }>;
  compute: Readonly<Record<string, FieldChange>>;
}

export type CompiledTrigger =
  | { on: "create" }
  | { on: "update"; fields: ReadonlySet<string> | null }
  | { on: "related"; type: string; via: FieldDef; fields: ReadonlySet<string> | null };

export interface CompiledRule {
  id: number;
  key: string;
  name: string;
  type: string;
  position: number;
  projects: ReadonlySet<number> | null;
  triggers: readonly CompiledTrigger[];
  /** The condition as saved; validated again per run (relative dates and "me" depend on the run). */
  condition: unknown;
  actions: readonly CompiledAction[];
}

/** The enabled, working rules of a schema version, indexed for the write path (ADR-0087). */
export interface AutomationIndex {
  /** Rules in run order. */
  rules: readonly CompiledRule[];
  /** Types whose changes some rule watches: its subject type, or the type of a `related` trigger. */
  watched: ReadonlySet<string>;
  /** Every rule row's problem under this schema (broken rules), by rule id. */
  broken: ReadonlyMap<number, string>;
}

export const EMPTY_AUTOMATION: AutomationIndex = { rules: [], watched: new Set(), broken: new Map() };

/** Fields an action may not write: built in, the project (rules never move records), computed, files. */
const UNWRITABLE = new Set(["id", "created_at", "updated_at", "project"]);

/** A rule definition that does not fit the schema; `errors` point into the definition. */
export class RuleError extends Error {
  readonly errors: RuleProblem[];
  constructor(errors: RuleProblem[]) {
    super(errors.map((e) => `${e.at || "/"}: ${e.message}`).join("; "));
    this.errors = errors;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Checks a rule definition against the schema; returns the compiled rule (with `id`, `key`, `name`, `position` given)
 * or throws RuleError listing every problem.
 */
export function compileRule(schema: LoadedSchema, meta: { id: number; key: string; name: string; type: string; position: number }, raw: unknown): CompiledRule {
  const errors: RuleProblem[] = [];
  /** Where the rule reads a finance field to pick its records (ADR-0088): its condition, a target's filter or path. */
  const financeReads: string[] = [];
  const fail = (at: string, message: string): undefined => {
    errors.push({ at, message });
    return undefined;
  };
  const s: Schema = schema.schema;
  const subject = schema.types.get(meta.type);
  if (!subject) throw new RuleError([{ at: "/type", message: `unknown entity type "${meta.type}"` }]);
  if (!isObject(raw)) throw new RuleError([{ at: "", message: "expected an object" }]);
  const extra = Object.keys(raw).filter((k) => !["projects", "triggers", "condition", "actions"].includes(k));
  if (extra.length) fail("", `unknown keys: ${extra.join(", ")}`);

  let projects: Set<number> | null = null;
  if (raw.projects !== undefined && raw.projects !== null) {
    if (!Array.isArray(raw.projects) || raw.projects.length === 0 || raw.projects.length > 500 || raw.projects.some((p) => !Number.isSafeInteger(p) || (p as number) < 1)) fail("/projects", "expected null or a list of project ids");
    else if (!subject.projectScoped) fail("/projects", `"${meta.type}" records are not in projects`);
    else projects = new Set(raw.projects as number[]);
  }

  /** A `<type>.<link>` path from records of `type` back to records of `parent`. */
  const relatedLink = (path: unknown, parent: string, at: string): { type: string; via: FieldDef } | undefined => {
    if (typeof path !== "string" || !/^[^.]+\.[^.]+$/.test(path)) return fail(at, 'expected "<type>.<link field>"');
    const [type = "", key = ""] = path.split(".");
    if (!s[type]) return fail(at, `unknown entity type "${type}"`);
    const via = findField(s, type, key);
    if (!via) return fail(at, `unknown field "${key}" on "${type}"`);
    if ((via.type !== "entity" && via.type !== "multi_entity") || !via.targets?.includes(parent)) return fail(at, `"${path}" is not a link that can point at "${parent}"`);
    // A computed link (a query field's latest record, ADR-0097) has no stored value to look records up by.
    if (via.computed) return fail(at, `"${path}" is a computed link`);
    return { type, via };
  };
  /** A list of field keys of `type`, each existing. */
  const fieldList = (v: unknown, type: string, at: string): Set<string> | null | undefined => {
    if (v === undefined) return null;
    if (!Array.isArray(v) || v.length === 0 || v.length > 50 || v.some((k) => typeof k !== "string")) return fail(at, "expected a list of field keys");
    for (const [i, k] of (v as string[]).entries()) {
      const def = findField(s, type, k);
      if (!def) return fail(`${at}/${i}`, `unknown field "${k}" on "${type}"`);
      // A formula's value writes no event (ADR-0093): a trigger on it would never fire.
      if (def.formula) return fail(`${at}/${i}`, formulaTriggerRefusal(schema, type, k));
    }
    return new Set(v as string[]);
  };
  /** A path of single links and a final field on `type`, resolved by the filter validator. */
  const path = (p: unknown, type: string, at: string): { steps: readonly PathStep[]; field: FieldDef; owner: string } | undefined => {
    if (typeof p !== "string" || !p) return fail(at, "expected a field path");
    const v = validateFilter({ field: p, op: "is_null" }, s, type);
    if (!v.ok) return fail(at, v.errors[0]!.message);
    const c = v.filter as ResolvedCondition;
    return { steps: c.steps, field: c.field, owner: c.owner };
  };

  const triggers: CompiledTrigger[] = [];
  if (!Array.isArray(raw.triggers) || raw.triggers.length === 0 || raw.triggers.length > RULE_LIMITS.triggers) fail("/triggers", `expected 1 to ${RULE_LIMITS.triggers} triggers`);
  else
    for (const [i, t] of raw.triggers.entries()) {
      const at = `/triggers/${i}`;
      if (!isObject(t)) {
        fail(at, "expected an object");
        continue;
      }
      const keys = Object.keys(t);
      if (t.on === "create") {
        if (keys.length !== 1) fail(at, '"create" takes no other keys');
        else triggers.push({ on: "create" });
      } else if (t.on === "update") {
        if (keys.some((k) => k !== "on" && k !== "fields")) fail(at, '"update" takes only "fields"');
        const fields = fieldList(t.fields, meta.type, `${at}/fields`);
        if (fields !== undefined) triggers.push({ on: "update", fields });
      } else if (t.on === "related") {
        if (keys.some((k) => k !== "on" && k !== "via" && k !== "fields")) fail(at, '"related" takes only "via" and "fields"');
        const link = relatedLink(t.via, meta.type, `${at}/via`);
        const fields = link && fieldList(t.fields, link.type, `${at}/fields`);
        if (link && fields !== undefined) triggers.push({ on: "related", type: link.type, via: link.via, fields });
      } else fail(`${at}/on`, 'expected "create", "update" or "related"');
    }

  let condition: unknown = null;
  if (raw.condition !== undefined && raw.condition !== null) {
    const v = validateFilter(raw.condition, s, meta.type, { related: true });
    if (!v.ok) for (const e of v.errors) fail(`/condition${e.at}`, e.message);
    else {
      condition = raw.condition;
      if (usesFinance(schema, v.filter)) financeReads.push("/condition");
    }
  }

  const actions: CompiledAction[] = [];
  if (!Array.isArray(raw.actions) || raw.actions.length === 0 || raw.actions.length > RULE_LIMITS.actions) fail("/actions", `expected 1 to ${RULE_LIMITS.actions} actions`);
  else
    for (const [i, a] of raw.actions.entries()) {
      const at = `/actions/${i}`;
      if (!isObject(a)) {
        fail(at, "expected an object");
        continue;
      }
      const bad = Object.keys(a).filter((k) => k !== "target" && k !== "set" && k !== "compute");
      if (bad.length) fail(at, `unknown keys: ${bad.join(", ")}`);
      const target = compileTarget(a.target, `${at}/target`);
      if (!target) continue;
      const set = new Map<string, { def: FieldDef; value: ValueSpec }>();
      const compute: Record<string, FieldChange> = {};
      if (a.set !== undefined && !isObject(a.set)) fail(`${at}/set`, "expected an object of field values");
      if (a.compute !== undefined && !isObject(a.compute)) fail(`${at}/compute`, "expected an object of computed changes");
      const setEntries = Object.entries(isObject(a.set) ? a.set : {});
      const computeEntries = Object.entries(isObject(a.compute) ? a.compute : {});
      if (setEntries.length + computeEntries.length === 0) fail(at, 'give "set" or "compute"');
      if (setEntries.length + computeEntries.length > RULE_LIMITS.setFields) fail(at, `at most ${RULE_LIMITS.setFields} fields`);
      const writable = (key: string, where: string): FieldDef | undefined => {
        const meta2 = schema.types.get(target.type)?.fields.get(key);
        if (!meta2) return fail(where, `unknown field "${key}" on "${target.type}"`);
        if (UNWRITABLE.has(key) || meta2.builtin) return fail(where, `"${key}" cannot be set by a rule`);
        if (meta2.def.computed) return fail(where, `"${key}" is a query field: it cannot be set`);
        // A read-only field is written by the server's own follower (a time log's cost, ADR-0088), which would undo a
        // rule's value; rules run as the system, which the read-only check does not stop.
        if (meta2.settings.readOnly === true) return fail(where, `"${key}" is read-only: the server sets it`);
        if (FILE_TYPES.has(meta2.def.type)) return fail(where, `${meta2.def.type} fields cannot be set by a rule`);
        return meta2.def;
      };
      for (const [key, value] of setEntries) {
        const where = `${at}/set/${key}`;
        const def = writable(key, where);
        if (!def) continue;
        const spec = valueSpec(def, value, where, target.type);
        if (spec) set.set(key, { def, value: spec });
      }
      for (const [key, change] of computeEntries) {
        const where = `${at}/compute/${key}`;
        const def = writable(key, where);
        if (!def) continue;
        if (set.has(key)) {
          fail(where, `"${key}" is both set and computed`);
          continue;
        }
        if (!isObject(change) || Object.keys(change).length !== 1) {
          fail(where, 'expected { "add": n }, { "append": [...] } or { "remove": [...] }');
          continue;
        }
        if ("add" in change) {
          if (!(NUMBER_TYPES.has(def.type) || def.type === "date") || typeof change.add !== "number" || !Number.isFinite(change.add)) fail(where, '"add" takes a number, on number and date fields');
          else compute[key] = { add: change.add };
        } else if ("append" in change || "remove" in change) {
          const list = (change.append ?? change.remove) as unknown;
          if (!LIST_TYPES.has(def.type) || !Array.isArray(list) || list.length === 0 || list.length > 100) fail(where, '"append" and "remove" take a list, on list fields');
          else compute[key] = ("append" in change ? { append: list } : { remove: list }) as FieldChange;
        } else fail(where, 'expected { "add": n }, { "append": [...] } or { "remove": [...] }');
      }
      actions.push({ target, set, compute });
    }

  // Which records a rule changes says what its condition read: a rule that reads a finance value (ADR-0088) may write
  // only finance fields, or a plain field set on "cost over 100k" would tell everyone which records cost that much.
  if (financeReads.length)
    for (const [i, a] of actions.entries()) {
      const fields = schema.types.get(a.target.type)?.fields;
      const plain = [...a.set.keys(), ...Object.keys(a.compute)].find((k) => {
        const m = fields?.get(k);
        return !m || !isFinanceField(m);
      });
      if (plain) fail(financeReads[0]!, `reads a finance field, so the rule may write only finance fields; "${plain}" (action ${i + 1}) is not one`);
    }
  if (errors.length) throw new RuleError(errors);
  return { id: meta.id, key: meta.key, name: meta.name, type: meta.type, position: meta.position, projects, triggers, condition, actions };

  function compileTarget(t: unknown, at: string): CompiledTarget | undefined {
    if (t === "self") return { kind: "self", type: meta.type };
    if (!isObject(t)) return fail(at, 'expected "self", { "link": path } or { "related": "<type>.<link>" }');
    if ("link" in t) {
      if (Object.keys(t).length !== 1) return fail(at, '"link" takes no other keys');
      // The path names a link; resolve it as "<path>.id" so its last segment is a hop too.
      const p = path(`${String(t.link)}.id`, meta.type, `${at}/link`);
      if (!p) return undefined;
      if (p.steps.length === 0 || p.steps.length > RULE_LIMITS.linkHops) return fail(`${at}/link`, `expected 1 to ${RULE_LIMITS.linkHops} links`);
      if (p.steps.some((st) => {
        const m = schema.types.get(st.from)?.fields.get(st.field.key);
        return m !== undefined && isFinanceField(m);
      }))
        financeReads.push(`${at}/link`);
      return { kind: "link", steps: p.steps, type: p.owner };
    }
    if ("related" in t) {
      if (Object.keys(t).some((k) => k !== "related" && k !== "where")) return fail(at, '"related" takes only "where"');
      const link = relatedLink(t.related, meta.type, `${at}/related`);
      if (!link) return undefined;
      if (t.where !== undefined) {
        const v = validateFilter(t.where, s, link.type, { related: true });
        if (!v.ok) {
          for (const e of v.errors) fail(`${at}/where${e.at}`, e.message);
          return undefined;
        }
        if (usesFinance(schema, v.filter)) financeReads.push(`${at}/where`);
      }
      return { kind: "related", type: link.type, via: link.via, where: t.where ?? null };
    }
    return fail(at, 'expected "self", { "link": path } or { "related": "<type>.<link>" }');
  }

  function valueSpec(def: FieldDef, value: unknown, at: string, targetType: string): ValueSpec | undefined {
    if (isObject(value) && "formula" in value) return formulaSpec(def, value, at, targetType);
    if (isObject(value) && "copy" in value) {
      if (Object.keys(value).some((k) => k !== "copy" && k !== "add")) return fail(at, '"copy" takes only "add"');
      const p = path(value.copy, meta.type, `${at}/copy`);
      if (!p) return undefined;
      // A query field is computed when read (ADR-0070); the stored record a rule reads does not hold it.
      if (p.field.computed) return fail(`${at}/copy`, `"${p.field.key}" is a query field: it cannot be copied`);
      // A finance value (ADR-0088) is copied only into a finance field: anywhere else people without the finance
      // ability would read it (AGENTS.md rule 3).
      const finance = (owner: string, key: string) => {
        const m = schema.types.get(owner)?.fields.get(key);
        return m !== undefined && isFinanceField(m);
      };
      const read = [...p.steps.map((st) => [st.from, st.field.key] as const), [p.owner, p.field.key] as const].find(([o, k]) => finance(o, k));
      if (read && !finance(targetType, def.key)) return fail(`${at}/copy`, `"${read[1]}" is a finance field: it can be copied only into a finance field`);
      if (!compatible(p.field, def)) return fail(`${at}/copy`, `a ${p.field.type} field cannot be copied into a ${def.type} field`);
      let add: number | null = null;
      if (value.add !== undefined) {
        if (typeof value.add !== "number" || !Number.isFinite(value.add)) return fail(`${at}/add`, "expected a number");
        if (!(NUMBER_TYPES.has(def.type) || def.type === "date")) return fail(`${at}/add`, '"add" works on number and date fields');
        add = value.add;
      }
      return { kind: "copy", steps: p.steps, field: p.field, add };
    }
    if (value === null) return { kind: "literal", value: null };
    const r = checkFieldDefault(def, value);
    if (!r.ok) return fail(at, r.message);
    return dynamicDefault(value) ? { kind: "dynamic", value: r.value } : { kind: "literal", value: r.value };
  }

  /**
   * `{ "formula": "<expression>" }` (ADR-0093, step 5): checked by the shared checker against the subject type, with
   * positioned errors; its result type must suit the target field; a literal choice key it can give is checked.
   */
  function formulaSpec(def: FieldDef, value: Record<string, unknown>, at: string, targetType: string): ValueSpec | undefined {
    const where = `${at}/formula`;
    if (Object.keys(value).length !== 1) return fail(at, '"formula" takes no other keys');
    if (typeof value.formula !== "string" || !value.formula.trim()) return fail(where, "expected a formula");
    const source = value.formula;
    const r = checkFormulaDefinition(schema, meta.type, null, source);
    if (!r.ok) {
      for (const e of r.errors) errors.push({ at: where, message: `${e.message} (at ${e.at + 1})`, formula: { at: e.at, length: e.length, code: e.code, params: e.params } });
      return undefined;
    }
    const whole = { at: 0, length: source.length };
    const formulaFail = (span: { at: number; length: number }, code: FormulaErrorCode, params: Record<string, string>): undefined => {
      const e = formulaError(span.at, span.length, code, params);
      errors.push({ at: where, message: `${e.message} (at ${e.at + 1})`, formula: { at: e.at, length: e.length, code: e.code, params: e.params } });
      return undefined;
    };
    if (!TARGET_TYPES_FOR_RESULT[r.resultType].has(def.type)) return formulaFail(whole, "formula.error.targetType", { result: r.resultType, type: def.type });
    if (def.type === "enum" || def.type === "status")
      for (const lit of resultLiterals(r.formula.expr))
        if (typeof lit.value === "string" && lit.value !== "" && !(def.values ?? []).includes(lit.value)) return formulaFail(lit, "formula.error.unknownChoice", { value: lit.value, field: def.key });
    // A finance value (ADR-0088) is written only into a finance field, as for "copy" (AGENTS.md rule 3).
    const reads = [...r.info.reads, ...r.formula.refs.flatMap((ref) => ref.steps.map((st) => ({ type: st.from, field: st.field.key })))];
    const finance = reads.find((x) => {
      const m = schema.types.get(x.type)?.fields.get(x.field);
      return m !== undefined && (isFinanceField(m) || readsFinance(schema, m));
    });
    const targetMeta = schema.types.get(targetType)?.fields.get(def.key);
    if (finance && !(targetMeta && isFinanceField(targetMeta))) return formulaFail(whole, "formula.error.targetFinance", { field: finance.field });
    return { kind: "formula", source, formula: r.formula };
  }
}

/** The literals a formula can give as its value: itself, or the branches of `if` and `coalesce`. */
function resultLiterals(e: Checked): Array<Extract<Checked, { kind: "literal" }>> {
  if (e.kind === "literal") return [e];
  if (e.kind === "call" && e.fn === "if") return [...resultLiterals(e.args[1]!), ...resultLiterals(e.args[2]!)];
  if (e.kind === "call" && e.fn === "coalesce") return e.args.flatMap(resultLiterals);
  return [];
}

/** Whether values of `from` can be written into `to` as they are. */
function compatible(from: FieldDef, to: FieldDef): boolean {
  const text = new Set(["text", "longtext", "url", "email"]);
  if (text.has(from.type) && text.has(to.type)) return true;
  if (NUMBER_TYPES.has(from.type) && NUMBER_TYPES.has(to.type)) return true;
  if (from.type !== to.type) return false;
  if (from.type === "entity" || from.type === "multi_entity") return (from.targets ?? []).some((t) => to.targets?.includes(t));
  if (from.type === "enum" || from.type === "status" || from.type === "multi_enum") return (from.values ?? []).some((v) => to.values?.includes(v));
  return true;
}

/** Rows of `automation_rules` as read for the index and the admin routes. */
export interface RuleRow {
  id: string | number;
  key: string;
  name: string;
  description: string;
  entity_type: string;
  enabled: boolean;
  position: number;
  version: number;
  definition: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

/** Compiles every live rule for a schema version: enabled working rules in run order, and why the others are broken. */
export function buildAutomation(schema: LoadedSchema, rows: readonly RuleRow[]): AutomationIndex {
  const rules: CompiledRule[] = [];
  const broken = new Map<number, string>();
  for (const row of rows) {
    const id = Number(row.id);
    try {
      const rule = compileRule(schema, { id, key: row.key, name: row.name, type: row.entity_type, position: row.position }, row.definition);
      if (row.enabled) rules.push(rule);
    } catch (e) {
      if (!(e instanceof RuleError)) throw e;
      broken.set(id, e.message);
    }
  }
  rules.sort((a, b) => a.position - b.position || a.id - b.id);
  const watched = new Set<string>();
  for (const r of rules) {
    watched.add(r.type);
    for (const t of r.triggers) if (t.on === "related") watched.add(t.type);
  }
  return { rules, watched, broken };
}

export function toRuleRecord(row: RuleRow, broken: string | null): RuleRecord {
  const d = row.definition as Partial<RuleDefinition>;
  return {
    id: Number(row.id),
    key: row.key,
    name: row.name,
    description: row.description,
    type: row.entity_type,
    enabled: row.enabled,
    position: row.position,
    version: row.version,
    definition: { projects: d.projects ?? null, triggers: d.triggers ?? [], condition: d.condition ?? null, actions: d.actions ?? [] },
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    broken,
  };
}

/**
 * Why a formula field cannot be a trigger (ADR-0093, rules and webhooks): its value writes no event. Names the stored
 * fields of the record to watch instead, the formula's row-local operands.
 */
export function formulaTriggerRefusal(schema: LoadedSchema, type: string, key: string): string {
  const f = schema.types.get(type)?.fields.get(key);
  const own = f?.storage.kind === "formula" ? f.storage.reads.filter((r) => r.type === type && !schema.types.get(type)?.fields.get(r.field)?.def.computed).map((r) => r.field) : [];
  return `"${key}" is a formula field: its value changes without an event, so it cannot trigger${own.length ? `; watch ${own.map((k) => `"${k}"`).join(", ")} instead` : ""}`;
}
