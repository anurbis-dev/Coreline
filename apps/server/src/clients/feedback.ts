// Client feedback (ADR-0099): a client's decision on a shared item, written into the configured field with the client's
// own access, and client notes, records of the configured note type in a client thread. Both are journaled in the
// write's transaction, so studio automation rules (ADR-0087), realtime, the inbox and the activity feed see them as any
// change. A note reaches a client only when `client_notes` lists it in a thread of one of the client's groups (or of
// every group) and its audience field holds the client value; anything else is internal.

import type pg from "pg";
import type { EntityRef } from "@coreline/shared";
import type { LoadedSchema } from "../meta/meta.ts";
import type { User } from "../auth/auth.ts";
import { PermissionError, type Access } from "../auth/permissions.ts";
import { applyBatch, type WriteOp, type WriteResult } from "../data/write.ts";
import { MAX_LIMIT, queryRecords } from "../data/query.ts";
import type { NewEvent } from "../journal.ts";
import type { ResolvedNotes, ResolvedSharing } from "./config.ts";
import { clientFeedbackAccess, type ClientScope } from "./access.ts";

/** Journal entity type of a note joining a client thread (entity = the note). */
export const CLIENT_NOTE_EVENT = "_client_note";
/** Longest client note or studio reply to a client. */
export const MAX_NOTE_TEXT = 10_000;
const SUBJECT_MAX = 120;
/**
 * Items of one container summarized per request: each is a handful of indexed reads (a summary is a studio report,
 * read on demand by the CLI, not on a screen), so a list is bounded rather than batched.
 */
export const MAX_CONTAINER_ITEMS = 200;

export type Decision = "approve" | "changes";

export class FeedbackError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notShared = () => new FeedbackError(404, "not_found", "not shared with you");

/** The containers of the client's scope that hold the item now. */
function holders(scope: ClientScope, sharing: ResolvedSharing, type: string, id: number) {
  return scope.containers.filter((c) => sharing.containers.get(c.type)?.itemType === type && c.items.includes(id));
}

/** The client's groups through which the item is shared, lowest id first. */
export function itemGroups(scope: ClientScope, sharing: ResolvedSharing, type: string, id: number): number[] {
  return [...new Set(holders(scope, sharing, type, id).flatMap((c) => c.groups))].sort((a, b) => a - b);
}

/** A note's subject: the first line of its text, at most 120 characters. */
export function subjectOf(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > SUBJECT_MAX ? `${line.slice(0, SUBJECT_MAX - 1)}…` : line;
}

function cleanText(text: string): string {
  const t = text.replace(/\r\n/g, "\n").trim();
  if (!t) throw new FeedbackError(400, "invalid", "a note needs text");
  if (t.length > MAX_NOTE_TEXT) throw new FeedbackError(400, "invalid", `a note holds at most ${MAX_NOTE_TEXT} characters`);
  return t;
}

/** The fields a client-thread note is written with (and nothing else). */
function noteFields(n: ResolvedNotes): Set<string> {
  return new Set([n.anchor, n.body, n.audience, ...(n.subject ? [n.subject] : []), ...(n.replyTo ? [n.replyTo] : [])]);
}

function noteOp(n: ResolvedNotes, item: { type: string; id: number; projectId: number }, text: string, replyTo: number | null): WriteOp {
  return {
    op: "create",
    type: n.type,
    ref: "client_note",
    fields: {
      project: { type: "project", id: item.projectId },
      [n.anchor]: { type: item.type, id: item.id },
      [n.body]: text,
      [n.audience]: n.client,
      ...(n.subject ? { [n.subject]: subjectOf(text) } : {}),
      ...(n.replyTo && replyTo ? { [n.replyTo]: { type: n.type, id: replyTo } } : {}),
    },
  };
}

/** Lists the new note in the client thread, in the write's transaction, with its own journal event. */
function linkNote(item: { type: string; id: number; projectId: number }, group: number | null, author: number) {
  return async (client: pg.ClientBase, records: Array<{ type: string; id: number }>, journal: NewEvent[], noteType: string) => {
    const note = records.find((r) => r.type === noteType);
    if (!note) throw new Error("the client note was not written");
    await client.query("INSERT INTO client_notes (note_type, note_id, item_type, item_id, group_id, author_id) VALUES ($1, $2, $3, $4, $5, $6)", [
      note.type,
      note.id,
      item.type,
      item.id,
      group,
      author,
    ]);
    journal.push({
      entityType: CLIENT_NOTE_EVENT,
      entityId: note.id,
      op: "create",
      projectId: item.projectId,
      changes: { thread: [null, { note: { type: note.type, id: note.id }, item: { type: item.type, id: item.id }, group, author }] },
    });
  };
}

