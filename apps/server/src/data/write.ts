// The single write path for entity data (ADR-0007). A batch of operations runs in one transaction:
// validate, check expected versions, write rows, then append journal events as the last step.

import type pg from "pg";
import { FILE_TYPES, LIST_TYPES, NUMBER_TYPES, dynamicDefault, isEntityRef, isEmptyFieldValue, normalizeFieldValue, resolveFieldDefault, type EntityRef, type ResolvedFilter } from "@coreline/shared";
import { EventBuffer, type NewEvent } from "../journal.ts";
import { lockMirroredReviews, noteWriteHook } from "../review/mirror.ts";
import { dependencyCycle, pruneLinkTerms } from "../tasks/dependencies.ts";
import { alignMilestones, readTasksModel } from "../tasks/milestones.ts";
import { cascadeTrash, cascadeVia } from "./trash-cascade.ts";
import { PROJECT_TYPE, type EntityTypeMeta, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";
import { canonical, rowToRecord, selectColumns, type StoredRecord } from "./records.ts";
import { PermissionError, type Access, type Op } from "../auth/permissions.ts";
import { compileFilter, fieldValueExpr } from "../filter/compile.ts";
import { runAutomation, type AutomationFailure, type AutomationOutcome } from "../automation/engine.ts";

/**
 * A change computed from the record's current value, inside the write transaction:
 * `add` shifts numbers (number, percent, duration) and dates (by days); empty values stay empty.
 * `append` / `remove` add or take items from multi links and tags.
 */
/**
 * A change computed from a field's current value (ADR-0017, ADR-0043): shift a number or date; add, remove or move list
 * items. `before` places appended or moved items just before that item (at the end when it is not in the list).
 */
export type FieldChange = { add: number } | { append: unknown[]; before?: unknown } | { remove: unknown[] } | { move: unknown[]; before?: unknown };

export type WriteOp =
  /** `ref` names the new record so later operations in the batch can link to it with { type, ref }. */
  | { op: "create"; type: string; ref?: string; fields: Record<string, unknown> }
  /**
   * Without `version`, the update applies to whatever the record holds now (field by field, last write wins):
   * used by bulk edits and undo. `compute` holds changes derived from current values.
   */
  | { op: "update"; type: string; id: number; version?: number; fields: Record<string, unknown>; compute?: Record<string, FieldChange> }
  | { op: "delete"; type: string; id: number; version?: number }
  | { op: "restore"; type: string; id: number; version?: number };

export interface WriteResult {
  /** Journal range written by this batch; null when nothing changed. */
  seq: { first: number; last: number } | null;
  records: StoredRecord[];
  /** With `collect`: every refused operation, in order of index. */
  refused?: BatchRefusal[];
  /** With `collect`: how many of the operations not refused would change their record. */
  changed?: number;
  /**
   * What automation rules did in this write (ADR-0087): records they changed, how many rule runs failed (rolled back),
   * and, for administrators and system writes only, which rules failed and why (rule names may name hidden fields).
   */
  automation?: { changed: number; failed: number; errors?: AutomationFailure[] };
}

/** One refused operation of a batch checked with `collect` (ADR-0085). */
export interface BatchRefusal {
  /** The operation's index in the batch. */
  index: number;
  code: RefusalCode;
  field?: string;
  /** The server's reason in English, without the "operation N" prefix. */
  message: string;
}

export const MAX_BATCH = 1000;
/** The most operations a batch holds once the records going to the Trash with its own are added (ADR-0076). */
export const MAX_CASCADED_BATCH = 20_000;

/** Why an operation was refused, as a stable code a client can translate (ADR-0085). */
export type RefusalCode = "invalid" | "required" | "unique" | "deleted" | "not_in_project" | "cycle" | "forbidden" | "not_found" | "conflict";

export class WriteError extends Error {
  readonly index: number;
  readonly field: string | undefined;
  readonly code: RefusalCode;
  constructor(index: number, message: string, field?: string, code: RefusalCode = "invalid") {
    super(`operation ${index}${field ? `, field "${field}"` : ""}: ${message}`);
    this.index = index;
    this.field = field;
    this.code = code;
  }
}

/** Expected version did not match, or the record is missing; carries the current record (HTTP 409). */
export class ConflictError extends Error {
  readonly index: number;
  readonly current: StoredRecord | null;
  constructor(index: number, current: StoredRecord | null) {
    super(`operation ${index}: ${current ? `record changed (now version ${current.version})` : "record not found"}`);
    this.index = index;
    this.current = current;
  }
}

/** The schema changed after it was loaded; reload and retry. */
export class StaleSchemaError extends Error {}

/** What dynamic defaults of new records resolve against (ADR-0030); one moment for the whole batch. */
interface BatchContext {
  now: number;
  timeZone: string;
  /** The writer's linked production record ("me"), looked up once when a default needs it. */
  me(): Promise<EntityRef | null>;
  /** Records the batch restores ("type:id"): one that went to the Trash with another may come back with it (ADR-0076). */
  restores: ReadonlySet<string>;
  /** The writer's access, when the batch is checked: an error names only records they may see. */
  access?: Access;
}

/**
 * With an Access (ADR-0009) every operation is checked: the operation must be allowed for the type, each written
 * field must be editable, the record must match the user's row condition before (update, delete, restore) and
 * after (create, update) the change, and returned records only carry fields the user may see. A record the user
 * may not see is reported as not found. New records get the defaults of fields they do not name (ADR-0030),
 * whether or not the user may edit those fields; `timeZone` is where a "today" default counts the date (UTC).
 */
export async function applyBatch(
  pool: pg.Pool,
  schema: LoadedSchema,
  actorId: number | null,
  given: readonly WriteOp[],
  access?: Access,
  options: {
    maxOps?: number;
    timeZone?: string;
    extend?: BatchExtension;
    /**
     * Runs in the transaction after the operations, with the records they wrote; throwing rolls the batch back
     * (ADR-0059: the plan still holds; ADR-0063: a new project's settings are copied with its create). Events it puts
     * in `journal` are appended after the batch's own, as a journal transaction of their own (so Undo of the batch is
     * not refused for them): appendEvents stays the last statement (ADR-0007).
     */
    verify?: (client: pg.ClientBase, records: StoredRecord[], journal: NewEvent[]) => Promise<void>;
    /**
     * Takes meta_version FOR UPDATE at the start instead of FOR SHARE, for a batch whose `verify` changes metadata
     * (ADR-0063: a copy's switches): upgrading a share lock later would deadlock against another such batch.
     */
    lockMeta?: boolean;
    /**
     * More operations planned inside the transaction before any is applied, appended to `ops` (ADR-0071: the tasks a
     * Gantt move shifts are walked under the dependency lock, so the plan cannot go stale before it is written).
     */
    plan?: (client: pg.ClientBase) => Promise<readonly WriteOp[]>;
    /** Every check and write is made, then rolled back (ADR-0063: an import's dry run); `seq` is null. */
    dryRun?: boolean;
    /**
     * Updates written as the system after the batch's own operations, each journaled as written by `ruleId` (ADR-0087:
     * undoing fields only rules changed, without the undoer's permission checks).
     */
    systemOps?: ReadonlyArray<{ op: WriteOp; ruleId: number }>;
    /**
     * An undo's settle pass (ADR-0087): per record (`type:id`), the fields it reverts and the rules that wrote them,
     * which do not see those fields change; and `type:id:field` entries rules leave as they are.
     */
    automationHidden?: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<number>>>;
    automationKeep?: ReadonlySet<string>;
    /**
     * A dry run that goes on past a refused operation and returns every refusal in `refused` (ADR-0085): operations
     * run in savepoints, in chunks, and a refused chunk again one operation at a time (dependency loops checked in
     * each); then everything is rolled back.
     * Creates and updates only; `verify`, `extend` and `plan` are not run, nor the review note mirror.
     */
    collect?: boolean;
    /** Why the batch's events were written (ADR-0079), when it is not a plain change: `cost` for the cost follower (ADR-0088). */
    source?: string;
  } = {},
): Promise<WriteResult> {
  try {
    return await applyBatchOnce(pool, schema, actorId, given, access, options);
  } catch (e) {
    // Rules lock parents and children in different orders on different paths, so PostgreSQL may abort one of two
    // writes as a deadlock (ADR-0087). A batch without callbacks is run once more from the start.
    if ((e as { code?: string }).code !== "40P01" || options.verify || options.plan || options.extend) throw e;
    return applyBatchOnce(pool, schema, actorId, given, access, options);
  }
}

async function applyBatchOnce(
  pool: pg.Pool,
  schema: LoadedSchema,
  actorId: number | null,
  given: readonly WriteOp[],
  access: Access | undefined,
  options: Parameters<typeof applyBatch>[5] & {},
): Promise<WriteResult> {
  if (given.length === 0 && !options.systemOps?.length) return { seq: null, records: [] };
  const maxOps = options.maxOps ?? MAX_BATCH;
  if (given.length > maxOps) throw new WriteError(maxOps, `a batch holds at most ${maxOps} operations`);
  let ops = given;
  // Records the plan added: their changes were caused by the given operations (ADR-0079 `cascade`).
  const planned = new Set<string>();
  const timeZone = options.timeZone ?? "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new WriteError(0, `unknown time zone "${timeZone}"`);
  }
  const client = await pool.connect();
  const current = { index: 0 };
  try {
    await client.query("BEGIN");
    if (options.lockMeta) await client.query("SELECT 1 FROM meta_version FOR UPDATE");
    if (options.plan) {
      const more = await options.plan(client);
      if (more.length) ops = [...given, ...more];
      const own = new Set(given.map((op) => (op.op === "create" ? "" : `${op.type}:${op.id}`)));
      for (const op of more) if (op.op !== "create" && !own.has(`${op.type}:${op.id}`)) planned.add(`${op.type}:${op.id}`);
      if (ops.length > maxOps) throw new WriteError(maxOps, `a batch holds at most ${maxOps} operations`);
    }
    // The task model, read once for both, when an operation writes fields.
    const tasksModel = ops.some((op) => ((op.op === "create" || op.op === "update") && Object.keys(op.fields).length > 0) || op.op === "delete" || op.op === "restore")
      ? { model: await readTasksModel(client) }
      : undefined;
    // A parent's tasks go to the Trash with it and come back with it (ADR-0076).
    if (tasksModel) ops = await cascadeTrash(client, schema, ops, tasksModel);
    const withCascade = Math.max(maxOps, MAX_CASCADED_BATCH);
    if (ops.length > withCascade) throw new WriteError(maxOps, `a batch holds at most ${withCascade} operations, the records that go to the Trash with them included`);
    // A link removed from the dependency list takes its kind and lag along (ADR-0075).
    ops = await pruneLinkTerms(client, schema, ops, access, tasksModel);
    // A milestone keeps start equal to end, whatever wrote its dates (ADR-0075).
    ops = await alignMilestones(client, schema, ops, access, tasksModel);
    await lockMirroredReviews(client, ops);
    if (options.collect) {
      // Every refusal, not only the first (ADR-0085); nothing is kept and no event is appended.
      if (ops.length !== given.length) throw new Error("a batch that collects refusals takes creates and updates only");
      // A right missing for the whole type or field refuses the request itself (403), not each record.
      if (access) for (const [index, op] of ops.entries()) requestRights(access, op, index);
      const checked = await collectRefusals(client, schema, actorId, ops, access, timeZone);
      await client.query("ROLLBACK");
      return { seq: null, records: checked.results.map((r) => r.visible), refused: checked.refused, changed: checked.results.filter((r) => r.event).length };
    }
    const results = await applyOpsIn(client, schema, actorId, ops, access, { timeZone, current });
    // A task may not end up upstream of itself (ADR-0058), whatever path wrote its dependencies.
    const cycle = await dependencyCycle(client, schema, ops, results.map((r) => r.record.id));
    if (cycle) throw new WriteError(cycle.index, "these dependencies would make a cycle: a task would wait for itself", cycle.field, "cycle");
    const verified: NewEvent[] = [];
    if (options.verify) await options.verify(client, results.map((r) => r.record), verified);
    let allOps: readonly WriteOp[] = ops;
    let all = results;
    // Derived creates (templates) keep milestones on one date too (ADR-0075).
    const more = options.extend ? await alignMilestones(client, schema, await options.extend.plan(client, results), access, tasksModel) : [];
    if (more.length) {
      // Derived writes (ADR-0058: tasks of "apply on create" templates) commit with the batch, but when they are refused
      // the batch's own operations still go through, and the extension is told why.
      await client.query("SAVEPOINT batch_extension");
      try {
        const extra = await applyOpsIn(client, schema, actorId, more, access, { timeZone, current: { index: 0 } });
        const loop = await dependencyCycle(client, schema, more, extra.map((r) => r.record.id));
        if (loop) throw new WriteError(loop.index, "these dependencies would make a cycle: a task would wait for itself", loop.field, "cycle");
        await client.query("RELEASE SAVEPOINT batch_extension");
        allOps = [...ops, ...more];
        all = [...results, ...extra];
        options.extend!.applied?.(extra.length);
      } catch (e) {
        if (!(e instanceof WriteError) && !(e instanceof PermissionError)) throw e;
        await client.query("ROLLBACK TO SAVEPOINT batch_extension");
        options.extend!.failed?.(e);
      }
    }
    if (options.systemOps?.length) {
      const sysOps = options.systemOps.map((s) => s.op);
      const system = await applyOpsIn(client, schema, actorId, sysOps, undefined, { timeZone, current: { index: 0 } });
      const loop = await dependencyCycle(client, schema, sysOps, system.map((r) => r.record.id));
      if (loop) throw new WriteError(ops.length + loop.index, "these dependencies would make a cycle: a task would wait for itself", loop.field, "cycle");
      for (const [i, r] of system.entries()) if (r.event) r.event = { ...r.event, source: "automation", ruleId: options.systemOps[i]!.ruleId };
      allOps = [...allOps, ...options.systemOps.map((s) => s.op)];
      all = [...all, ...system];
    }
    // Automation rules (ADR-0087), only when a rule watches a type this batch changed.
    let automation: AutomationOutcome | null = null;
    if (schema.automation.rules.length && all.some((r) => r.event && schema.automation.watched.has(r.event.entityType))) {
      automation = await runAutomation(client, schema, actorId, all, {
        timeZone,
        ...(options.automationHidden ? { hidden: options.automationHidden } : {}),
        ...(options.automationKeep ? { keep: options.automationKeep } : {}),
        prepare: async (more) => alignMilestones(client, schema, await pruneLinkTerms(client, schema, more, undefined, tasksModel), undefined, tasksModel),
      });
      all = [...all, ...automation.results];
      // The writer gets their records as they are after the rules, so the next edit carries the right version.
      const finals = new Map(automation.results.map((r) => [`${r.record.type}:${r.record.id}`, r.record]));
      for (const r of results) {
        const final = finals.get(`${r.record.type}:${r.record.id}`);
        if (!final) continue;
        const view = access?.schema.types.get(final.type);
        r.visible = access ? (view ? strip(final, view) : r.visible) : final;
      }
    }
    const events = new EventBuffer();
    // A rule's change keeps its own source, also on a shifted task: Undo reverts it as the system (ADR-0087).
    for (const r of all) {
      if (!r.event) continue;
      const source = r.event.source ?? (planned.has(`${r.event.entityType}:${r.event.entityId}`) ? "cascade" : options.source);
      events.add(source ? { ...r.event, source } : r.event);
    }
    // Notes mirrored from a review send their state and replies back to it in this transaction (ADR-0042).
    await noteWriteHook(client, schema, access, actorId, allOps, all, events);
    const seq = await events.flush(client, actorId);
    if (automation?.runs.length) await logRuns(client, automation, seq?.first ?? null, actorId);
    // The hook's own events (settings, schema) are a journal transaction of their own, committed with the batch: an
    // Undo of the batch's records then is not refused for changes it cannot take back.
    if (verified.length) {
      const own = new EventBuffer();
      for (const e of verified) own.add(e);
      await own.flush(client, actorId);
    }
    const auto =
      automation && (automation.results.length || automation.failed.length)
        ? { automation: { changed: automation.results.length, failed: automation.failed.length, ...(!access || access.admin ? { errors: automation.failed } : {}) } }
        : {};
    if (options.dryRun) {
      await client.query("ROLLBACK");
      return { seq: null, records: results.map((r) => r.visible), ...auto };
    }
    await client.query("COMMIT");
    return { seq, records: results.map((r) => r.visible), ...auto };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    // A concurrent writer took the same unique value between our check and the insert (ADR-0019).
    const pgErr = e as { code?: string; constraint?: string };
    if (pgErr.code === "23505" && pgErr.constraint?.startsWith("uq_")) throw new WriteError(current.index, "this value is already used by another record", undefined, "unique");
    throw e;
  } finally {
    client.release();
  }
}

