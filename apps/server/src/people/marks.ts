// Favourites and recent records (ADR-0090): per person, kept on the server so they follow the person between devices,
// read through the query layer so a record the reader can no longer see is left out (rule 3), and pushed to the
// person's own sockets on the `personal` channel.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { queryRecords } from "../data/query.ts";

export class MarkError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type MarkKind = "favourites" | "recents";

/** How many records a person may star. */
export const FAVOURITE_LIMIT = 500;
/** How many recent records are kept per person; older ones are deleted when a new one is recorded. */
export const RECENT_LIMIT = 50;

/** A favourite or recent record as the reader sees it now. `at`: when it was starred or last opened. */
export interface MarkItem {
  type: string;
  id: number;
  display: string | null;
  project: number | null;
  at: string;
}

/** What the `personal` channel carries: the hub reads the record again with each socket's access before sending. */
export interface MarkNotice {
  user: number;
  kind: MarkKind;
  op: "upsert" | "remove";
  type: string;
  id: number;
  at?: string;
}

/**
 * The records of these rows the reader may see now, in the rows' order, with their current display value. Records
 * in the trash and types the reader's schema does not have are left out; nothing says that anything was.
 */
export async function visibleMarks(pool: pg.Pool, access: Access, rows: ReadonlyArray<{ type: string; id: number; at: string }>): Promise<MarkItem[]> {
  const byType = new Map<string, number[]>();
  for (const r of rows) if (access.schema.types.has(r.type)) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
  const seen = new Map<string, { display: string | null; project: number | null }>();
  await Promise.all(
    [...byType].map(async ([type, ids]) => {
      const t = access.schema.types.get(type)!;
      const res = await queryRecords(pool, access.schema, { type, filter: { field: "id", op: "in", value: ids }, limit: ids.length }, access);
      for (const rec of res.records) {
        const display = t.displayField ? rec.fields[t.displayField] : null;
        seen.set(`${type}:${rec.id}`, { display: display === null || display === undefined ? null : String(display), project: rec.projectId });
      }
    }),
  );
  const out: MarkItem[] = [];
  for (const r of rows) {
    const s = seen.get(`${r.type}:${r.id}`);
    if (s) out.push({ type: r.type, id: r.id, display: s.display, project: s.project, at: r.at });
  }
  return out;
}

async function requireVisible(pool: pg.Pool, access: Access, type: string, id: number): Promise<void> {
  if (!(await visibleMarks(pool, access, [{ type, id, at: "" }])).length) throw new MarkError(404, `${type} ${id} does not exist`);
}

