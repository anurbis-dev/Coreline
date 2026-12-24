// Runs automation rules inside a write transaction (ADR-0087): after a batch's own operations, rules whose triggers
// match its changes are evaluated in SQL on the locked subjects, and their actions are written through the single write
// path as the system. Rules triggered by those writes run in the next round, up to RULE_LIMITS.rounds.

import type pg from "pg";
import { formulaValue, isEntityRef, resolveFieldDefault, validateFilter, type EntityRef, type FieldDef } from "@coreline/shared";
import type { LoadedSchema } from "../meta/meta.ts";
import { compileFilter, fieldValueExpr, linkExpressions } from "../filter/compile.ts";
import { rowToRecord, selectColumns, type StoredRecord } from "../data/records.ts";
import { PermissionError } from "../auth/permissions.ts";
import { ConflictError, WriteError, applyOpsIn, type FieldChange, type OpResult, type WriteOp } from "../data/write.ts";
import { computedFor } from "../data/query.ts";
import { todayIn } from "../data/computed.ts";
import { compileFormula, formulaOutputSql } from "../filter/formula-sql.ts";
import { dependencyCycle } from "../tasks/dependencies.ts";
import { RULE_LIMITS, type CompiledAction, type CompiledRule, type ValueSpec } from "./rules.ts";

/** One row of the run log (ADR-0087). */
export interface AutomationRun {
  ruleId: number;
  subjectType: string;
  subjectId: number;
  round: number;
  outcome: "changed" | "error";
  changes: number;
  message: string;
}

/** A rule that could not apply its actions to a subject; its changes there were rolled back. */
export interface AutomationFailure {
  rule: { id: number; key: string; name: string };
  subject: { type: string; id: number };
  round: number;
  message: string;
}

/** What a dry run saw, per rule and subject ("Test on a record"). */
export interface TraceEntry {
  round: number;
  rule: { id: number; key: string; name: string };
  subject: { type: string; id: number };
  matched: boolean;
  changes: Array<{ type: string; id: number; field: string; before: unknown; after: unknown }>;
  error?: string;
}

export interface AutomationOutcome {
  /** The rules' writes, in order; their events carry source `automation` and the rule id. */
  results: OpResult[];
  runs: AutomationRun[];
  failed: AutomationFailure[];
  trace: TraceEntry[];
}

export interface EngineOptions {
  timeZone: string;
  /** Rules to run instead of the schema's (a dry run of an unsaved rule). */
  rules?: readonly CompiledRule[];
  /** Runs this rule on this subject in round 1 as if a trigger fired ("Test on a record"). */
  force?: { rule: CompiledRule; id: number };
  /** Whether to keep a trace of every evaluation. */
  trace?: boolean;
  /** Adjusts rule operations before they are written (the write path's invariants: link terms, milestones). */
  prepare?: (ops: readonly WriteOp[]) => Promise<readonly WriteOp[]>;
  /**
   * An undo's settle pass (ADR-0087): per record (`type:id`) of the batch, the fields it reverts and the rules that wrote
   * them in the undone transaction. Those rules do not see those fields change.
   */
  hidden?: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<number>>>;
  /** `type:id:field` entries rules leave as they are: fields a person changed since the undone transaction. */
  keep?: ReadonlySet<string>;
}

/** A change of one record, as triggers see it. */
interface Change {
  type: string;
  id: number;
  op: string;
  after: StoredRecord;
  /** Fields changed, with their earlier values. */
  changes: Record<string, unknown>;
  /** Per field, the rules that do not see it change (an undo reverting their writes). */
  hidden?: ReadonlyMap<string, ReadonlySet<number>>;
}

/** An action refused by a limit of ADR-0087; rolled back like a refused write. */
class LimitError extends Error {}

