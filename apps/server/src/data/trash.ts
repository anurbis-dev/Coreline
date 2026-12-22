// The Trash (ADR-0076): records moved to it, newest first, as the reader may see them; moving many records to it and
// back in one transaction, through the single write path (permissions, journal, realtime, undo).

import type pg from "pg";
import type { EntityRef } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { PROJECT_TYPE, type LoadedSchema } from "../meta/meta.ts";
import { compileFilter } from "../filter/compile.ts";
import { BulkError, MAX_BULK } from "./bulk.ts";
import { prepare, queryRecords } from "./query.ts";
import { taskLinkOf, viaKey } from "./trash-cascade.ts";
import { applyBatch, type WriteOp } from "./write.ts";

export const TRASH_PAGE = 50;
export const MAX_TRASH_PAGE = 200;

export interface TrashEntry {
  type: string;
  id: number;
  /** The display field's value, when the reader may see it. */
  name: unknown;
  project: EntityRef | null;
  deletedAt: string;
  deletedBy: { id: number; name: string } | null;
  /** How many records went to the Trash with this one (a shot's tasks) that the reader may see. */
  with: number;
  /** Whether the reader may restore it (the delete right and row condition). */
  canRestore: boolean;
}

export interface TrashInput {
  type?: string;
  project?: number;
  limit?: number;
  cursor?: string | null;
}

interface Cursor {
  /** deleted_at in microseconds since the epoch, as text (exact, unlike a JavaScript date). */
  at: string;
  type: string;
  id: number;
}

function decodeCursor(text: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Cursor;
    if (typeof c.at === "string" && /^\d{1,20}$/.test(c.at) && typeof c.type === "string" && Number.isSafeInteger(c.id)) return c;
  } catch {
    // reported below
  }
  throw new BulkError(400, "invalid cursor");
}

const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString("base64url");

/**
 * Records moved to the Trash directly (not those that went with another), newest first, across the types the reader
 * may see, or of one type and one project. Ordered by (deletedAt desc, type, id desc), which the cursor continues.
 */