interface ThreadRow {
  noteType: string;
  noteId: number;
  group: number | null;
  author: { id: number; name: string; kind: string } | null;
  createdAt: string;
}

async function threadRows(db: pg.Pool | pg.ClientBase, n: ResolvedNotes, item: EntityRef, groups: number[] | "all"): Promise<ThreadRow[]> {
  const r = await db.query(
    `SELECT cn.note_type, cn.note_id, cn.group_id, cn.created_at, u.id AS uid, u.name, u.kind FROM client_notes cn LEFT JOIN users u ON u.id = cn.author_id
     WHERE cn.item_type = $1 AND cn.item_id = $2 AND cn.note_type = $3 ${groups === "all" ? "" : "AND (cn.group_id IS NULL OR cn.group_id = ANY($4::bigint[]))"}
     ORDER BY cn.created_at, cn.note_id`,
    groups === "all" ? [item.type, item.id, n.type] : [item.type, item.id, n.type, groups],
  );
  return r.rows.map((x) => ({
    noteType: x.note_type,
    noteId: Number(x.note_id),
    group: x.group_id === null ? null : Number(x.group_id),
    author: x.uid === null ? null : { id: Number(x.uid), name: x.name as string, kind: x.kind as string },
    createdAt: new Date(x.created_at).toISOString(),
  }));
}

/**
 * The thread's notes that are still client-visible: live, still about the item, audience still client. Read with
 * `access` when given (a studio reader sees what their rules allow), else as the system (for a client, who never reads
 * note records directly).
 */
async function visibleNotes(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, n: ResolvedNotes, item: EntityRef, rows: ThreadRow[], access?: Access) {
  const out = new Map<number, { text: string; replyTo: number | null; createdAt: string }>();
  if (!rows.length) return out;
  const ids = rows.map((r) => r.noteId);
  for (let i = 0; i < ids.length; i += 500) {
    const page = ids.slice(i, i + 500);
    const res = await queryRecords(db, schema, { type: n.type, filter: { field: "id", op: "in", value: page }, limit: page.length }, access);
    for (const rec of res.records) {
      const f = rec.fields;
      const anchor = f[n.anchor] as EntityRef | null;
      if (f[n.audience] !== n.client || !anchor || anchor.type !== item.type || Number(anchor.id) !== item.id) continue;
      const reply = n.replyTo ? (f[n.replyTo] as EntityRef | null) : null;
      out.set(rec.id, { text: String(f[n.body] ?? ""), replyTo: reply && reply.type === n.type ? Number(reply.id) : null, createdAt: rec.createdAt });
    }
  }
  return out;
}

/** The latest journaled change of the decision field: who made it, when, and through which path. */
async function lastDecision(db: pg.Pool | pg.ClientBase, item: EntityRef, field: string) {
  const r = await db.query(
    `SELECT e.created_at, e.source, u.id AS uid, u.name, u.kind FROM events e LEFT JOIN users u ON u.id = e.actor_id
     WHERE e.entity_type = $1 AND e.entity_id = $2 AND e.changes ? $3 ORDER BY e.seq DESC LIMIT 1`,
    [item.type, item.id, field],
  );
  const x = r.rows[0];
  if (!x) return null;
  return { at: new Date(x.created_at).toISOString(), automation: x.source === "automation", user: x.uid === null ? null : { id: Number(x.uid), name: x.name as string, kind: x.kind as string } };
}

/** The item as the system reads it (decision value, project), or null when it is gone. */
async function readItem(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, type: string, id: number, access?: Access) {
  if (access && !access.schema.types.has(type)) return null;
  const res = await queryRecords(db, schema, { type, filter: { field: "id", op: "is", value: id }, limit: 1 }, access);
  return res.records[0] ?? null;
}

export class FeedbackService {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  // --- The client's side ----------------------------------------------------------------------

