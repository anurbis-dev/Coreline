// Automation rules as metadata (ADR-0087): create, edit, order, delete, test on a record, and the run log.
// Every change writes an `_automation` journal event and moves meta_version, so every server reloads the compiled rules.

import type pg from "pg";
import { appendEvents, notifyEvents } from "../journal.ts";
import { KEY_RE, bumpMetaVersion, type LoadedSchema } from "../meta/meta.ts";
import { alignMilestones, readTasksModel } from "../tasks/milestones.ts";
import { pruneLinkTerms } from "../tasks/dependencies.ts";
import { StaleSchemaError } from "../data/write.ts";
import { runAutomation, type AutomationFailure, type TraceEntry } from "./engine.ts";
import { RuleError, compileRule, toRuleRecord, type CompiledRule, type RuleRecord, type RuleRow } from "./rules.ts";

export class AutomationError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export interface RuleInput {
  key: string;
  name: string;
  description?: string;
  type: string;
  enabled?: boolean;
  position?: number;
  definition: unknown;
}

export interface RulePatch {
  version: number;
  name?: string;
  description?: string;
  type?: string;
  enabled?: boolean;
  definition?: unknown;
}

const EVENT_TYPE = "_automation";
/** Run log rows kept (ADR-0087). */
export const RUN_RETENTION_DAYS = 30;

function check(schema: LoadedSchema, meta: { id: number; key: string; name: string; type: string; position: number }, definition: unknown): CompiledRule {
  try {
    return compileRule(schema, meta, definition);
  } catch (e) {
    if (e instanceof RuleError) throw new AutomationError(400, `the rule does not fit the schema: ${e.message}`, { errors: e.errors });
    throw e;
  }
}

/** A stored definition in its normal form (keys in a fixed order, absent ones filled). */
function normal(definition: unknown): Record<string, unknown> {
  const d = definition as Record<string, unknown>;
  return { projects: d.projects ?? null, triggers: d.triggers, condition: d.condition ?? null, actions: d.actions };
}

export async function listRules(db: pg.Pool | pg.ClientBase, schema: LoadedSchema): Promise<RuleRecord[]> {
  const r = await db.query("SELECT * FROM automation_rules WHERE deleted_at IS NULL ORDER BY position, id");
  return r.rows.map((row: RuleRow) => toRuleRecord(row, brokenOf(schema, row)));
}

/** Why a rule cannot run under this schema (broken rules), compiled afresh if the schema has not seen it yet. */
function brokenOf(schema: LoadedSchema, row: RuleRow): string | null {
  const id = Number(row.id);
  if (schema.automation.broken.has(id)) return schema.automation.broken.get(id)!;
  try {
    compileRule(schema, { id, key: row.key, name: row.name, type: row.entity_type, position: row.position }, row.definition);
    return null;
  } catch (e) {
    if (e instanceof RuleError) return e.message;
    throw e;
  }
}

export async function getRule(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, key: string): Promise<RuleRecord> {
  const r = await db.query("SELECT * FROM automation_rules WHERE key = $1 AND deleted_at IS NULL", [key]);
  if (!r.rowCount) throw new AutomationError(404, `no automation rule "${key}"`);
  return toRuleRecord(r.rows[0], brokenOf(schema, r.rows[0]));
}