/** Appends the rules' runs to their log (ADR-0087); errors carry no transaction, their changes were rolled back. */
async function logRuns(client: pg.ClientBase, automation: AutomationOutcome, tx: number | null, actorId: number | null): Promise<void> {
  await client.query(
    `INSERT INTO automation_runs (rule_id, tx_seq, subject_type, subject_id, round, outcome, changes, actor_id, message)
     SELECT r.rule_id, CASE WHEN r.outcome = 'changed' THEN $2::bigint END, r.subject_type, r.subject_id, r.round, r.outcome, r.changes, $3, r.message
     FROM jsonb_to_recordset($1::jsonb) AS r(rule_id bigint, subject_type text, subject_id bigint, round int, outcome text, changes int, message text)`,
    [
      JSON.stringify(automation.runs.map((r) => ({ rule_id: r.ruleId, subject_type: r.subjectType, subject_id: r.subjectId, round: r.round, outcome: r.outcome, changes: r.changes, message: r.message }))),
      tx,
      actorId,
    ],
  );
}

/** The type's operation and the written fields must be allowed at all, whatever the record. */
function requestRights(access: Access, op: WriteOp, index: number): void {
  const permOp: Op = op.op === "create" ? "create" : op.op === "update" ? "edit" : "delete";
  if (access.rows(op.type, permOp) === "deny") throw new PermissionError(`operation ${index}: you may not ${permOp} ${op.type} records`);
  if (op.op !== "create" && op.op !== "update") return;
  for (const key of [...Object.keys(op.fields), ...Object.keys((op.op === "update" && op.compute) || {})]) {
    if (key !== "project" && access.schema.types.get(op.type)?.fields.has(key) && !access.canEditField(op.type, key)) throw new PermissionError(`operation ${index}: field "${key}" is not editable for you`);
  }
}