async function notifyPersonal(c: pg.ClientBase, notice: MarkNotice): Promise<void> {
  await c.query("SELECT pg_notify('personal', $1)", [JSON.stringify(notice)]);
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

/** The reader's favourites they may see now, the newest star first. */
export async function listFavourites(pool: pg.Pool, access: Access): Promise<MarkItem[]> {
  const r = await pool.query("SELECT entity_type, entity_id, created_at FROM favourites WHERE user_id = $1 ORDER BY created_at DESC, entity_type, entity_id", [access.user.id]);
  return visibleMarks(
    pool,
    access,
    r.rows.map((x) => ({ type: x.entity_type as string, id: Number(x.entity_id), at: iso(x.created_at) })),
  );
}

/** The reader's recent records they may see now, the last opened first. */
export async function listRecents(pool: pg.Pool, access: Access, limit = RECENT_LIMIT): Promise<MarkItem[]> {
  const r = await pool.query("SELECT entity_type, entity_id, opened_at FROM recents WHERE user_id = $1 ORDER BY opened_at DESC, entity_type, entity_id LIMIT $2", [
    access.user.id,
    RECENT_LIMIT,
  ]);
  const items = await visibleMarks(
    pool,
    access,
    r.rows.map((x) => ({ type: x.entity_type as string, id: Number(x.entity_id), at: iso(x.opened_at) })),
  );
  return items.slice(0, Math.max(1, Math.min(limit, RECENT_LIMIT)));
}

/** Stars a record the reader may see; starring it again changes nothing. Journaled as `_favourite` (rule 2). */
export async function addFavourite(pool: pg.Pool, access: Access, type: string, id: number): Promise<void> {
  await requireVisible(pool, access, type, id);
  const userId = access.user.id;
  await inTransaction(pool, async (c) => {
    // One person's stars are counted under a lock on their row, so two tabs cannot both pass the limit.
    await c.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const insert = () =>
      c.query(
        `INSERT INTO favourites (user_id, entity_type, entity_id)
         SELECT $1, $2, $3 WHERE (SELECT count(*) FROM favourites WHERE user_id = $1) < $4
         ON CONFLICT DO NOTHING RETURNING created_at`,
        [userId, type, id, FAVOURITE_LIMIT],
      );
    let r = await insert();
    /** A star of a record the person can no longer see, dropped to make room (it was not on their list). */
    let dropped: { type: string; id: number } | null = null;
    if (!r.rowCount) {
      const there = await c.query("SELECT 1 FROM favourites WHERE user_id = $1 AND entity_type = $2 AND entity_id = $3", [userId, type, id]);
      if (there.rowCount) return;
      // The limit is on what the person sees: rows of records hidden, trashed or purged since make room, oldest first.
      const rows = (await c.query("SELECT entity_type, entity_id, created_at FROM favourites WHERE user_id = $1 ORDER BY created_at, entity_type, entity_id", [userId])).rows.map((x) => ({
        type: x.entity_type as string,
        id: Number(x.entity_id),
        at: "",
      }));
      const seen = new Set((await visibleMarks(pool, access, rows)).map((m) => `${m.type}:${m.id}`));
      const unseen = rows.find((x) => !seen.has(`${x.type}:${x.id}`));
      if (!unseen) throw new MarkError(400, `at most ${FAVOURITE_LIMIT} favourites; remove one first`);
      await c.query("DELETE FROM favourites WHERE user_id = $1 AND entity_type = $2 AND entity_id = $3", [userId, unseen.type, unseen.id]);
      dropped = { type: unseen.type, id: unseen.id };
      r = await insert();
    }
    const changes: Record<string, unknown> = { favourite: [null, { type, id }] };
    if (dropped) changes.dropped = [dropped, null];
    const { last } = await appendEvents(c, userId, [{ entityType: "_favourite", entityId: userId, op: "update", projectId: null, changes }]);
    await notifyEvents(c, last);
    await notifyPersonal(c, { user: userId, kind: "favourites", op: "upsert", type, id, at: iso(r.rows[0].created_at) });
  });
}

/** Removes a star. It succeeds whether or not the record was starred or can still be seen, so it tells nothing. */
export async function removeFavourite(pool: pg.Pool, userId: number, type: string, id: number): Promise<void> {
  await inTransaction(pool, async (c) => {
    const r = await c.query("DELETE FROM favourites WHERE user_id = $1 AND entity_type = $2 AND entity_id = $3", [userId, type, id]);
    if (!r.rowCount) return;
    const { last } = await appendEvents(c, userId, [{ entityType: "_favourite", entityId: userId, op: "update", projectId: null, changes: { favourite: [{ type, id }, null] } }]);
    await notifyEvents(c, last);
    await notifyPersonal(c, { user: userId, kind: "favourites", op: "remove", type, id });
  });
}

/**
 * Records that the reader opened a record they may see: it goes to the top of their recents, and rows past the
 * limit are deleted in the same transaction. A read log, not journaled (ADR-0090).
 */
export async function recordRecent(pool: pg.Pool, access: Access, type: string, id: number): Promise<string> {
  await requireVisible(pool, access, type, id);
  const userId = access.user.id;
  return inTransaction(pool, async (c) => {
    const r = await c.query(
      `INSERT INTO recents (user_id, entity_type, entity_id, opened_at) VALUES ($1, $2, $3, clock_timestamp())
       ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET opened_at = excluded.opened_at RETURNING opened_at`,
      [userId, type, id],
    );
    await c.query(
      `DELETE FROM recents WHERE user_id = $1 AND (entity_type, entity_id) IN (
         SELECT entity_type, entity_id FROM recents WHERE user_id = $1 ORDER BY opened_at DESC, entity_type, entity_id OFFSET $2)`,
      [userId, RECENT_LIMIT],
    );
    const at = iso(r.rows[0].opened_at);
    await notifyPersonal(c, { user: userId, kind: "recents", op: "upsert", type, id, at });
    return at;
  });
}

/** Reads a `personal` channel payload; null for anything else. */
export function parseNotice(payload: string | undefined): MarkNotice | null {
  try {
    const n = JSON.parse(payload ?? "") as Partial<MarkNotice>;
    if (!Number.isSafeInteger(n.user) || (n.kind !== "favourites" && n.kind !== "recents") || (n.op !== "upsert" && n.op !== "remove")) return null;
    if (typeof n.type !== "string" || !Number.isSafeInteger(n.id)) return null;
    return n as MarkNotice;
  } catch {
    return null;
  }
}