/** Errors that refuse one rule's actions on one subject (rolled back to its savepoint, logged), not the whole write. */
function isRefusal(e: unknown): boolean {
  if (e instanceof WriteError || e instanceof PermissionError || e instanceof ConflictError || e instanceof LimitError) return true;
  const pgErr = e as { code?: string; constraint?: string };
  return pgErr?.code === "23505" && !!pgErr.constraint?.startsWith("uq_");
}

const messageOf = (e: unknown): string => (e instanceof ConflictError ? (e.current ? "a target record changed meanwhile" : "a target record is not there") : e instanceof Error ? e.message.replace(/^operation \d+(, field "([^"]*)")?: /, (_m, _f, field) => (field ? `field "${field}": ` : "")) : String(e));

export async function runAutomation(client: pg.ClientBase, schema: LoadedSchema, actorId: number | null, seed: readonly OpResult[], options: EngineOptions): Promise<AutomationOutcome> {
  const rules = options.rules ?? schema.automation.rules;
  const out: AutomationOutcome = { results: [], runs: [], failed: [], trace: [] };
  if (!rules.length && !options.force) return out;
  const now = Date.now();
  let me: Promise<EntityRef | null> | undefined;
  const actorPerson = () =>
    (me ??=
      actorId === null
        ? Promise.resolve(null)
        : client.query("SELECT person_type, person_id FROM users WHERE id = $1", [actorId]).then((r) => {
            const u = r.rows[0];
            return u?.person_type ? { type: u.person_type as string, id: Number(u.person_id) } : null;
          }));
  /** Rule and subject pairs that wrote a change: a rule acts at most once per subject per transaction. */
  const acted = new Set<string>();
  let written = 0;
  // An undo reverting (or a redo putting back) rules' writes does not trigger those rules (ADR-0087, settle pass), so a
  // rule does not redo its own write because the undo took it back.
  let changes = changesOf(seed, options.hidden);

  for (let round = 1; ; round++) {
    const plan: Array<{ rule: CompiledRule; ids: number[] }> = [];
    for (const rule of rules) {
      const ids = subjectsFor(rule, changes);
      if (round === 1 && options.force && options.force.rule.id === rule.id) ids.add(options.force.id);
      const open = [...ids].filter((id) => !acted.has(`${rule.id}:${id}`)).sort((a, b) => a - b);
      if (open.length) plan.push({ rule, ids: open });
    }
    if (!plan.length) break;
    if (round > RULE_LIMITS.rounds) {
      for (const { rule, ids } of plan) fail(rule, ids[0]!, round, `cascade deeper than ${RULE_LIMITS.rounds} rounds: the rule did not run`);
      break;
    }
    // Locking the subjects first makes concurrent writers of their related records take turns, so the conditions, read
    // by later statements, see what the other committed (no write skew on "all tasks are Final"). One lock per type, in
    // type then id order.
    const byType = new Map<string, Set<number>>();
    for (const { rule, ids } of plan) for (const id of ids) byType.set(rule.type, (byType.get(rule.type) ?? new Set()).add(id));
    for (const [key, ids] of [...byType].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const type = schema.types.get(key)!;
      await client.query(`SELECT id FROM "${type.table}" WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL ORDER BY id FOR NO KEY UPDATE`, [[...ids].sort((a, b) => a - b)]);
    }
    const next: Change[] = [];
    // Conditions of every rule of the round are read together (one statement per subject type), and read again for the
    // rules after one that wrote: each rule sees the writes of the rules before it, as if they ran one by one.
    let state = await evaluate(plan, 0, round);
    for (const [i, entry] of plan.entries()) {
      const produced = await act(entry.rule, state.get(i)!, round);
      next.push(...produced);
      if (produced.length && i < plan.length - 1) state = await evaluate(plan, i + 1, round);
    }
    changes = next;
  }
  return out;

  /** `round:plan index` of the rules whose condition was found broken (reported once). */
  const reported = new Set<string>();

  function fail(rule: CompiledRule, subjectId: number, round: number, message: string): void {
    const ref = { id: rule.id, key: rule.key, name: rule.name };
    out.failed.push({ rule: ref, subject: { type: rule.type, id: subjectId }, round, message });
    out.runs.push({ ruleId: rule.id, subjectType: rule.type, subjectId, round, outcome: "error", changes: 0, message });
    if (options.trace) out.trace.push({ round, rule: ref, subject: { type: rule.type, id: subjectId }, matched: true, changes: [], error: message });
  }

  /**
   * The live subjects of plan entries `from` on, as they are now, and which of them match their rule's condition: one
   * statement per subject type, each rule's condition a column restricted to its own subjects.
   */
  async function evaluate(
    plan: ReadonlyArray<{ rule: CompiledRule; ids: number[] }>,
    from: number,
    round: number,
  ): Promise<Map<number, { subjects: StoredRecord[]; matched: Set<number> }>> {
    const result = new Map<number, { subjects: StoredRecord[]; matched: Set<number> }>();
    const groups = new Map<string, number[]>();
    for (let i = from; i < plan.length; i++) groups.set(plan[i]!.rule.type, [...(groups.get(plan[i]!.rule.type) ?? []), i]);
    const person = await actorPerson();
    for (const [key, entries] of groups) {
      const type = schema.types.get(key)!;
      const params: unknown[] = [];
      const columns: string[] = [];
      const ids = new Set<number>();
      const broken = new Set<number>();
      for (const i of entries) {
        const { rule, ids: own } = plan[i]!;
        for (const id of own) ids.add(id);
        if (rule.condition === null) continue;
        const v = validateFilter(rule.condition, schema.schema, rule.type, { related: true, now, me: person });
        if (!v.ok) {
          broken.add(i);
          // Evaluation runs again after each rule that writes: a broken rule is reported once a round.
          if (!reported.has(`${round}:${i}`)) for (const id of own) fail(rule, id, round, `the condition no longer fits the schema: ${v.errors[0]!.message}`);
          reported.add(`${round}:${i}`);
          continue;
        }
        params.push(own);
        const mine = params.length;
        const c = compileFilter(v.filter, schema.storage, { alias: "t", entityType: key, paramOffset: params.length, computed: computedFor(schema, undefined, options.timeZone) });
        params.push(...c.params);
        columns.push(`(t.id = ANY($${mine}::bigint[]) AND ${c.sql}) AS "c${i}"`);
      }
      params.push([...ids]);
      const rows = await client.query(
        `SELECT ${[selectColumns(type, "t"), ...columns].join(", ")} FROM "${type.table}" t WHERE t.id = ANY($${params.length}::bigint[]) AND t.deleted_at IS NULL ORDER BY t.id`,
        params,
      );
      const records = rows.rows.map((r) => ({ record: rowToRecord(type, r), row: r as Record<string, unknown> }));
      for (const i of entries) {
        const { rule, ids: own } = plan[i]!;
        if (broken.has(i)) {
          result.set(i, { subjects: [], matched: new Set() });
          continue;
        }
        const mineIds = new Set(own);
        let subjects = records.filter((r) => mineIds.has(r.record.id));
        if (rule.projects) subjects = subjects.filter((r) => r.record.projectId !== null && rule.projects!.has(r.record.projectId));
        const matched = new Set(subjects.filter((r) => rule.condition === null || r.row[`c${i}`] === true).map((r) => r.record.id));
        result.set(i, { subjects: subjects.map((r) => r.record), matched });
      }
    }
    return result;
  }

  /** Applies a rule's actions to its matching subjects, each in a savepoint; returns the changes they wrote. */
  async function act(rule: CompiledRule, { subjects, matched }: { subjects: StoredRecord[]; matched: Set<number> }, round: number): Promise<Change[]> {
    const ref = { id: rule.id, key: rule.key, name: rule.name };
    const produced: Change[] = [];
    for (const subject of subjects) {
      if (!matched.has(subject.id)) {
        if (options.trace) out.trace.push({ round, rule: ref, subject: { type: rule.type, id: subject.id }, matched: false, changes: [] });
        continue;
      }
      await client.query("SAVEPOINT automation_rule");
      try {
        let ops: readonly WriteOp[] = [];
        for (const action of rule.actions) ops = [...ops, ...(await actionOps(action, subject))];
        if (options.keep?.size) ops = ops.flatMap((o) => keepFields(o, options.keep!));
        if (written + ops.length > RULE_LIMITS.opsPerTransaction) throw new LimitError(`rules may write at most ${RULE_LIMITS.opsPerTransaction} records in one change`);
        await refuseMirroredNotes(ops);
        if (options.prepare) ops = await options.prepare(ops);
        // Again after the write path's own derived fields (link terms, a milestone's dates).
        if (options.keep?.size) ops = ops.flatMap((o) => keepFields(o, options.keep!));
        const results = ops.length ? await applyOpsIn(client, schema, actorId, ops, undefined, { timeZone: options.timeZone }) : [];
        const cycle = await dependencyCycle(client, schema, ops, results.map((r) => r.record.id));
        if (cycle) throw new WriteError(cycle.index, "these dependencies would make a cycle: a task would wait for itself", cycle.field, "cycle");
        await client.query("RELEASE SAVEPOINT automation_rule");
        written += ops.length;
        const changed = results.filter((r) => r.event);
        for (const r of changed) r.event = { ...r.event!, source: "automation", ruleId: rule.id };
        out.results.push(...changed);
        produced.push(...changesOf(changed));
        if (changed.length) {
          acted.add(`${rule.id}:${subject.id}`);
          out.runs.push({ ruleId: rule.id, subjectType: rule.type, subjectId: subject.id, round, outcome: "changed", changes: changed.length, message: "" });
        }
        if (options.trace)
          out.trace.push({
            round,
            rule: ref,
            subject: { type: rule.type, id: subject.id },
            matched: true,
            changes: changed.flatMap((r) => Object.entries(r.event!.changes).map(([field, pair]) => ({ type: r.record.type, id: r.record.id, field, before: (pair as unknown[])[0] ?? null, after: (pair as unknown[])[1] ?? null }))),
          });
      } catch (e) {
        if (!isRefusal(e)) throw e;
        await client.query("ROLLBACK TO SAVEPOINT automation_rule");
        await client.query("RELEASE SAVEPOINT automation_rule");
        fail(rule, subject.id, round, messageOf(e));
      }
    }
    return produced;
  }

  /**
   * Notes mirrored from a review (ADR-0042) are changed on the review screen or by a person's write, which locks the
   * review before the records; a rule writes after the records are locked, so it leaves those notes alone.
   */
  async function refuseMirroredNotes(ops: readonly WriteOp[]): Promise<void> {
    const named = ops.filter((o): o is Extract<WriteOp, { op: "update" }> => o.op === "update");
    if (!named.length) return;
    const r = await client.query(
      `SELECT l.note_type, l.note_id FROM review_note_links l JOIN unnest($1::text[], $2::bigint[]) AS n(type, id) ON n.type = l.note_type AND n.id = l.note_id LIMIT 1`,
      [named.map((o) => o.type), named.map((o) => o.id)],
    );
    if (r.rows[0]) throw new LimitError(`${r.rows[0].note_type} ${r.rows[0].note_id} mirrors a review note: rules do not change mirrored notes`);
  }

  /** The update operations one action makes for one subject. */
  async function actionOps(action: CompiledAction, subject: StoredRecord): Promise<WriteOp[]> {
    const ids = await targetsOf(action, subject);
    if (!ids.length) return [];
    const fields: Record<string, unknown> = {};
    const formulas = await formulaValues(action, subject);
    for (const [key, { def, value }] of action.set) {
      const v = value.kind === "formula" ? formulas.get(key) : await valueOf(value, def, subject);
      // A dynamic value with nothing to resolve to ({ me } on a write with no person) leaves the field as it is.
      if (v === undefined) continue;
      fields[key] = v;
    }
    const compute = Object.keys(action.compute).length ? { compute: { ...action.compute } } : {};
    if (!Object.keys(fields).length && !Object.keys(compute).length) return [];
    return ids.map((id) => ({ op: "update" as const, type: action.target.type, id, fields: { ...fields }, ...compute }));
  }

  async function targetsOf(action: CompiledAction, subject: StoredRecord): Promise<number[]> {
    const t = action.target;
    if (t.kind === "self") return [subject.id];
    if (t.kind === "link") {
      let rec: StoredRecord | null = subject;
      for (const step of t.steps) rec = await follow(rec, step.field, step.to);
      return rec ? [rec.id] : [];
    }
    const type = schema.types.get(t.type)!;
    const params: unknown[] = [];
    const conds: string[] = [];
    if (t.via.type === "entity") {
      const link = linkExpressions(schema.storage, "r", t.type, t.via);
      params.push(subject.id);
      conds.push(`${link.id} = $${params.length}::bigint`);
      if (link.type) {
        params.push(subject.type);
        conds.push(`${link.type} = $${params.length}::text`);
      }
    } else {
      params.push(JSON.stringify([{ type: subject.type, id: subject.id }]));
      conds.push(`${fieldValueExpr(schema.storage, "r", t.type, t.via).expr} @> $${params.length}::jsonb`);
    }
    conds.push("r.deleted_at IS NULL");
    if (t.where !== null) {
      const v = validateFilter(t.where, schema.schema, t.type, { related: true, now, me: await actorPerson() });
      if (!v.ok) throw new LimitError(`the target filter no longer fits the schema: ${v.errors[0]!.message}`);
      const c = compileFilter(v.filter, schema.storage, { alias: "r", entityType: t.type, paramOffset: params.length, computed: computedFor(schema, undefined, options.timeZone) });
      params.push(...c.params);
      conds.push(c.sql);
    }
    const r = await client.query(`SELECT r.id FROM "${type.table}" r WHERE ${conds.join(" AND ")} ORDER BY r.id LIMIT ${RULE_LIMITS.targetsPerAction + 1}`, params);
    if (r.rows.length > RULE_LIMITS.targetsPerAction) throw new LimitError(`an action may change at most ${RULE_LIMITS.targetsPerAction} records`);
    return r.rows.map((row) => Number(row.id));
  }

  /** The live record a single link of `rec` points at, when it points at `to`. */
  async function follow(rec: StoredRecord | null, field: FieldDef, to: string): Promise<StoredRecord | null> {
    const ref = rec?.fields[field.key];
    if (!isEntityRef(ref) || ref.type !== to) return null;
    const type = schema.types.get(to)!;
    const r = await client.query(`SELECT ${selectColumns(type)} FROM "${type.table}" WHERE id = $1 AND deleted_at IS NULL`, [ref.id]);
    return r.rows[0] ? rowToRecord(type, r.rows[0]) : null;
  }

  /**
   * The values of an action's formulas on the subject (ADR-0093, step 5), in one statement: compiled by the server's
   * formula compiler as a reader with every field visible (rules run as the system), read inside the transaction so
   * paths, nested formulas and query fields see the batch's writes, today() in the writer's time zone. Each value is
   * then given the target field's form (its decimals; empty text, a malformed date or date-time is null).
   */
  async function formulaValues(action: CompiledAction, subject: StoredRecord): Promise<Map<string, unknown>> {
    const out = new Map<string, unknown>();
    const specs = [...action.set].filter(([, { value }]) => value.kind === "formula");
    if (!specs.length) return out;
    const type = schema.types.get(subject.type)!;
    const params: unknown[] = [subject.id];
    const today = todayIn(options.timeZone, now);
    const columns = specs.map(([, { value }], i) => {
      if (value.kind !== "formula") throw new Error("unreachable");
      const c = compileFormula(value.formula, schema.storage, { alias: "t", paramOffset: params.length, computed: computedFor(schema, undefined, options.timeZone), today });
      params.push(...c.params);
      return `${formulaOutputSql(c)} AS "v${i}"`;
    });
    const r = await client.query(`SELECT ${columns.join(", ")} FROM "${type.table}" t WHERE t.id = $1 AND t.deleted_at IS NULL`, params);
    const row = r.rows[0] as Record<string, unknown> | undefined;
    for (const [i, [key, { def }]] of specs.entries()) out.set(key, formulaValue(def, row?.[`v${i}`] ?? null));
    return out;
  }

  async function valueOf(spec: ValueSpec, def: FieldDef, subject: StoredRecord): Promise<unknown> {
    if (spec.kind === "literal") return spec.value;
    if (spec.kind === "dynamic") return resolveFieldDefault(def, spec.value, { now, timeZone: options.timeZone, me: await actorPerson() }) ?? undefined;
    if (spec.kind !== "copy") throw new Error(`unexpected value kind "${spec.kind}"`);
    let rec: StoredRecord | null = subject;
    for (const step of spec.steps) rec = await follow(rec, step.field, step.to);
    const value = rec?.fields[spec.field.key] ?? null;
    if (value === null || spec.add === null) return value;
    if (typeof value === "number") return value + spec.add;
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const d = new Date(`${value}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + Math.trunc(spec.add));
      return d.toISOString().slice(0, 10);
    }
    return value;
  }
}

/** The changes of a batch's results (only those that wrote an event). */
function changesOf(results: readonly OpResult[], hidden?: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<number>>>): Change[] {
  return results.flatMap((r) => {
    if (!r.event) return [];
    const fields = hidden?.get(`${r.record.type}:${r.record.id}`);
    return [{ type: r.record.type, id: r.record.id, op: r.event.op, after: r.record, changes: r.event.changes, ...(fields ? { hidden: fields } : {}) }];
  });
}

/** An update without the fields `keep` names (`type:id:field`); nothing when no field is left. */
function keepFields(op: WriteOp, keep: ReadonlySet<string>): WriteOp[] {
  if (op.op !== "update") return [op];
  const kept = (o: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !keep.has(`${op.type}:${op.id}:${k}`)));
  const fields = kept(op.fields);
  const compute = kept(op.compute) as Record<string, FieldChange>;
  if (!Object.keys(fields).length && !Object.keys(compute).length) return [];
  const { compute: _dropped, ...rest } = op;
  return [{ ...rest, fields, ...(Object.keys(compute).length ? { compute } : {}) }];
}

/** The subjects a rule's triggers name for these changes. */
function subjectsFor(rule: CompiledRule, changes: readonly Change[]): Set<number> {
  const ids = new Set<number>();
  const pointedAt = (v: unknown): void => {
    for (const x of Array.isArray(v) ? v : [v]) if (isEntityRef(x) && x.type === rule.type) ids.add(x.id);
  };
  for (const c of changes) {
    // The fields this rule sees change: an undo's reverts of its own writes are left out.
    const keys = Object.keys(c.changes).filter((k) => !c.hidden?.get(k)?.has(rule.id));
    if (c.op === "update" && !keys.length) continue;
    for (const t of rule.triggers) {
      if (t.on === "create") {
        if (c.type === rule.type && c.op === "create") ids.add(c.id);
      } else if (t.on === "update") {
        if (c.type !== rule.type) continue;
        if (c.op === "restore" || (c.op === "update" && (t.fields === null || keys.some((k) => t.fields!.has(k))))) ids.add(c.id);
      } else if (c.type === t.type) {
        const linkChanged = keys.includes(t.via.key);
        const relevant = c.op !== "update" || linkChanged || t.fields === null || keys.some((k) => t.fields!.has(k));
        if (!relevant) continue;
        pointedAt(c.after.fields[t.via.key]);
        if (linkChanged) pointedAt((c.changes[t.via.key] as unknown[] | undefined)?.[0]);
      }
    }
  }
  return ids;
}