/** Operations run together before a refused chunk is run again one by one (ADR-0085, measured there). */
const COLLECT_CHUNK = 100;

/** Whether an error refuses one operation (and so is collected), rather than failing the whole batch. */
function isRefusal(e: unknown): e is WriteError | PermissionError | ConflictError {
  if (e instanceof WriteError || e instanceof PermissionError || e instanceof ConflictError) return true;
  const pgErr = e as { code?: string; constraint?: string };
  return pgErr?.code === "23505" && !!pgErr.constraint?.startsWith("uq_");
}

/** A refusal as a client shows it: a stable code, the field when known, the reason without the operation prefix. */
export function refusalOf(index: number, e: unknown): BatchRefusal {
  if (e instanceof WriteError) return { index, code: e.code, ...(e.field ? { field: e.field } : {}), message: e.message.replace(/^operation \d+(, field "[^"]*")?: /, "") };
  if (e instanceof PermissionError) {
    const field = /field "([^"]+)"/.exec(e.message)?.[1];
    return { index, code: "forbidden", ...(field ? { field } : {}), message: e.message.replace(/^operation \d+: /, "") };
  }
  if (e instanceof ConflictError) return e.current ? { index, code: "conflict", message: "the record changed meanwhile" } : { index, code: "not_found", message: "the record is not there or you may not see it" };
  return { index, code: "unique", message: "this value is already used by another record" };
}

/**
 * Runs the operations inside the caller's transaction, each chunk in a savepoint; a refused chunk is rolled back and
 * run again one operation at a time, so every refused operation is found and the accepted ones stay applied (a later
 * operation sees them, as in the real write). The dependency cycle check runs in each savepoint.
 */
async function collectRefusals(
  client: pg.ClientBase,
  schema: LoadedSchema,
  actorId: number | null,
  ops: readonly WriteOp[],
  access: Access | undefined,
  timeZone: string,
): Promise<{ results: OpResult[]; refused: BatchRefusal[] }> {
  const results: OpResult[] = [];
  const refused: BatchRefusal[] = [];
  /** Runs `slice` in a savepoint: its results, or the refusal (rolled back). */
  const attempt = async (slice: readonly WriteOp[]): Promise<OpResult[] | { error: unknown }> => {
    await client.query("SAVEPOINT collect_refusals");
    try {
      const r = await applyOpsIn(client, schema, actorId, slice, access, { timeZone });
      // A dependency loop is checked here, with what was accepted before: the operation closing a loop is refused and
      // rolled back, so the others go through together as the real write would take them.
      const cycle = await dependencyCycle(client, schema, slice, r.map((x) => x.record.id));
      if (cycle) throw new WriteError(cycle.index, "these dependencies would make a cycle: a task would wait for itself", cycle.field, "cycle");
      await client.query("RELEASE SAVEPOINT collect_refusals");
      return r;
    } catch (e) {
      if (!isRefusal(e)) throw e;
      await client.query("ROLLBACK TO SAVEPOINT collect_refusals");
      await client.query("RELEASE SAVEPOINT collect_refusals");
      return { error: e };
    }
  };
  for (let start = 0; start < ops.length; start += COLLECT_CHUNK) {
    const chunk = ops.slice(start, start + COLLECT_CHUNK);
    const all = await attempt(chunk);
    if (Array.isArray(all)) {
      results.push(...all);
      continue;
    }
    for (let i = 0; i < chunk.length; i++) {
      const one = chunk.length === 1 ? all : await attempt([chunk[i]!]);
      if (Array.isArray(one)) results.push(...one);
      else refused.push(refusalOf(start + i, one.error));
    }
  }
  // A record the reader sees but may not change is said so, not called missing (the write path cannot tell them apart).
  if (access) {
    for (const r of refused) {
      const op = ops[r.index]!;
      const type = schema.types.get(op.type);
      const seen = access.rows(op.type, "view");
      if (r.code !== "not_found" || op.op === "create" || !type || seen === "deny") continue;
      const visible = seen ? await rowMatchesRead(client, schema, type, op.id, seen) : ((await client.query(`SELECT 1 FROM "${type.table}" WHERE id = $1`, [op.id])).rowCount ?? 0) > 0;
      if (visible) Object.assign(r, { code: "forbidden", message: `you may not ${op.op === "update" ? "edit" : "change"} this record` });
    }
  }
  return { results, refused };
}