  /** Checks the item is shared with the client now; its project and the client's groups that share it. */
  private async clientItem(schema: LoadedSchema, sharing: ResolvedSharing, scope: ClientScope, type: string, id: number) {
    const groups = itemGroups(scope, sharing, type, id);
    if (!groups.length) throw notShared();
    const rec = await readItem(this.pool, schema, type, id);
    if (!rec || rec.projectId === null) throw notShared();
    return { item: { type, id, projectId: rec.projectId }, groups, record: rec };
  }

  /** What a client sees of the feedback on one shared item: the decision and the client thread. */
  async clientFeedback(schema: LoadedSchema, sharing: ResolvedSharing, scope: ClientScope, user: User, type: string, id: number) {
    const { groups, record } = await this.clientItem(schema, sharing, scope, type, id);
    const d = sharing.decisions.get(type);
    let decision: unknown = null;
    if (d) {
      const value = record.fields[d.field];
      const current = value === d.approve ? "approve" : value === d.changes ? "changes" : null;
      const last = current ? await lastDecision(this.pool, { type, id }, d.field) : null;
      // Names only of the client's own group members; the studio and other clients are not named (no people, ADR-0098).
      const members = last?.user?.kind === "client" ? await this.groupMembers(groups) : new Set<number>();
      const by = !last ? null : last.user && last.user.kind === "client" && !last.automation ? (members.has(last.user.id) ? { name: last.user.name, you: last.user.id === user.id } : { otherClient: true }) : { studio: true };
      decision = { current, at: last?.at ?? null, by, labels: d.labels, label: d.label };
    }
    const n = sharing.notes;
    let notes: unknown[] = [];
    if (n) {
      const rows = await threadRows(this.pool, n, { type, id }, groups);
      const seen = await visibleNotes(this.pool, schema, n, { type, id }, rows);
      notes = rows
        .filter((r) => seen.has(r.noteId))
        .map((r) => {
          const v = seen.get(r.noteId)!;
          const client = r.author?.kind === "client";
          return {
            id: r.noteId,
            text: v.text,
            createdAt: v.createdAt,
            replyTo: v.replyTo !== null && seen.has(v.replyTo) ? v.replyTo : null,
            author: client ? { name: r.author!.name, you: r.author!.id === user.id } : { studio: true },
          };
        });
    }
    return { decision: d ? decision : null, notes: n ? notes : null };
  }

  /**
   * Of these notes, each with the item it is about, the ones the client's thread shows now: the item shared with the
   * client and live, the note in the thread of one of the client's groups that share it (or of all), still about the
   * item and client-visible. The same rules as `clientFeedback`, in a few queries whatever the count (ADR-0100).
   */
  async clientVisibleNotes(schema: LoadedSchema, sharing: ResolvedSharing, scope: ClientScope, notes: Array<{ item: EntityRef; note: number }>, db: pg.Pool | pg.ClientBase = this.pool): Promise<Set<number>> {
    const out = new Set<number>();
    const n = sharing.notes;
    if (!n) return out;
    const groups = new Map<string, Set<number>>();
    for (const x of notes) {
      const k = `${x.item.type}:${x.item.id}`;
      if (!groups.has(k)) groups.set(k, new Set(itemGroups(scope, sharing, x.item.type, x.item.id)));
    }
    const wanted = notes.filter((x) => groups.get(`${x.item.type}:${x.item.id}`)!.size);
    if (!wanted.length) return out;
    const live = new Set<string>();
    const byType = new Map<string, number[]>();
    for (const x of wanted) byType.set(x.item.type, [...(byType.get(x.item.type) ?? []), x.item.id]);
    for (const [type, all] of byType) {
      const ids = [...new Set(all)];
      for (let i = 0; i < ids.length; i += 500) {
        const page = ids.slice(i, i + 500);
        const res = await queryRecords(db, schema, { type, filter: { field: "id", op: "in", value: page }, limit: page.length });
        for (const rec of res.records) if (rec.projectId !== null) live.add(`${type}:${rec.id}`);
      }
    }
    const noteIds = [...new Set(wanted.filter((x) => live.has(`${x.item.type}:${x.item.id}`)).map((x) => x.note))];
    if (!noteIds.length) return out;
    // The thread row: which item and group the note belongs to.
    const threads = new Map<number, { item: string; group: number | null }>();
    const r = await db.query("SELECT note_id, item_type, item_id, group_id FROM client_notes WHERE note_type = $1 AND note_id = ANY($2::bigint[])", [n.type, noteIds]);
    for (const x of r.rows) threads.set(Number(x.note_id), { item: `${x.item_type}:${Number(x.item_id)}`, group: x.group_id === null ? null : Number(x.group_id) });
    const inThread = wanted.filter((x) => {
      const k = `${x.item.type}:${x.item.id}`;
      const t = threads.get(x.note);
      return live.has(k) && t && t.item === k && (t.group === null || groups.get(k)!.has(t.group));
    });
    const check = [...new Set(inThread.map((x) => x.note))];
    for (let i = 0; i < check.length; i += 500) {
      const page = check.slice(i, i + 500);
      const res = await queryRecords(db, schema, { type: n.type, filter: { field: "id", op: "in", value: page }, limit: page.length });
      for (const rec of res.records) {
        const anchor = rec.fields[n.anchor] as EntityRef | null;
        if (rec.fields[n.audience] !== n.client || !anchor || threads.get(rec.id)?.item !== `${anchor.type}:${Number(anchor.id)}`) continue;
        out.add(rec.id);
      }
    }
    return out;
  }