export async function inTx<T>(pool: pg.Pool, schema: LoadedSchema, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // Writes hold meta_version FOR SHARE until they commit: a rule change waits for them, and they never mix rule sets.
    const v = await c.query("SELECT version FROM meta_version FOR UPDATE");
    if (Number(v.rows[0].version) !== schema.version) throw new StaleSchemaError("schema changed; reload and retry");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

async function journal(c: pg.ClientBase, actorId: number | null, id: number, op: "create" | "update" | "delete", changes: Record<string, unknown>): Promise<void> {
  await bumpMetaVersion(c);
  const { last } = await appendEvents(c, actorId, [{ entityType: EVENT_TYPE, entityId: id, op, projectId: null, changes }]);
  await notifyEvents(c, last);
}

export async function createRule(pool: pg.Pool, schema: LoadedSchema, actorId: number, input: RuleInput): Promise<RuleRecord> {
  checkInput(schema, input);
  return inTx(pool, schema, (c) => insertRule(c, actorId, input));
}

/** Refuses a rule input whose key or definition does not fit the schema, before a transaction starts. */
export function checkInput(schema: LoadedSchema, input: RuleInput): void {
  if (!KEY_RE.test(input.key)) throw new AutomationError(400, "a rule key is lowercase letters, digits and _, starting with a letter, at most 40 characters");
  check(schema, { id: 0, key: input.key, name: input.name, type: input.type, position: 0 }, input.definition);
}

/** Inserts a checked rule and journals it, in the caller's transaction (which holds meta_version, see `inTx`). */
export async function insertRule(c: pg.ClientBase, actorId: number | null, input: RuleInput): Promise<RuleRecord> {
  const taken = await c.query("SELECT deleted_at FROM automation_rules WHERE key = $1", [input.key]);
  if (taken.rowCount) throw new AutomationError(409, taken.rows[0].deleted_at ? `the key "${input.key}" belonged to a deleted rule; choose another` : `a rule with the key "${input.key}" exists`);
  const position = input.position ?? Number((await c.query("SELECT coalesce(max(position), 0) + 10 AS p FROM automation_rules WHERE deleted_at IS NULL")).rows[0].p);
  const definition = normal(input.definition);
  const r = await c.query(
    `INSERT INTO automation_rules (key, name, description, entity_type, enabled, position, definition, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING *`,
    [input.key, input.name, input.description ?? "", input.type, input.enabled ?? true, position, JSON.stringify(definition), actorId],
  );
  const row = r.rows[0] as RuleRow;
  await journal(c, actorId, Number(row.id), "create", { key: [null, row.key], name: [null, row.name], type: [null, row.entity_type], enabled: [null, row.enabled], position: [null, row.position], definition: [null, definition] });
  return toRuleRecord(row, null);
}

/** Rules per import call: a starter or studio rule set, not a dump. */
export const IMPORT_LIMIT = 200;

export interface ImportResult {
  /** The rules made; in a dry run, the inputs that would be (as `from-rollup` answers a dry run). */
  created: RuleRecord[] | RuleInput[];
  /** Inputs left out, in order, with why: a key already taken (live or deleted) or a definition that does not fit. */
  skipped: Array<{ key: string; reason: string }>;
  dryRun: boolean;
}

/**
 * Creates a set of rules (ADR-0096), in order, in one transaction: the starter's `templates/automation-rules.json` on a
 * fresh server, or the same file on an existing one. A rule whose key is taken, by a live rule or a deleted one (its
 * key stays reserved), or whose definition does not fit this schema is skipped with the reason, so running it again
 * adds only rules not there yet and never touches ones an administrator changed. `enabled: false` imports every rule
 * switched off. A dry run reports the same and writes nothing. `actorId` is null for the server's own starter setup.
 */
export async function importRules(pool: pg.Pool, schema: LoadedSchema, actorId: number | null, inputs: readonly RuleInput[], options: { dryRun?: boolean; enabled?: boolean } = {}): Promise<ImportResult> {
  if (inputs.length > IMPORT_LIMIT) throw new AutomationError(400, `at most ${IMPORT_LIMIT} rules per import`);
  const dryRun = options.dryRun === true;
  const plan = async (db: pg.Pool | pg.ClientBase) => {
    const keys = inputs.map((r) => String(r?.key));
    const taken = new Map<string, boolean>(
      (await db.query("SELECT key, deleted_at IS NULL AS live FROM automation_rules WHERE key = ANY($1::text[])", [keys])).rows.map((r: { key: string; live: boolean }) => [r.key, r.live]),
    );
    const ok: RuleInput[] = [];
    const skipped: ImportResult["skipped"] = [];
    const seen = new Set<string>();
    for (const input of inputs) {
      const key = String(input?.key);
      if (!input || typeof input.key !== "string" || typeof input.name !== "string" || !input.name || typeof input.type !== "string" || !input.definition || typeof input.definition !== "object") {
        skipped.push({ key, reason: "a rule needs key, name, type and definition" });
        continue;
      }
      if (taken.has(key)) {
        skipped.push({ key, reason: taken.get(key) ? "a rule with this key exists" : "the key belonged to a deleted rule" });
        continue;
      }
      if (seen.has(key)) {
        skipped.push({ key, reason: "the key appears twice in the import" });
        continue;
      }
      try {
        checkInput(schema, input);
      } catch (e) {
        if (!(e instanceof AutomationError)) throw e;
        skipped.push({ key, reason: e.message });
        continue;
      }
      seen.add(key);
      ok.push(options.enabled === false ? { ...input, enabled: false } : input);
    }
    return { ok, skipped };
  };
  if (dryRun) {
    const { ok, skipped } = await plan(pool);
    return { created: ok, skipped, dryRun };
  }
  return inTx(pool, schema, async (c) => {
    const { ok, skipped } = await plan(c);
    const created: RuleRecord[] = [];
    for (const r of ok) created.push(await insertRule(c, actorId, r));
    return { created, skipped, dryRun };
  });
}

export async function updateRule(pool: pg.Pool, schema: LoadedSchema, actorId: number, key: string, patch: RulePatch): Promise<RuleRecord> {
  return inTx(pool, schema, async (c) => {
    const cur = await c.query("SELECT * FROM automation_rules WHERE key = $1 AND deleted_at IS NULL FOR UPDATE", [key]);
    if (!cur.rowCount) throw new AutomationError(404, `no automation rule "${key}"`);
    const before = cur.rows[0] as RuleRow;
    if (before.version !== patch.version) throw new AutomationError(409, `the rule changed meanwhile (now version ${before.version})`, { current: toRuleRecord(before, brokenOf(schema, before)) });
    const next = {
      name: patch.name ?? before.name,
      description: patch.description ?? before.description,
      entity_type: patch.type ?? before.entity_type,
      enabled: patch.enabled ?? before.enabled,
      definition: patch.definition !== undefined ? normal(patch.definition) : (before.definition as Record<string, unknown>),
    };
    // A rule is checked whenever its definition or type changes; enabling a broken rule is refused too.
    if (patch.definition !== undefined || patch.type !== undefined || (patch.enabled && !before.enabled))
      check(schema, { id: Number(before.id), key, name: next.name, type: next.entity_type, position: before.position }, next.definition);
    const r = await c.query(
      `UPDATE automation_rules SET name = $2, description = $3, entity_type = $4, enabled = $5, definition = $6, version = version + 1, updated_by = $7, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [before.id, next.name, next.description, next.entity_type, next.enabled, JSON.stringify(next.definition), actorId],
    );
    const after = r.rows[0] as RuleRow;
    const changes: Record<string, unknown> = {};
    for (const k of ["name", "description", "entity_type", "enabled"] as const) if (before[k] !== after[k]) changes[k === "entity_type" ? "type" : k] = [before[k], after[k]];
    if (JSON.stringify(before.definition) !== JSON.stringify(after.definition)) changes.definition = [before.definition, after.definition];
    if (Object.keys(changes).length) await journal(c, actorId, Number(after.id), "update", { key, ...changes });
    return toRuleRecord(after, null);
  });
}

export async function deleteRule(pool: pg.Pool, schema: LoadedSchema, actorId: number, key: string): Promise<void> {
  await inTx(pool, schema, async (c) => {
    const r = await c.query("UPDATE automation_rules SET deleted_at = now(), enabled = false, updated_by = $2, updated_at = now() WHERE key = $1 AND deleted_at IS NULL RETURNING id", [key, actorId]);
    if (!r.rowCount) throw new AutomationError(404, `no automation rule "${key}"`);
    await journal(c, actorId, Number(r.rows[0].id), "delete", { key, deleted: [false, true] });
  });
}

/** Puts the listed rules first, in this order; the others keep their order after them. */
export async function orderRules(pool: pg.Pool, schema: LoadedSchema, actorId: number, keys: readonly string[]): Promise<RuleRecord[]> {
  if (new Set(keys).size !== keys.length) throw new AutomationError(400, "a rule is listed twice");
  return inTx(pool, schema, async (c) => {
    const rows = (await c.query("SELECT id, key, position FROM automation_rules WHERE deleted_at IS NULL ORDER BY position, id FOR UPDATE")).rows as Array<{ id: string; key: string; position: number }>;
    const byKey = new Map(rows.map((r) => [r.key, r]));
    const unknown = keys.find((k) => !byKey.has(k));
    if (unknown) throw new AutomationError(404, `no automation rule "${unknown}"`);
    const listed = new Set(keys);
    const order = [...keys.map((k) => byKey.get(k)!), ...rows.filter((r) => !listed.has(r.key))];
    const changes: Record<string, [number, number]> = {};
    for (const [i, r] of order.entries()) {
      const position = (i + 1) * 10;
      if (r.position === position) continue;
      changes[r.key] = [r.position, position];
      await c.query("UPDATE automation_rules SET position = $2, version = version + 1, updated_by = $3, updated_at = now() WHERE id = $1", [r.id, position, actorId]);
    }
    if (Object.keys(changes).length) await journal(c, actorId, 0, "update", { positions: changes });
    const out = await c.query("SELECT * FROM automation_rules WHERE deleted_at IS NULL ORDER BY position, id");
    return out.rows.map((row: RuleRow) => toRuleRecord(row, brokenOf(schema, row)));
  });
}

export interface TestResult {
  /** The subject exists and is live. */
  found: boolean;
  /** Whether the rule's condition held for the record. */
  matched: boolean;
  /** Records the rules would change. */
  changed: number;
  trace: TraceEntry[];
  failed: AutomationFailure[];
}

/**
 * Runs a rule (saved, or an unsaved definition) on one record as if its triggers fired, with the whole cascade, inside a
 * transaction that is rolled back (ADR-0087 "Test on a record"): nothing is written, journaled or logged.
 */
export async function testRule(
  pool: pg.Pool,
  schema: LoadedSchema,
  actorId: number,
  input: { key?: string; rule?: { type: string; definition: unknown; key?: string; name?: string }; id: number },
): Promise<TestResult> {
  let rule: CompiledRule;
  if (input.rule) {
    let id = 0;
    if (input.key) id = Number((await pool.query("SELECT id FROM automation_rules WHERE key = $1 AND deleted_at IS NULL", [input.key])).rows[0]?.id ?? 0);
    rule = check(schema, { id, key: input.rule.key ?? input.key ?? "unsaved", name: input.rule.name ?? "Unsaved rule", type: input.rule.type, position: Number.MAX_SAFE_INTEGER }, input.rule.definition);
  } else if (input.key) {
    const saved = await getRule(pool, schema, input.key);
    rule = check(schema, { id: saved.id, key: saved.key, name: saved.name, type: saved.type, position: saved.position }, saved.definition);
  } else throw new AutomationError(400, 'give "key" or "rule"');
  const type = schema.types.get(rule.type)!;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const v = await c.query("SELECT version FROM meta_version FOR SHARE");
    if (Number(v.rows[0].version) !== schema.version) throw new StaleSchemaError("schema changed; reload and retry");
    const found = ((await c.query(`SELECT 1 FROM "${type.table}" WHERE id = $1 AND deleted_at IS NULL`, [input.id])).rowCount ?? 0) > 0;
    if (!found) return { found, matched: false, changed: 0, trace: [], failed: [] };
    const rules = [...schema.automation.rules.filter((r) => r.id !== rule.id || rule.id === 0), rule].sort((a, b) => a.position - b.position || a.id - b.id);
    const tasksModel = { model: await readTasksModel(c) };
    const outcome = await runAutomation(c, schema, actorId, [], {
      timeZone: "UTC",
      rules,
      force: { rule, id: input.id },
      trace: true,
      prepare: async (ops) => alignMilestones(c, schema, await pruneLinkTerms(c, schema, ops, undefined, tasksModel), undefined, tasksModel),
    });
    const first = outcome.trace.find((t) => t.round === 1 && t.rule.id === rule.id && t.subject.id === input.id);
    return { found, matched: first?.matched ?? false, changed: outcome.results.length, trace: outcome.trace, failed: outcome.failed };
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

export interface RunRow {
  id: number;
  rule: string;
  tx: number | null;
  at: string;
  subject: { type: string; id: number };
  round: number;
  outcome: "changed" | "error";
  changes: number;
  actor: number | null;
  message: string;
}

export async function listRuns(db: pg.Pool, input: { rule?: string; outcome?: "changed" | "error"; before?: number; limit?: number }): Promise<{ runs: RunRow[]; next: number | null }> {
  const limit = Math.min(input.limit ?? 50, 500);
  const where: string[] = [];
  const params: unknown[] = [];
  if (input.rule) {
    params.push(input.rule);
    where.push(`r.key = $${params.length}`);
  }
  if (input.outcome) {
    params.push(input.outcome);
    where.push(`a.outcome = $${params.length}`);
  }
  if (input.before) {
    params.push(input.before);
    where.push(`a.id < $${params.length}`);
  }
  params.push(limit + 1);
  const res = await db.query(
    `SELECT a.*, r.key FROM automation_runs a JOIN automation_rules r ON r.id = a.rule_id ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.id DESC LIMIT $${params.length}`,
    params,
  );
  const rows = res.rows.slice(0, limit).map((a) => ({
    id: Number(a.id),
    rule: a.key as string,
    tx: a.tx_seq === null ? null : Number(a.tx_seq),
    at: new Date(a.at).toISOString(),
    subject: { type: a.subject_type as string, id: Number(a.subject_id) },
    round: a.round as number,
    outcome: a.outcome as "changed" | "error",
    changes: a.changes as number,
    actor: a.actor_id === null ? null : Number(a.actor_id),
    message: a.message as string,
  }));
  return { runs: rows, next: res.rows.length > limit ? rows[rows.length - 1]!.id : null };
}

/** Errors per rule in the last day, for the rules list's badges. */
export async function recentErrors(db: pg.Pool): Promise<Record<string, number>> {
  const r = await db.query(
    "SELECT r.key, count(*)::int AS n FROM automation_runs a JOIN automation_rules r ON r.id = a.rule_id WHERE a.outcome = 'error' AND a.at > now() - interval '1 day' GROUP BY r.key",
  );
  return Object.fromEntries(r.rows.map((row) => [row.key as string, row.n as number]));
}

export async function pruneRuns(db: pg.Pool): Promise<number> {
  const r = await db.query(`DELETE FROM automation_runs WHERE at < now() - interval '${RUN_RETENTION_DAYS} days'`);
  return r.rowCount ?? 0;
}