/**
 * More operations derived from a batch's results, written in the same transaction after them (ADR-0058). They run under
 * a savepoint: when they are refused (permissions, validation, a dependency cycle) only they are dropped.
 */
export interface BatchExtension {
  plan(client: pg.ClientBase, results: readonly OpResult[]): Promise<WriteOp[]>;
  applied?(count: number): void;
  failed?(error: WriteError | PermissionError): void;
}

/** One operation's outcome: the stored record, the copy the user may see, and its event (null: nothing changed). */
export interface OpResult {
  record: StoredRecord;
  visible: StoredRecord;
  before: StoredRecord | null;
  event: NewEvent | null;
}

/**
 * The operations of a batch inside a transaction the caller holds; no events are appended (the caller does, last).
 * Without an Access the operations are not checked: a derived write such as the review note mirror (ADR-0042).
 */
export async function applyOpsIn(
  client: pg.ClientBase,
  schema: LoadedSchema,
  actorId: number | null,
  ops: readonly WriteOp[],
  access: Access | undefined,
  options: { timeZone?: string; current?: { index: number } } = {},
): Promise<OpResult[]> {
  let me: Promise<EntityRef | null> | undefined;
  const batch: BatchContext = {
    now: Date.now(),
    timeZone: options.timeZone ?? "UTC",
    restores: new Set(ops.flatMap((op) => (op.op === "restore" ? [`${op.type}:${op.id}`] : []))),
    ...(access ? { access } : {}),
    me: () =>
      (me ??= access
        ? Promise.resolve(access.user.person)
        : actorId === null
          ? Promise.resolve(null)
          : client.query("SELECT person_type, person_id FROM users WHERE id = $1", [actorId]).then((r) => {
              const u = r.rows[0];
              return u?.person_type ? { type: u.person_type as string, id: Number(u.person_id) } : null;
            })),
  };
  const current = options.current ?? { index: 0 };
  // Holding meta_version FOR SHARE blocks metadata changes until commit, so storage cannot move under this batch.
  const v = await client.query("SELECT version FROM meta_version FOR SHARE");
  if (Number(v.rows[0].version) !== schema.version) throw new StaleSchemaError("schema changed; reload and retry");

  const refs = new Map<string, EntityRef>();
  const results: OpResult[] = [];
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]!;
    current.index = index;
    // Updates of one type in a row are written with one statement (ADR-0071: a Gantt move with many dependents).
    const run = updateRun(schema, ops, index, access);
    if (run > 1) {
      results.push(...(await applyUpdateRun(client, schema, actorId, ops, index, run, access, refs, current)));
      index += run - 1;
      continue;
    }
    const type = schema.types.get(op.type);
    if (!type) throw new WriteError(index, `unknown entity type "${op.type}"`);
    if (!access) {
      const result = await applyOne(client, schema, type, actorId, op, index, refs, batch);
      results.push({ ...result, visible: result.record });
      continue;
    }
    const view = access.schema.types.get(op.type);
    if (!view) throw new WriteError(index, `unknown entity type "${op.type}"`);
    const permOp: Op = op.op === "create" ? "create" : op.op === "update" ? "edit" : "delete";
    const allowed = access.rows(type.key, permOp);
    if (allowed === "deny") throw new PermissionError(`operation ${index}: you may not ${permOp} ${type.key} records`);
    if (op.op === "create" || op.op === "update") {
      for (const key of [...Object.keys(op.fields), ...Object.keys((op.op === "update" && op.compute) || {})]) {
        if (key === "project") continue;
        if (!view.fields.has(key)) throw new WriteError(index, `unknown field on "${type.key}"`, key);
        if (!access.canEditField(type.key, key)) throw new PermissionError(`operation ${index}: field "${key}" is not editable for you`);
      }
    }
    if (op.op !== "create") {
      const seen = access.rows(type.key, "view");
      const visibleAndAllowed = await rowMatches(client, schema, type, op.id, [seen === "deny" ? FALSE : seen, allowed], op.op === "update" ? "NO KEY UPDATE" : "UPDATE");
      if (!visibleAndAllowed) throw new ConflictError(index, null);
    }
    let result: Awaited<ReturnType<typeof applyOne>>;
    try {
      result = await applyOne(client, schema, type, actorId, op, index, refs, batch, access.admin);
    } catch (e) {
      if (e instanceof ConflictError && e.current) throw new ConflictError(index, strip(e.current, view));
      throw e;
    }
    if ((op.op === "create" || op.op === "update") && !(await rowMatches(client, schema, type, result.record.id, [allowed], "NO KEY UPDATE"))) {
      throw new PermissionError(`operation ${index}: the result is outside what you may ${permOp}`);
    }
    results.push({ ...result, visible: strip(result.record, view) });
  }
  return results;
}

const FALSE = { kind: "or", children: [] } as const;

/**
 * How many operations from `start` can be written as one multi-row update: plain updates of one type, each record
 * once, that keep their project and write no unique field. The user's row conditions must read only the record itself
 * (no link paths, no query fields), and so must not depend on what another update of the run writes. Each operation
 * then gets the checks applyOne makes; only the reads, locks and writes are shared.
 */
function updateRun(schema: LoadedSchema, ops: readonly WriteOp[], start: number, access: Access | undefined): number {
  const first = ops[start]!;
  if (first.op !== "update") return 0;
  const type = schema.types.get(first.type);
  if (!type) return 0;
  if (access) {
    for (const op of ["view", "edit"] as const) {
      const rows = access.rows(type.key, op);
      if (rows !== null && rows !== "deny" && !readsOnlyItself(schema, type.key, rows)) return 0;
    }
  }
  const ids = new Set<number>();
  let n = 0;
  for (let i = start; i < ops.length && n < MAX_BATCH; i++, n++) {
    const op = ops[i]!;
    if (op.op !== "update" || op.type !== first.type || "project" in op.fields || ids.has(op.id)) break;
    if ([...Object.keys(op.fields), ...Object.keys(op.compute ?? {})].some((k) => type.fields.get(k)?.unique)) break;
    ids.add(op.id);
  }
  return n;
}

/** Whether a row condition reads only fields stored on the record itself. */
function readsOnlyItself(schema: LoadedSchema, typeKey: string, f: ResolvedFilter): boolean {
  if (f.kind === "and" || f.kind === "or") return f.children.every((c) => readsOnlyItself(schema, typeKey, c));
  if (f.kind === "not") return readsOnlyItself(schema, typeKey, f.child);
  if (f.kind === "related") return false;
  return f.steps.length === 0 && schema.types.get(typeKey)?.fields.get(f.field.key)?.def.computed !== true;
}

/** Why a computed field cannot be written (ADR-0070, ADR-0093). */
function computedRefusal(f: FieldMeta): string {
  return f.storage.kind === "formula" ? "a formula field is computed from its formula and cannot be written" : "a query field is computed from linked records and cannot be written";
}