export async function listTrash(pool: pg.Pool, schema: LoadedSchema, access: Access, input: TrashInput): Promise<{ entries: TrashEntry[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(1, input.limit ?? TRASH_PAGE), MAX_TRASH_PAGE);
  if (input.type !== undefined && !access.schema.types.has(input.type)) throw new BulkError(400, `unknown entity type "${input.type}"`);
  const cursor = input.cursor ? decodeCursor(input.cursor) : null;
  const types = [...access.schema.types.values()].filter((t) => (input.type === undefined || t.key === input.type) && (input.project === undefined || t.projectScoped));
  const found: Array<{ type: string; id: number; at: string; by: number | null }> = [];
  for (const t of types) {
    const filter = input.project !== undefined ? { field: "project", op: "is", value: { type: PROJECT_TYPE, id: input.project } } : undefined;
    const p = prepare(schema, { type: t.key, includeDeleted: true, ...(filter ? { filter } : {}) }, access);
    const where = [...p.where, "t.deleted_at IS NOT NULL", "t.deleted_via IS NULL"];
    const params = [...p.params];
    if (cursor) {
      params.push(cursor.at);
      const at = `('epoch'::timestamptz + $${params.length}::bigint * interval '1 microsecond')`;
      if (t.key > cursor.type) where.push(`t.deleted_at <= ${at}`);
      else if (t.key < cursor.type) where.push(`t.deleted_at < ${at}`);
      else {
        params.push(cursor.id);
        where.push(`(t.deleted_at < ${at} OR (t.deleted_at = ${at} AND t.id < $${params.length}))`);
      }
    }
    const r = await pool.query(
      `SELECT t.id, (extract(epoch FROM t.deleted_at) * 1000000)::bigint::text AS at, t.deleted_by FROM "${t.table}" t WHERE ${where.join(" AND ")} ORDER BY t.deleted_at DESC, t.id DESC LIMIT ${limit + 1}`,
      params,
    );
    for (const row of r.rows) found.push({ type: t.key, id: Number(row.id), at: row.at as string, by: row.deleted_by == null ? null : Number(row.deleted_by) });
  }
  found.sort((a, b) => {
    const d = BigInt(b.at) - BigInt(a.at);
    if (d !== 0n) return d > 0n ? 1 : -1;
    if (a.type !== b.type) return a.type < b.type ? -1 : 1;
    return b.id - a.id;
  });
  const page = found.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = found.length > limit && last ? encodeCursor({ at: last.at, type: last.type, id: last.id }) : null;

  // Names and projects as the reader sees them, who deleted them, what went with them, and whether they may restore.
  const byType = new Map<string, number[]>();
  for (const e of page) byType.set(e.type, [...(byType.get(e.type) ?? []), e.id]);
  const records = new Map<string, { name: unknown; project: number | null }>();
  const restorable = new Set<string>();
  for (const [type, ids] of byType) {
    const meta = access.schema.types.get(type)!;
    const res = await queryRecords(pool, schema, { type, filter: { field: "id", op: "in", value: ids }, includeDeleted: true, limit: ids.length }, access);
    for (const rec of res.records) records.set(`${type}:${rec.id}`, { name: meta.displayField ? (rec.fields[meta.displayField] ?? null) : null, project: rec.projectId });
    const rows = access.rows(type, "delete");
    if (rows === "deny") continue;
    if (rows === null) {
      for (const id of ids) restorable.add(`${type}:${id}`);
      continue;
    }
    const compiled = compileFilter(rows, schema.storage, { alias: "t", entityType: type, paramOffset: 1 });
    const r = await pool.query(`SELECT t.id FROM "${schema.types.get(type)!.table}" t WHERE t.id = ANY($1::bigint[]) AND ${compiled.sql}`, [ids, ...compiled.params]);
    for (const row of r.rows) restorable.add(`${type}:${Number(row.id)}`);
  }
  const userIds = [...new Set(page.map((e) => e.by).filter((x): x is number => x !== null))];
  const users = new Map<number, string>();
  if (userIds.length) for (const u of (await pool.query("SELECT id, name FROM users WHERE id = ANY($1::bigint[])", [userIds])).rows) users.set(Number(u.id), u.name as string);
  const counts = new Map<string, number>();
  const link = taskLinkOf(schema, (await pool.query("SELECT value FROM settings WHERE key = 'tasks.model'")).rows[0]?.value ?? null);
  if (link && page.length && access.schema.types.has(link.type)) {
    const p = prepare(schema, { type: link.type, includeDeleted: true }, access);
    const params = [...p.params, page.map((e) => viaKey(e)), `${link.type}:`];
    const table = `"${schema.types.get(link.type)!.table}"`;
    // Tasks of tasks went with the top record too: walk down, then count what the reader may see.
    const r = await pool.query(
      `WITH RECURSIVE tree (root, id) AS (
         SELECT c.deleted_via, c.id FROM ${table} c WHERE c.deleted_via = ANY($${params.length - 1}::text[]) AND c.deleted_at IS NOT NULL
         UNION
         SELECT tree.root, c.id FROM ${table} c JOIN tree ON c.deleted_via = $${params.length}::text || tree.id WHERE c.deleted_at IS NOT NULL
       )
       SELECT tree.root AS via, count(*)::int AS n FROM tree JOIN ${table} t ON t.id = tree.id
       ${p.where.length ? `WHERE ${p.where.join(" AND ")}` : ""} GROUP BY 1`,
      params,
    );
    for (const row of r.rows) counts.set(row.via as string, row.n as number);
  }
  const entries = page.map((e): TrashEntry => {
    const key = `${e.type}:${e.id}`;
    const rec = records.get(key);
    const projectId = rec?.project ?? null;
    return {
      type: e.type,
      id: e.id,
      name: rec?.name ?? null,
      project: projectId === null ? null : { type: PROJECT_TYPE, id: projectId },
      deletedAt: new Date(Number(BigInt(e.at) / 1000n)).toISOString(),
      deletedBy: e.by === null ? null : { id: e.by, name: users.get(e.by) ?? "" },
      with: counts.get(key) ?? 0,
      canRestore: restorable.has(key),
    };
  });
  return { entries, nextCursor };
}

export interface TrashMoveInput {
  type: string;
  ids: number[];
  /** How many records the person saw selected; refused when the request names another number. */
  expectedCount?: number;
}

/** The records one Move to Trash or Restore may take along with the ones named (a shot's tasks). */
const MAX_WITH = 4;

/**
 * Moves records to the Trash, or restores them, with what goes with them, in one transaction and one journal
 * transaction (pass `tx` to undo). Each record needs the delete right and the row condition.
 */
export async function moveTrash(pool: pg.Pool, schema: LoadedSchema, access: Access, kind: "delete" | "restore", input: TrashMoveInput): Promise<{ tx: number | null; matched: number; changed: number }> {
  if (!access.schema.types.has(input.type)) throw new BulkError(400, `unknown entity type "${input.type}"`);
  const ids = [...new Set(input.ids)];
  if (ids.length > MAX_BULK) throw new BulkError(400, `at most ${MAX_BULK} records at once; this selection has ${ids.length}`);
  if (input.expectedCount !== undefined && input.expectedCount !== ids.length) throw new BulkError(409, `the selection holds ${ids.length} records, not ${input.expectedCount}`, { matched: ids.length });
  if (!ids.length) return { tx: null, matched: 0, changed: 0 };
  const ops: WriteOp[] = ids.map((id) => ({ op: kind, type: input.type, id }));
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_BULK * MAX_WITH });
  return { tx: res.seq?.first ?? null, matched: ids.length, changed: res.seq ? res.seq.last - res.seq.first + 1 : 0 };
}