  private async groupMembers(groups: number[]): Promise<Set<number>> {
    const r = await this.pool.query("SELECT DISTINCT user_id FROM client_group_members WHERE group_id = ANY($1::bigint[])", [groups]);
    return new Set(r.rows.map((x) => Number(x.user_id)));
  }

  /** The client thread a reply joins: the replied note must be one the client sees on this item. */
  private async clientReplyGroup(schema: LoadedSchema, n: ResolvedNotes, item: EntityRef, groups: number[], replyTo: number): Promise<number | null> {
    const rows = await threadRows(this.pool, n, item, groups);
    const row = rows.find((r) => r.noteId === replyTo);
    const seen = row ? await visibleNotes(this.pool, schema, n, item, [row]) : new Map();
    if (!row || !seen.has(replyTo)) throw new FeedbackError(404, "not_found", "no such note on this item");
    // A reply to a note for every group stays in the replier's own group's thread.
    return row.group ?? groups[0]!;
  }

  /** A client's decision on a shared item, optionally with a comment (a client note), in one transaction. */
  async decide(schema: LoadedSchema, sharing: ResolvedSharing, scope: ClientScope, access: Access, type: string, id: number, decision: Decision, comment: string | null): Promise<WriteResult> {
    const { item, groups } = await this.clientItem(schema, sharing, scope, type, id);
    const d = sharing.decisions.get(type);
    if (!d) throw new FeedbackError(404, "decisions_off", "decisions are not set up for this item");
    const n = sharing.notes;
    const text = comment === null || comment.trim() === "" ? null : cleanText(comment);
    if (text !== null && !n) throw new FeedbackError(400, "notes_off", "client notes are not set up");
    const ops: WriteOp[] = [{ op: "update", type, id, fields: { [d.field]: decision === "approve" ? d.approve : d.changes } }];
    if (text !== null && n) ops.push(noteOp(n, item, text, null));
    const write = clientFeedbackAccess(access, schema, sharing, { itemType: type, itemId: id, decision: d.field, ...(text !== null && n ? { note: { fields: noteFields(n), replyTo: null } } : {}) });
    const link = text !== null && n ? linkNote(item, groups[0]!, access.user.id) : null;
    return applyBatch(this.pool, schema, access.user.id, ops, write, {
      source: "client",
      ...(link && n ? { verify: (c, records, journal) => link(c, records, journal, n.type) } : {}),
    });
  }

  /** A client note on a shared item, or a reply in its thread. */
  async addClientNote(schema: LoadedSchema, sharing: ResolvedSharing, scope: ClientScope, access: Access, type: string, id: number, text: string, replyTo: number | null): Promise<WriteResult> {
    const { item, groups } = await this.clientItem(schema, sharing, scope, type, id);
    const n = sharing.notes;
    if (!n) throw new FeedbackError(404, "notes_off", "client notes are not set up");
    if (replyTo !== null && !n.replyTo) throw new FeedbackError(400, "invalid", "replies are not set up");
    const body = cleanText(text);
    const group = replyTo === null ? groups[0]! : await this.clientReplyGroup(schema, n, item, groups, replyTo);
    const write = clientFeedbackAccess(access, schema, sharing, { itemType: type, itemId: id, note: { fields: noteFields(n), replyTo } });
    const link = linkNote(item, group, access.user.id);
    return applyBatch(this.pool, schema, access.user.id, [noteOp(n, item, body, replyTo)], write, { source: "client", verify: (c, records, journal) => link(c, records, journal, n.type) });
  }