/** A run of updates found by updateRun, applied with one locking read, one write and one check after. */
async function applyUpdateRun(
  c: pg.ClientBase,
  schema: LoadedSchema,
  actorId: number | null,
  ops: readonly WriteOp[],
  start: number,
  count: number,
  access: Access | undefined,
  refs: Map<string, EntityRef>,
  current: { index: number },
): Promise<OpResult[]> {
  const run = ops.slice(start, start + count) as Array<Extract<WriteOp, { op: "update" }>>;
  const type = schema.types.get(run[0]!.type)!;
  const view = access?.schema.types.get(type.key);
  const allowed = access ? access.rows(type.key, "edit") : null;
  if (access) {
    if (!view) throw new WriteError(start, `unknown entity type "${type.key}"`);
    if (allowed === "deny") throw new PermissionError(`operation ${start}: you may not edit ${type.key} records`);
    run.forEach((op, i) => {
      for (const key of [...Object.keys(op.fields), ...Object.keys(op.compute ?? {})]) {
        if (!view.fields.has(key)) throw new WriteError(start + i, `unknown field on "${type.key}"`, key);
        if (!access.canEditField(type.key, key)) throw new PermissionError(`operation ${start + i}: field "${key}" is not editable for you`);
      }
    });
  }
  // The records the user may see and edit, locked in id order (so two such batches cannot deadlock).
  const seen = access ? access.rows(type.key, "view") : null;
  const conditions = access ? [seen === "deny" ? FALSE : seen, allowed as ResolvedFilter | null] : [];
  const where = (offset: number) => {
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const cond of conditions) {
      if (!cond) continue;
      const compiled = compileFilter(cond, schema.storage, { alias: "t", entityType: type.key, paramOffset: offset + params.length });
      parts.push(`AND ${compiled.sql}`);
      params.push(...compiled.params);
    }
    return { sql: parts.join(" "), params };
  };
  const ids = run.map((op) => op.id);
  const w = where(1);
  const locked = await c.query(`SELECT ${selectColumns(type, "t")} FROM "${type.table}" t WHERE t.id = ANY($1::bigint[]) ${w.sql} ORDER BY t.id FOR NO KEY UPDATE`, [ids, ...w.params]);
  const befores = new Map<number, StoredRecord>(locked.rows.map((row) => [Number(row.id), rowToRecord(type, row)]));

  const out: OpResult[] = [];
  const pending: Array<{ index: number; before: StoredRecord; changed: Record<string, unknown>; changes: Record<string, unknown> }> = [];
  for (const [i, op] of run.entries()) {
    const index = start + i;
    current.index = index;
    const before = befores.get(op.id);
    if (!before) throw new ConflictError(index, null);
    if (op.version !== undefined && before.version !== op.version) throw new ConflictError(index, view ? strip(before, view) : before);
    if (before.deleted) throw new WriteError(index, "record is deleted; restore it first", undefined, "deleted");
    const projectId = before.projectId;
    for (const key of Object.keys(op.compute ?? {})) {
      if (projectId !== null && type.fields.has(key) && !schema.fieldEnabledIn(projectId, type.key, key)) throw new WriteError(index, `not used in project ${projectId}`, key, "not_in_project");
    }
    const input = op.compute ? { ...op.fields, ...computeFields(type, before.fields, op.fields, op.compute, index) } : op.fields;
    const values = await prepareFields(c, schema, type, input, index, refs, "update", { id: actorId, admin: access ? access.admin : true }, before.fields, projectId);
    const changed: Record<string, unknown> = {};
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) {
      if (canonical(before.fields[key] ?? null) === canonical(value)) continue;
      changed[key] = value;
      changes[key] = [before.fields[key] ?? null, value];
    }
    if (Object.keys(changes).length === 0) {
      out.push({ record: before, visible: view ? strip(before, view) : before, before, event: null });
      continue;
    }
    pending.push({ index, before, changed, changes });
    out.push(null as unknown as OpResult);
  }
  if (!pending.length) return out;

  // One statement for every changed record. A row sets only the columns it changes: the others keep the stored value.
  const names = new Set<string>();
  const rows = pending.map((p) => {
    const r: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(p.changed)) {
      const f = type.fields.get(key)!;
      if (f.storage.kind !== "column") continue;
      if (f.def.type === "entity") {
        const ref = value as EntityRef | null;
        r[f.storage.column] = ref?.id ?? null;
        if (f.storage.typeColumn) r[f.storage.typeColumn] = ref?.type ?? null;
      } else r[f.storage.column] = value;
    }
    for (const n of Object.keys(r)) names.add(n);
    const json = jsonPart(type, p.changed);
    const removed = Object.keys(json).filter((k) => json[k] === null);
    for (const k of removed) delete json[k];
    return { _id: p.before.id, _j: json, _rm: removed, _r: r };
  });
  const sets = [...names].map((n) => `, "${n}" = CASE WHEN x._set ? '${n}' THEN (x._r)."${n}" ELSE t."${n}" END`).join("");
  const res = await c.query(
    `UPDATE "${type.table}" t SET data = (t.data || x._j) - x._rm, version = t.version + 1, updated_at = now(), updated_by = $2${sets}
     FROM (SELECT v._id, v._j, v._rm, v._r AS _set, jsonb_populate_record(NULL::"${type.table}", v._r) AS _r
           FROM jsonb_to_recordset($1::jsonb) AS v(_id bigint, _j jsonb, _rm text[], _r jsonb)) x
     WHERE t.id = x._id RETURNING ${selectColumns(type, "t")}`,
    [JSON.stringify(rows), actorId],
  );
  const written = new Map<number, StoredRecord>(res.rows.map((row) => [Number(row.id), rowToRecord(type, row)]));
  if (access && allowed) {
    // The result must still be inside what the user may edit, as applyOne checks each record.
    const after = compileFilter(allowed as ResolvedFilter, schema.storage, { alias: "t", entityType: type.key, paramOffset: 1 });
    const inside = await c.query(`SELECT t.id FROM "${type.table}" t WHERE t.id = ANY($1::bigint[]) AND ${after.sql}`, [pending.map((p) => p.before.id), ...after.params]);
    const ok = new Set(inside.rows.map((row) => Number(row.id)));
    const bad = pending.find((p) => !ok.has(p.before.id));
    if (bad) throw new PermissionError(`operation ${bad.index}: the result is outside what you may edit`);
  }
  for (const p of pending) {
    const record = written.get(p.before.id)!;
    out[p.index - start] = { record, visible: view ? strip(record, view) : record, before: p.before, event: { entityType: type.key, entityId: record.id, op: "update", projectId: p.before.projectId, changes: p.changes } };
  }
  return out;
}

/** Whether a record satisfies all given row conditions (null = no condition). Locks the row for the transaction. */
async function rowMatches(
  c: pg.ClientBase,
  schema: LoadedSchema,
  type: EntityTypeMeta,
  id: number,
  conditions: ReadonlyArray<ResolvedFilter | null>,
  lock: "UPDATE" | "NO KEY UPDATE",
): Promise<boolean> {
  const parts: string[] = [];
  const params: unknown[] = [id];
  for (const cond of conditions) {
    if (!cond) continue;
    const compiled = compileFilter(cond, schema.storage, { alias: "t", entityType: type.key, paramOffset: params.length });
    parts.push(compiled.sql);
    params.push(...compiled.params);
  }
  const r = await c.query(`SELECT 1 FROM "${type.table}" t WHERE t.id = $1 ${parts.map((p) => `AND ${p}`).join(" ")} FOR ${lock}`, params);
  return r.rowCount === 1;
}

