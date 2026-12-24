// Bulk edits and undo (ADR-0017): one change applied to many records in one transaction, and undoing a
// whole transaction from the journal.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { PermissionError } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { PROJECT_TYPE } from "../meta/meta.ts";
import { queryIds, queryRecords } from "./query.ts";
import { canonical } from "./records.ts";
import { applyBatch, MAX_CASCADED_BATCH, type FieldChange, type RefusalCode, type WriteOp, type WriteResult } from "./write.ts";

export const MAX_BULK = 5000;
/** Refusals a dry run describes (ADR-0085); `refusedTotal` counts all of them. */
export const MAX_REFUSALS_SHOWN = 500;

export class BulkError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export interface BulkInput {
  type: string;
  /** The selected records, or a filter that selects them (as the user sees them). */
  ids?: number[];
  filter?: unknown;
  /** Values set on every record. */
  set?: Record<string, unknown>;
  /** Changes computed from each record's current value (shift numbers and dates, add or remove list items). */
  compute?: Record<string, FieldChange>;
  /** How many records the user saw selected; the edit is refused if the selection now holds a different number. */
  expectedCount?: number;
  /** Check every record and write nothing (ADR-0085): the answer lists every refused record. */
  dryRun?: boolean;
}

/** A record a dry run would refuse (ADR-0085). */
export interface BulkRefusal {
  id: number;
  code: RefusalCode;
  field?: string;
  message: string;
}

export interface BulkResult {
  /** Journal transaction of this edit (pass it to undo); null when nothing changed. */
  tx: number | null;
  matched: number;
  /** Records changed; on a dry run, the records not refused that would change. */
  changed: number;
  /** Dry run only: the refused records, the first MAX_REFUSALS_SHOWN of them in selection order, and how many in all. */
  dryRun?: true;
  refused?: BulkRefusal[];
  refusedTotal?: number;
  /** Dry run only: every refused record's id, also past the described ones (to apply to the others). */
  refusedIds?: number[];
}

/** Applies the same change to every selected record, all or nothing, with the user's permissions. */
export async function bulkUpdate(pool: pg.Pool, schema: LoadedSchema, access: Access, input: BulkInput): Promise<BulkResult> {
  const set = input.set ?? {};
  const compute = input.compute ?? {};
  if (!Object.keys(set).length && !Object.keys(compute).length) throw new BulkError(400, "nothing to change: give set or compute");
  if ((input.ids === undefined) === (input.filter === undefined)) throw new BulkError(400, "select records with either ids or filter");
  if (!access.schema.types.has(input.type)) throw new BulkError(400, `unknown entity type "${input.type}"`);
  let ids: number[];
  if (input.ids) {
    ids = [...new Set(input.ids)];
  } else {
    ids = await queryIds(pool, access.schema, { type: input.type, filter: input.filter }, access);
  }
  if (ids.length > MAX_BULK) throw new BulkError(400, `a bulk edit changes at most ${MAX_BULK} records; this selection has ${ids.length}`);
  if (input.expectedCount !== undefined && input.expectedCount !== ids.length)
    throw new BulkError(409, `the selection now holds ${ids.length} records, not ${input.expectedCount}`, { matched: ids.length });
  if (!ids.length) return { tx: null, matched: 0, changed: 0, ...(input.dryRun ? { dryRun: true as const, refused: [], refusedTotal: 0, refusedIds: [] } : {}) };
  const ops: WriteOp[] = ids.map((id) => ({ op: "update", type: input.type, id, fields: set, ...(Object.keys(compute).length ? { compute } : {}) }));
  if (input.dryRun) {
    const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_BULK, collect: true });
    const refused = res.refused ?? [];
    return {
      tx: null,
      matched: ids.length,
      changed: res.changed ?? 0,
      dryRun: true,
      refused: refused.slice(0, MAX_REFUSALS_SHOWN).map((r) => ({ id: ids[r.index]!, code: r.code, ...(r.field ? { field: r.field } : {}), message: r.message })),
      refusedTotal: refused.length,
      refusedIds: [...new Set(refused.map((r) => ids[r.index]!))],
    };
  }
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_BULK });
  const changed = res.seq ? res.seq.last - res.seq.first + 1 : 0;
  return { tx: res.seq?.first ?? null, matched: ids.length, changed };
}

export interface UndoConflict {
  type: string;
  id: number;
  field?: string;
  reason: string;
}

interface JournalEvent {
  seq: number;
  actor_id: number | null;
  entity_type: string;
  entity_id: number;
  op: string;
  changes: Record<string, [unknown, unknown]>;
}

/**
 * Reverts a journal transaction: updates go back to their earlier values, creates are deleted, deletes restored.
 * A field changed again since then is a conflict: nothing is undone unless `partial` is set, in which case
 * everything else is. The undo is itself a transaction (and can be undone). Only the author or an administrator
 * may undo, and the undo runs with the current user's permissions.
 */