  // --- The studio's side ----------------------------------------------------------------------

  /**
   * The client groups that see the item now: shares of a live container of the item's project whose list holds it, by a
   * group of that project (the rules of loadClientScope, so the studio is never told about a share no client sees).
   */
  async sharedWith(schema: LoadedSchema, sharing: ResolvedSharing, type: string, id: number, projectId: number | null): Promise<Array<{ id: number; name: string }>> {
    const kinds = [...sharing.containers.values()].filter((c) => c.itemType === type);
    if (!kinds.length || projectId === null) return [];
    const shares = (
      await this.pool.query(
        `SELECT s.entity_type, s.entity_id, g.id, g.name FROM client_shares s JOIN client_groups g ON g.id = s.group_id
         WHERE s.entity_type = ANY($1::text[]) AND g.project_id = $2 ORDER BY g.id`,
        [kinds.map((k) => k.type), projectId],
      )
    ).rows;
    const out = new Map<number, string>();
    for (const k of kinds) {
      const mine = shares.filter((s) => s.entity_type === k.type);
      const ids = [...new Set(mine.map((s) => Number(s.entity_id)))];
      for (let i = 0; i < ids.length; i += MAX_LIMIT) {
        const page = ids.slice(i, i + MAX_LIMIT);
        const res = await queryRecords(this.pool, schema, { type: k.type, filter: { field: "id", op: "in", value: page }, limit: page.length });
        for (const rec of res.records) {
          if (rec.projectId !== projectId) continue;
          const list = Array.isArray(rec.fields[k.items]) ? (rec.fields[k.items] as EntityRef[]) : [];
          if (!list.some((x) => x && x.type === type && Number(x.id) === id)) continue;
          for (const s of mine) if (Number(s.entity_id) === rec.id) out.set(Number(s.id), s.name as string);
        }
      }
    }
    return [...out].map(([gid, name]) => ({ id: gid, name })).sort((a, b) => a.id - b.id);
  }

  /** The feedback on an item as a studio reader sees it: every client thread note their rules let them read. */
  async studioFeedback(schema: LoadedSchema, sharing: ResolvedSharing, access: Access, type: string, id: number) {
    const rec = await readItem(this.pool, schema, type, id, access);
    if (!rec) throw new FeedbackError(404, "not_found", `${type} ${id} does not exist`);
    if (!sharing.items.has(type)) return { enabled: false as const };
    const groups = await this.sharedWith(schema, sharing, type, id, rec.projectId);
    const groupName = new Map(groups.map((g) => [g.id, g.name]));
    const d = sharing.decisions.get(type);
    let decision: unknown = null;
    // The decision only when the reader may see the field (rule 3).
    if (d && access.schema.types.get(type)?.fields.has(d.field)) {
      const value = rec.fields[d.field];
      const last = value === null || value === undefined ? null : await lastDecision(this.pool, { type, id }, d.field);
      decision = {
        field: d.field,
        label: d.label,
        value: value ?? null,
        current: value === d.approve ? "approve" : value === d.changes ? "changes" : null,
        labels: d.labels,
        at: last?.at ?? null,
        by: last?.user ? { id: last.user.id, name: last.user.name, client: last.user.kind === "client" } : null,
        automation: !!last?.automation,
      };
    }
    const n = sharing.notes;
    let notes: unknown[] = [];
    if (n && access.schema.types.has(n.type)) {
      const rows = await threadRows(this.pool, n, { type, id }, "all");
      const seen = await visibleNotes(this.pool, schema, n, { type, id }, rows, access);
      notes = rows
        .filter((r) => seen.has(r.noteId))
        .map((r) => {
          const v = seen.get(r.noteId)!;
          return {
            id: r.noteId,
            type: r.noteType,
            text: v.text,
            createdAt: v.createdAt,
            replyTo: v.replyTo !== null && seen.has(v.replyTo) ? v.replyTo : null,
            author: r.author ? { id: r.author.id, name: r.author.name, client: r.author.kind === "client" } : null,
            group: r.group === null ? null : { id: r.group, name: groupName.get(r.group) ?? null },
          };
        });
    }
    const canReply = !!n && access.rows(n.type, "create") !== "deny" && rec.projectId !== null;
    return { enabled: true as const, sharedWith: groups, decision: d ? decision : null, notes: n ? notes : null, canReply, noteType: n?.type ?? null };
  }