/** Drops fields the user may not see. */
function strip(record: StoredRecord, view: EntityTypeMeta): StoredRecord {
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(record.fields)) if (view.fields.has(key)) fields[key] = record.fields[key];
  return { ...record, fields };
}

async function applyOne(
  c: pg.ClientBase,
  schema: LoadedSchema,
  type: EntityTypeMeta,
  actorId: number | null,
  op: WriteOp,
  index: number,
  refs: Map<string, EntityRef>,
  batch: BatchContext,
  admin = true,
): Promise<{ record: StoredRecord; before: StoredRecord | null; event: NewEvent | null }> {
  const table = `"${type.table}"`;
  const cols = selectColumns(type);

  if (op.op === "create") {
    // The project first: it decides which fields the record may have and which defaults apply (ADR-0031).
    const projectId = await projectOf(c, type, op.fields, index, refs, true);
    if (projectId !== null && !schema.enabledIn(projectId, type.key)) throw new WriteError(index, `"${type.key}" is not enabled in project ${projectId}`);
    const values = await prepareFields(c, schema, type, op.fields, index, refs, "create", { id: actorId, admin }, {}, projectId, batch);
    await checkUnique(c, schema, type, values, projectId, null, index);
    const { names, params } = toColumns(type, values);
    const allNames = ["project_id", "created_by", "updated_by", "data", ...names];
    const json = Object.fromEntries(Object.entries(jsonPart(type, values)).filter(([, v]) => v !== null));
    const allParams = [projectId, actorId, actorId, JSON.stringify(json), ...params];
    const res = await c.query(
      `INSERT INTO ${table} (${allNames.map((n) => `"${n}"`).join(", ")}) VALUES (${allParams.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING ${cols}`,
      allParams,
    );
    const record = rowToRecord(type, res.rows[0]);
    if (op.ref) {
      if (refs.has(op.ref)) throw new WriteError(index, `ref "${op.ref}" is used twice`);
      refs.set(op.ref, { type: type.key, id: record.id });
    }
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) if (!isEmptyFieldValue(value)) changes[key] = [null, value];
    if (projectId !== null) changes.project = [null, { type: PROJECT_TYPE, id: projectId }];
    return { record, before: null, event: { entityType: type.key, entityId: record.id, op: "create", projectId, changes } };
  }

  // An edit does not wait for links being made to the record; a move to the Trash and a restore do (ADR-0076).
  const current = await c.query(`SELECT ${cols} FROM ${table} WHERE id = $1 FOR ${op.op === "update" ? "NO KEY UPDATE" : "UPDATE"}`, [op.id]);
  const before = current.rowCount ? rowToRecord(type, current.rows[0]) : null;
  if (!before || (op.version !== undefined && before.version !== op.version)) throw new ConflictError(index, before);

  if (op.op === "delete" || op.op === "restore") {
    const deleting = op.op === "delete";
    if (before.deleted === deleting) throw new WriteError(index, deleting ? "record is already deleted" : "record is not deleted");
    if (!deleting) await checkParentRestored(c, schema, table, op.id, index, batch);
    // Who moved it to the Trash, and the record it went with (ADR-0076); a restore clears both.
    const res = await c.query(
      `UPDATE ${table} SET deleted_at = ${deleting ? "now()" : "NULL"}, deleted_by = ${deleting ? "$2" : "NULL"}, deleted_via = $3,
       version = version + 1, updated_at = now(), updated_by = $2
       WHERE id = $1 RETURNING ${cols}`,
      [op.id, actorId, deleting ? cascadeVia(op) : null],
    );
    return { record: rowToRecord(type, res.rows[0]), before, event: { entityType: type.key, entityId: op.id, op: op.op, projectId: before.projectId, changes: {} } };
  }

  if (before.deleted) throw new WriteError(index, "record is deleted; restore it first", undefined, "deleted");
  // Fields are checked against the project the record is in after this change (ADR-0031), computed ones included:
  // a computed change on an empty value writes nothing, but is refused all the same.
  const projectId = "project" in op.fields ? await projectOf(c, type, op.fields, index, refs, false) : before.projectId;
  for (const key of Object.keys(op.compute ?? {})) {
    if (projectId !== null && type.fields.has(key) && !schema.fieldEnabledIn(projectId, type.key, key)) throw new WriteError(index, `not used in project ${projectId}`, key, "not_in_project");
  }
  const input = op.compute ? { ...op.fields, ...computeFields(type, before.fields, op.fields, op.compute, index) } : op.fields;
  const values = await prepareFields(c, schema, type, input, index, refs, "update", { id: actorId, admin }, before.fields, projectId);
  const changed: Record<string, unknown> = {};
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (canonical(before.fields[key] ?? null) === canonical(value)) continue;
    changed[key] = value;
    changes[key] = [before.fields[key] ?? null, value];
  }
  if ("project" in op.fields) {
    if (projectId !== null && projectId !== before.projectId && !schema.enabledIn(projectId, type.key)) throw new WriteError(index, `"${type.key}" is not enabled in project ${projectId}`);
    if (projectId !== before.projectId) changes.project = [{ type: PROJECT_TYPE, id: before.projectId }, { type: PROJECT_TYPE, id: projectId }];
  }
  if (Object.keys(changes).length === 0) return { record: before, before, event: null };
  // Unique values are checked for changed fields, and for all of them when the record moves to another project.
  await checkUnique(c, schema, type, projectId !== before.projectId ? { ...before.fields, ...changed } : changed, projectId, op.id, index);

  const { names, params } = toColumns(type, changed);
  const json = jsonPart(type, changed);
  const removed = Object.keys(json).filter((k) => json[k] === null);
  for (const k of removed) delete json[k];
  const sets = names.map((n, i) => `"${n}" = $${i + 5}`);
  const res = await c.query(
    `UPDATE ${table} SET data = (data || $2::jsonb) - $3::text[], project_id = $4, version = version + 1, updated_at = now(), updated_by = $${names.length + 5}
     ${sets.length ? `, ${sets.join(", ")}` : ""} WHERE id = $1 RETURNING ${cols}`,
    [op.id, JSON.stringify(json), removed, projectId, ...params, actorId],
  );
  return { record: rowToRecord(type, res.rows[0]), before, event: { entityType: type.key, entityId: op.id, op: "update", projectId, changes } };
}

/**
 * A record that went to the Trash with another comes back only with it (ADR-0076): refused while that record stays in
 * the Trash, unless this batch restores it too. The error names it only when the writer may see it.
 */
async function checkParentRestored(c: pg.ClientBase, schema: LoadedSchema, table: string, id: number, index: number, batch: BatchContext): Promise<void> {
  const via = (await c.query(`SELECT deleted_via FROM ${table} WHERE id = $1`, [id])).rows[0]?.deleted_via as string | null | undefined;
  if (!via || batch.restores.has(via)) return;
  const at = via.lastIndexOf(":");
  const parent = schema.types.get(via.slice(0, at));
  const parentId = Number(via.slice(at + 1));
  if (!parent || !Number.isSafeInteger(parentId)) return;
  const r = await c.query(`SELECT deleted_at IS NOT NULL AS trashed FROM "${parent.table}" WHERE id = $1`, [parentId]);
  if (!r.rows[0]?.trashed) return;
  const seen = batch.access ? batch.access.rows(parent.key, "view") : null;
  const visible = seen === null || (seen !== "deny" && (await rowMatchesRead(c, schema, parent, parentId, seen)));
  throw new WriteError(index, visible ? `this record went to the Trash with ${parent.key} ${parentId}; restore ${parent.key} ${parentId} first` : "this record went to the Trash with another record; restore that one first");
}