export async function undoTransaction(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  tx: number,
  options: { partial?: boolean; timeZone?: string } = {},
): Promise<{ tx: number | null; undone: number; conflicts: UndoConflict[]; automation?: WriteResult["automation"] }> {
  const r = await pool.query("SELECT seq, actor_id, entity_type, entity_id, op, changes, source, rule_id FROM events WHERE tx_seq = $1 ORDER BY seq", [tx]);
  const events = r.rows.map((e) => ({ ...e, seq: Number(e.seq), actor_id: e.actor_id === null ? null : Number(e.actor_id), entity_id: Number(e.entity_id) })) as Array<
    JournalEvent & { source: string | null; rule_id: string | null }
  >;
  if (!events.length) throw new BulkError(404, `transaction ${tx} is not in the journal`);
  if (events.some((e) => e.entity_type.startsWith("_"))) throw new BulkError(400, "schema, settings, and pipeline changes cannot be undone here");
  if (events.some((e) => e.op === "purge")) throw new BulkError(400, "a permanent delete cannot be undone");
  if (!access.admin && events.some((e) => e.actor_id !== access.user.id)) throw new PermissionError("only the author of a change or an administrator may undo it");

  // One net change per record: the earliest "before" and the latest "after" of each field. A field only automation rules
  // changed (ADR-0087) is reverted as the system, journaled as written by the last rule that changed it; `allRules` holds
  // every rule that wrote a field, none of which sees its revert in the settle pass.
  type NetChange = {
    type: string;
    id: number;
    created: boolean;
    deleted: boolean | null;
    fields: Map<string, [unknown, unknown]>;
    rules: Map<string, number | null>;
    allRules: Map<string, Set<number>>;
  };
  const net = new Map<string, NetChange>();
  for (const e of events) {
    const key = `${e.entity_type}:${e.entity_id}`;
    const n = net.get(key) ?? { type: e.entity_type, id: e.entity_id, created: false, deleted: null, fields: new Map(), rules: new Map(), allRules: new Map() };
    if (e.op === "create") n.created = true;
    if (e.op === "delete") n.deleted = true;
    if (e.op === "restore") n.deleted = false;
    const byRule = e.source === "automation" && e.rule_id !== null ? Number(e.rule_id) : null;
    for (const [field, [before, after]] of Object.entries(e.changes ?? {})) {
      const prev = n.fields.get(field);
      n.fields.set(field, [prev ? prev[0] : before, after]);
      // null once anyone but a rule changed the field in this transaction.
      n.rules.set(field, prev && n.rules.get(field) === null ? null : byRule);
      if (byRule !== null) n.allRules.set(field, (n.allRules.get(field) ?? new Set()).add(byRule));
    }
    net.set(key, n);
  }

  // Current state of every record involved, deleted ones included.
  const current = new Map<string, { version: number; deleted: boolean; fields: Record<string, unknown> }>();
  const byType = new Map<string, number[]>();
  for (const n of net.values()) byType.set(n.type, [...(byType.get(n.type) ?? []), n.id]);
  for (const [type, ids] of byType) {
    if (!schema.types.has(type)) continue;
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      const res = await queryRecords(pool, schema, { type, filter: { field: "id", op: "in", value: chunk }, limit: chunk.length, includeDeleted: true });
      for (const rec of res.records) current.set(`${type}:${rec.id}`, { version: rec.version, deleted: rec.deleted, fields: rec.fields });
    }
  }

  const ops: WriteOp[] = [];
  const systemOps: Array<{ op: WriteOp; ruleId: number }> = [];
  const hidden = new Map<string, Map<string, Set<number>>>();
  const conflicts: UndoConflict[] = [];
  // Fields changed again since, reported or not: the settle pass leaves those a person changed (see below).
  const changedSince: Array<{ type: string; id: number; field: string }> = [];
  // A change only an automation rule made is not the user's own: the user may not be allowed to see that record or
  // field (rules run as the system, ADR-0087). When it cannot be undone, it is left as it is and named only to an
  // administrator.
  const report = (n: NetChange, c: UndoConflict) => {
    const byRule = c.field !== undefined ? n.rules.get(c.field) != null : !n.created && n.deleted === null && n.fields.size > 0 && [...n.rules.values()].every((r) => r !== null);
    if (access.admin || !byRule) conflicts.push(c);
  };
  for (const [key, n] of net) {
    const now = current.get(key);
    if (!now) {
      report(n, { type: n.type, id: n.id, reason: "the record no longer exists" });
      continue;
    }
    if (n.created) {
      if (now.deleted) report(n, { type: n.type, id: n.id, reason: "already deleted" });
      else ops.push({ op: "delete", type: n.type, id: n.id });
      continue;
    }
    if (n.deleted === true) {
      if (!now.deleted) report(n, { type: n.type, id: n.id, reason: "restored since" });
      else ops.push({ op: "restore", type: n.type, id: n.id });
      continue;
    }
    if (n.deleted === false) {
      if (now.deleted) report(n, { type: n.type, id: n.id, reason: "deleted since" });
      else ops.push({ op: "delete", type: n.type, id: n.id });
      continue;
    }
    if (now.deleted) {
      report(n, { type: n.type, id: n.id, reason: "deleted since" });
      continue;
    }
    const fields: Record<string, unknown> = {};
    const byRule = new Map<number, Record<string, unknown>>();
    // The project the record is in once undone: its earlier project when the move is undone, else its current one
    // (also when the project changed again since). A field switched off there cannot be written back (ADR-0031).
    const move = n.fields.get("project");
    const moveUndone = move !== undefined && canonical(now.fields.project ?? null) === canonical(move[1] ?? null);
    const project = (moveUndone ? move[0] : now.fields.project) as { id?: unknown } | null | undefined;
    const projectId = typeof project?.id === "number" ? project.id : null;
    for (const [field, [before, after]] of n.fields) {
      if (field !== "project" && projectId !== null && !schema.fieldEnabledIn(projectId, n.type, field)) {
        report(n, { type: n.type, id: n.id, field, reason: `not used in project ${projectId}` });
        continue;
      }
      const value = field === "project" ? now.fields.project ?? null : now.fields[field] ?? null;
      if (canonical(value) !== canonical(after ?? null)) {
        report(n, { type: n.type, id: n.id, field, reason: "changed again since" });
        changedSince.push({ type: n.type, id: n.id, field });
        continue;
      }
      const undone = field === "project" && before && typeof before === "object" ? { type: PROJECT_TYPE, id: (before as { id: number }).id } : before;
      const rule = n.rules.get(field) ?? null;
      if (rule === null) fields[field] = undone;
      else byRule.set(rule, { ...byRule.get(rule), [field]: undone });
      const wrote = n.allRules.get(field);
      if (wrote) hidden.set(key, (hidden.get(key) ?? new Map()).set(field, wrote));
    }
    if (Object.keys(fields).length) ops.push({ op: "update", type: n.type, id: n.id, fields });
    for (const [ruleId, f] of byRule) systemOps.push({ op: { op: "update", type: n.type, id: n.id, fields: f }, ruleId });
  }
  if (conflicts.length && !options.partial) throw new BulkError(409, `${conflicts.length} changes were made again since; undo the rest with partial`, { conflicts });
  if (!ops.length && !systemOps.length) return { tx: null, undone: 0, conflicts };
  // A Move to Trash takes records along (ADR-0076): its undo restores as many. The undo restores the journaled state,
  // then, in the same transaction, the rules that watch what it changed settle its subjects (ADR-0087): a record
  // changed by someone else since keeps its rollups right. The rules that wrote a field in the undone transaction do not
  // see its revert, so a rule does not redo its own write because the undo took it back. A field changed again since whose
  // latest change was a person's is left as the undo leaves it: the settle pass does not overwrite that person's edit
  // (one a rule made is settled like any other).
  const res = await applyBatch(pool, schema, access.user.id, ops, access, {
    maxOps: MAX_CASCADED_BATCH,
    systemOps,
    automationHidden: hidden,
    automationKeep: await editedByPeople(pool, changedSince),
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  });
  return {
    tx: res.seq?.first ?? null,
    undone: new Set([...ops, ...systemOps.map((s) => s.op)].map((o) => `${o.type}:${(o as { id: number }).id}`)).size,
    conflicts,
    ...(res.automation ? { automation: res.automation } : {}),
  };
}

/**
 * `type:id:field` of the fields whose latest journaled change was a person's: by a user, not by a rule. Writes by the
 * server (the rollup follower, the cost follower: no actor) are settled like a rule's.
 */
async function editedByPeople(pool: pg.Pool, fields: ReadonlyArray<{ type: string; id: number; field: string }>): Promise<Set<string>> {
  if (!fields.length) return new Set();
  const r = await pool.query(
    `SELECT DISTINCT ON (c.type, c.id, c.field) c.type, c.id, c.field, e.source, e.actor_id
     FROM unnest($1::text[], $2::bigint[], $3::text[]) AS c(type, id, field)
     JOIN events e ON e.entity_type = c.type AND e.entity_id = c.id AND e.changes ? c.field
     ORDER BY c.type, c.id, c.field, e.seq DESC`,
    [fields.map((f) => f.type), fields.map((f) => f.id), fields.map((f) => f.field)],
  );
  return new Set(r.rows.filter((row) => row.actor_id !== null && row.source !== "automation").map((row) => `${row.type}:${Number(row.id)}:${row.field}`));
}