  /**
   * A studio reply to the client, with the studio user's own rights: in the thread of the replied note, or a new note
   * for one group the item is shared with, or for every one (`group` null). Always client-visible: that is what this
   * path is for; an internal note is any other note.
   */
  async studioReply(schema: LoadedSchema, sharing: ResolvedSharing, access: Access, type: string, id: number, text: string, replyTo: number | null, group: number | null): Promise<WriteResult> {
    if (access.user.kind === "client") throw new PermissionError("studio accounts only");
    const rec = await readItem(this.pool, schema, type, id, access);
    if (!rec || rec.projectId === null) throw new FeedbackError(404, "not_found", `${type} ${id} does not exist`);
    const n = sharing.notes;
    if (!n || !sharing.items.has(type)) throw new FeedbackError(404, "notes_off", "client notes are not set up for this item");
    if (replyTo !== null && !n.replyTo) throw new FeedbackError(400, "invalid", "replies are not set up");
    const body = cleanText(text);
    const item = { type, id, projectId: rec.projectId };
    let thread: number | null;
    if (replyTo !== null) {
      const rows = await threadRows(this.pool, n, item, "all");
      const row = rows.find((r) => r.noteId === replyTo);
      const seen = row ? await visibleNotes(this.pool, schema, n, item, [row], access) : new Map();
      if (!row || !seen.has(replyTo)) throw new FeedbackError(404, "not_found", "no such client note on this item");
      thread = row.group;
    } else {
      if (group !== null && !(await this.sharedWith(schema, sharing, type, id, rec.projectId)).some((g) => g.id === group)) {
        throw new FeedbackError(400, "invalid", "the item is not shared with that client group");
      }
      thread = group;
    }
    const link = linkNote(item, thread, access.user.id);
    return applyBatch(this.pool, schema, access.user.id, [noteOp(n, item, body, replyTo)], access, { verify: (c, records, journal) => link(c, records, journal, n.type) });
  }

  /** Per item of a container the studio reader can see: the decision and the client notes (CLI, ADR-0012). */
  async containerFeedback(schema: LoadedSchema, sharing: ResolvedSharing, access: Access, type: string, id: number) {
    const spec = sharing.containers.get(type);
    if (!spec) throw new FeedbackError(400, "invalid", `"${type}" is not a container type of client.sharing`);
    const rec = await readItem(this.pool, schema, type, id, access);
    if (!rec) throw new FeedbackError(404, "not_found", `${type} ${id} does not exist`);
    const list = Array.isArray(rec.fields[spec.items]) ? (rec.fields[spec.items] as EntityRef[]) : [];
    const items = [];
    const refs = list.filter((ref) => ref && ref.type === spec.itemType).slice(0, MAX_CONTAINER_ITEMS);
    for (const ref of refs) {
      try {
        items.push({ type: ref.type, id: Number(ref.id), ...(await this.studioFeedback(schema, sharing, access, ref.type, Number(ref.id))) });
      } catch (e) {
        if (!(e instanceof FeedbackError && e.status === 404)) throw e;
      }
    }
    // The container's own shares, by groups of its project (readItem already read it live).
    const groups = await this.pool.query("SELECT g.id, g.name FROM client_shares s JOIN client_groups g ON g.id = s.group_id WHERE s.entity_type = $1 AND s.entity_id = $2 AND g.project_id = $3 ORDER BY g.id", [type, id, rec.projectId]);
    return { container: { type, id }, truncated: refs.length < list.filter((ref) => ref && ref.type === spec.itemType).length, sharedWith: groups.rows.map((g) => ({ id: Number(g.id), name: g.name as string })), items };
  }
}