async function rowMatchesRead(c: pg.ClientBase, schema: LoadedSchema, type: EntityTypeMeta, id: number, cond: ResolvedFilter): Promise<boolean> {
  const compiled = compileFilter(cond, schema.storage, { alias: "t", entityType: type.key, paramOffset: 1 });
  return ((await c.query(`SELECT 1 FROM "${type.table}" t WHERE t.id = $1 AND ${compiled.sql}`, [id, ...compiled.params])).rowCount ?? 0) > 0;
}

const DAY_MS = 86_400_000;

/** New values for `compute` changes, from the record's current values (validated afterwards like any value). */
function computeFields(type: EntityTypeMeta, current: Record<string, unknown>, fields: Record<string, unknown>, compute: Record<string, FieldChange>, index: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, change] of Object.entries(compute)) {
    const f = type.fields.get(key);
    if (!f) throw new WriteError(index, `unknown field on "${type.key}"`, key);
    if (f.def.computed) throw new WriteError(index, computedRefusal(f), key);
    if (key in fields) throw new WriteError(index, "a field is either set or computed, not both", key);
    const value = current[key] ?? null;
    if ("add" in change) {
      if (Object.keys(change).length !== 1) throw new WriteError(index, "add takes no other keys", key);
      if (typeof change.add !== "number" || !Number.isFinite(change.add)) throw new WriteError(index, "add takes a number", key);
      if (value === null) continue;
      if (NUMBER_TYPES.has(f.def.type)) {
        if (f.def.type === "timecode" && !Number.isInteger(change.add)) throw new WriteError(index, "timecodes move by whole frames", key);
        out[key] = (value as number) + change.add;
      }
      else if (f.def.type === "date") {
        if (!Number.isInteger(change.add)) throw new WriteError(index, "dates move by whole days", key);
        out[key] = new Date(Date.parse(`${value as string}T00:00:00Z`) + change.add * DAY_MS).toISOString().slice(0, 10);
      } else throw new WriteError(index, `add works on number, percent, duration, currency, timecode, and date fields, not ${f.def.type}`, key);
    } else if ("append" in change || "remove" in change || "move" in change) {
      if (!LIST_TYPES.has(f.def.type)) throw new WriteError(index, `append, remove and move work on list fields (multi_entity, tags, multi_enum), not ${f.def.type}`, key);
      const items = "append" in change ? change.append : "move" in change ? change.move : change.remove;
      if (!Array.isArray(items)) throw new WriteError(index, "append, remove and move take a list", key);
      const keys = Object.keys(change);
      const extra = keys.filter((k) => k !== "append" && k !== "remove" && k !== "move" && k !== "before");
      if (extra.length || keys.length - ("before" in change ? 1 : 0) !== 1 || ("remove" in change && "before" in change))
        throw new WriteError(index, "a computed list change is { append, before? }, { remove }, or { move, before? }", key);
      // multi_enum values are kept in the field's order of choices, so they have no order of their own to change.
      if (f.def.type === "multi_enum" && ("move" in change || "before" in change)) throw new WriteError(index, "multi_enum values keep the field's order of choices: move and before do not apply", key);
      // Items are compared in their stored form (links as { type, id }, tags trimmed). A moved item or `before` that is
      // not a valid item is refused; appended ones are checked with the whole value below, removed ones only compared.
      const item = (x: unknown, strict: boolean) => {
        const r = normalizeFieldValue(f.def, [x]);
        if (r.ok && Array.isArray(r.value) && r.value.length === 1) return r.value[0];
        if (strict) throw new WriteError(index, `not a valid item: ${r.ok ? "empty" : r.message}`, key);
        return x;
      };
      const strict = "move" in change;
      const norm = { ...change, [Object.keys(change).find((k) => k !== "before")!]: items.map((x) => item(x, strict)) } as Parameters<typeof listChange>[1];
      if ("before" in change && change.before !== null && change.before !== undefined) norm.before = item(change.before, true);
      out[key] = listChange(Array.isArray(value) ? value : [], norm);
    } else throw new WriteError(index, "a computed change is { add }, { append }, { remove }, or { move }", key);
  }
  return out;
}

/**
 * A list after `append`, `remove` or `move` (ADR-0043). Items compare by value (links by type and id). Appended items
 * already in the list stay where they are; moved items not in the list are ignored. `before` names an item of the
 * list; when it is missing (or is itself moved), the items go to the end.
 */
export function listChange(list: readonly unknown[], change: { append?: unknown[]; remove?: unknown[]; move?: unknown[]; before?: unknown }): unknown[] {
  const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
  const has = (xs: readonly unknown[], x: unknown) => xs.some((y) => same(x, y));
  const unique = (xs: readonly unknown[]) => xs.filter((x, i) => xs.findIndex((z) => same(x, z)) === i);
  if (change.remove) return list.filter((y) => !has(change.remove!, y));
  const placed = change.append ? unique(change.append).filter((x) => !has(list, x)) : unique(change.move ?? []).filter((x) => has(list, x));
  const rest = change.move ? list.filter((y) => !has(placed, y)) : [...list];
  const at = change.before === undefined || change.before === null ? -1 : rest.findIndex((y) => same(y, change.before));
  return at < 0 ? [...rest, ...placed] : [...rest.slice(0, at), ...placed, ...rest.slice(at)];
}

/**
 * Refuses a value a unique field already holds on another live record (in the same project for project-scoped
 * types). A partial unique index backs this up against concurrent writers (ADR-0019).
 */
async function checkUnique(c: pg.ClientBase, schema: LoadedSchema, type: EntityTypeMeta, values: Record<string, unknown>, projectId: number | null, id: number | null, index: number): Promise<void> {
  for (const [key, value] of Object.entries(values)) {
    const f = type.fields.get(key);
    if (!f?.unique || value === null || value === undefined) continue;
    const { expr, cast } = fieldValueExpr(schema.storage, "t", type.key, f.def);
    const params: unknown[] = [value];
    let sql = `SELECT 1 FROM "${type.table}" t WHERE t.deleted_at IS NULL AND ${expr} = $1::${cast}`;
    if (id !== null) sql += ` AND t.id <> ${Number(id)}`;
    if (type.projectScoped) {
      params.push(projectId);
      sql += ` AND t.project_id = $2`;
    }
    if ((await c.query(`${sql} LIMIT 1`, params)).rowCount) throw new WriteError(index, `"${String(value)}" is already used by another ${type.label}`, key, "unique");
  }
}

/**
 * Validates and normalizes field values; resolves batch refs; checks required fields and link targets. Fields that
 * are switched off in the record's project are refused and get no default (ADR-0031).
 */
async function prepareFields(
  c: pg.ClientBase,
  schema: LoadedSchema,
  type: EntityTypeMeta,
  input: Record<string, unknown>,
  index: number,
  refs: Map<string, EntityRef>,
  mode: "create" | "update",
  actor: { id: number | null; admin: boolean },
  current: Record<string, unknown>,
  projectId: number | null,
  batch?: BatchContext,
): Promise<Record<string, unknown>> {
  const used = (key: string) => projectId === null || schema.fieldEnabledIn(projectId, type.key, key);
  const out: Record<string, unknown> = {};
  const links = new Map<string, Set<number>>();
  for (const [key, raw] of Object.entries(input)) {
    if (key === "project") continue;
    const f = type.fields.get(key);
    if (!f) throw new WriteError(index, `unknown field on "${type.key}"`, key);
    if (f.builtin) throw new WriteError(index, "built-in fields cannot be written", key);
    if (f.def.computed) throw new WriteError(index, computedRefusal(f), key);
    if (!used(key)) throw new WriteError(index, `not used in project ${projectId}`, key, "not_in_project");
    const resolved = resolveRefs(raw, refs, index, key, f.def.type === "link_terms");
    const r = normalizeFieldValue(f.def, resolved);
    if (!r.ok) throw new WriteError(index, r.message, key);
    if (f.required && isEmptyFieldValue(r.value)) throw new WriteError(index, "a value is required", key, "required");
    out[key] = FILE_TYPES.has(f.def.type) && r.value !== null ? await fileValue(c, (r.value as { id: number }).id, actor, current[key], index, key, f.def.type === "image") : r.value;
    const list = Array.isArray(r.value) ? r.value : [r.value];
    for (const item of list) if (isEntityRef(item)) links.set(item.type, (links.get(item.type) ?? new Set()).add(item.id));
  }
  if (mode === "create") {
    // Fields the operation does not name get their default (ADR-0030); an explicit null was kept above.
    for (const f of type.fields.values()) {
      if (f.builtin || f.def.computed || f.def.key in out || !used(f.def.key)) continue;
      const stored = f.settings.default;
      if (stored !== undefined && batch) {
        const context = { now: batch.now, timeZone: batch.timeZone, me: dynamicDefault(stored) === "me" ? await batch.me() : null };
        const value = await liveLinks(c, schema, resolveFieldDefault(f.def, stored, context));
        if (value !== undefined) {
          out[f.def.key] = value;
          continue;
        }
      }
      const r = normalizeFieldValue(f.def, undefined);
      if (f.required) throw new WriteError(index, "a value is required", f.def.key, "required");
      if (r.ok && !isEmptyFieldValue(r.value)) out[f.def.key] = r.value;
    }
  }
  for (const [target, ids] of links) {
    const t = schema.types.get(target);
    if (!t) throw new WriteError(index, `unknown link target "${target}"`);
    // A key share lock until commit: a move to the Trash of a linked record waits for this write, and sees its links
    // (a shot's new task goes with the shot); a link to a record trashed meanwhile is refused (ADR-0076).
    const found = await c.query(`SELECT id FROM "${t.table}" WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY id FOR KEY SHARE`, [[...ids]]);
    if (found.rowCount !== ids.size) {
      const have = new Set(found.rows.map((r) => r.id as number));
      throw new WriteError(index, `linked ${target} ${[...ids].filter((id) => !have.has(id)).join(", ")} does not exist`);
    }
  }
  return out;
}

/**
 * A default's value with links to deleted records dropped, so a default whose record was deleted gives no value
 * instead of failing every create (ADR-0030). Undefined when nothing is left.
 */
async function liveLinks(c: pg.ClientBase, schema: LoadedSchema, value: unknown): Promise<unknown> {
  const refs = (Array.isArray(value) ? value : [value]).filter(isEntityRef);
  if (refs.length === 0) return value;
  const live: EntityRef[] = [];
  for (const ref of refs) {
    const t = schema.types.get(ref.type);
    if (t && (await c.query(`SELECT 1 FROM "${t.table}" WHERE id = $1 AND deleted_at IS NULL`, [ref.id])).rowCount) live.push(ref);
  }
  if (live.length === 0) return undefined;
  return Array.isArray(value) ? live : live[0];
}

/**
 * The stored form of a file field: { id, name, size, mime }. A file can be attached by the person who uploaded it
 * or an administrator; a value that is already on the record can be kept by anyone allowed to edit it (ADR-0013).
 */
async function fileValue(c: pg.ClientBase, id: number, actor: { id: number | null; admin: boolean }, current: unknown, index: number, key: string, imageOnly = false) {
  // Held until commit: the file cleanup (ADR-0081) locks the row FOR UPDATE, so it waits for this write and then sees it.
  const r = await c.query("SELECT id, name, size, mime, uploaded_by FROM files WHERE id = $1 FOR KEY SHARE", [id]);
  const f = r.rows[0];
  if (!f) throw new WriteError(index, `file ${id} does not exist`, key);
  const unchanged = typeof current === "object" && current !== null && (current as { id?: unknown }).id === id;
  if (!actor.admin && !unchanged && f.uploaded_by !== actor.id) throw new PermissionError(`operation ${index}: file ${id} was uploaded by someone else`);
  if (imageOnly && !unchanged && !String(f.mime).startsWith("image/")) throw new WriteError(index, `file ${id} is not an image`, key);
  return { id: Number(f.id), name: f.name, size: Number(f.size), mime: f.mime };
}

async function projectOf(
  c: pg.ClientBase,
  type: EntityTypeMeta,
  input: Record<string, unknown>,
  index: number,
  refs: Map<string, EntityRef>,
  creating: boolean,
): Promise<number | null> {
  const raw = resolveRefs(input.project, refs, index, "project");
  if (!type.projectScoped) {
    if (raw !== undefined) throw new WriteError(index, `"${type.key}" is not project-scoped`, "project");
    return null;
  }
  if (raw === undefined && creating) throw new WriteError(index, "a project is required", "project");
  if (!isEntityRef(raw) || raw.type !== PROJECT_TYPE) throw new WriteError(index, "expected { type: \"project\", id }", "project");
  const found = await c.query(`SELECT 1 FROM "e_${PROJECT_TYPE}" WHERE id = $1 AND deleted_at IS NULL`, [raw.id]);
  if (!found.rowCount) throw new WriteError(index, `project ${raw.id} does not exist`, "project");
  return raw.id;
}

/**
 * Replaces `{ ref }` with the record an earlier create of the batch named. In a `link_terms` value an entry
 * `{ ref, kind, lag }` becomes `{ id, kind, lag }` (ADR-0086: a copied task's terms name its copied upstream tasks).
 */
function resolveRefs(value: unknown, refs: Map<string, EntityRef>, index: number, field: string, terms = false): unknown {
  const one = (v: unknown): unknown => {
    if (v && typeof v === "object" && !Array.isArray(v) && "ref" in v) {
      const { ref, ...rest } = v as { ref: unknown };
      const r = refs.get(String(ref));
      if (!r) throw new WriteError(index, `unknown ref "${String(ref)}"`, field);
      return terms ? { id: r.id, ...rest } : r;
    }
    return v;
  };
  return Array.isArray(value) ? value.map(one) : one(value);
}

function toColumns(type: EntityTypeMeta, values: Record<string, unknown>): { names: string[]; params: unknown[] } {
  const names: string[] = [];
  const params: unknown[] = [];
  for (const [key, value] of Object.entries(values)) {
    const f = type.fields.get(key)!;
    if (f.storage.kind !== "column") continue;
    if (f.def.type === "entity") {
      const ref = value as EntityRef | null;
      names.push(f.storage.column);
      params.push(ref?.id ?? null);
      if (f.storage.typeColumn) {
        names.push(f.storage.typeColumn);
        params.push(ref?.type ?? null);
      }
    } else {
      names.push(f.storage.column);
      params.push(LIST_TYPES.has(f.def.type) ? (value === null ? null : JSON.stringify(value)) : value);
    }
  }
  return { names, params };
}

function jsonPart(type: EntityTypeMeta, values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) if (type.fields.get(key)!.storage.kind === "json") out[key] = value;
  return out;
}
