// Client feedback (ADR-0099): a client's decision on a shared item, written into the configured field with the client's
// own access, and client notes, records of the configured note type in a client thread. Both are journaled in the
// write's transaction, so studio automation rules (ADR-0087), realtime, the inbox and the activity feed see them as any
// change. A note reaches a client only when `client_notes` lists it in a thread of one of the client's groups (or of
// every group) and its audience field holds the client value; anything else is internal.

import type pg from "pg";
import type { EntityRef } from "@coreline/shared";
import { PROJECT_TYPE, tableFor, type LoadedSchema } from "../meta/meta.ts";
import type { User } from "../auth/auth.ts";
import { PermissionError, type Access } from "../auth/permissions.ts";
import { applyBatch, type WriteOp, type WriteResult } from "../data/write.ts";
import { queryRecords } from "../data/query.ts";
import type { NewEvent } from "../journal.ts";
import type { ResolvedNotes, ResolvedSharing } from "./config.ts";
import { clientFeedbackAccess, containersOnSite, listedItems, type ClientScope, type OnSiteContainer } from "./access.ts";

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

/** The largest drawing picture a client may attach (a flattened frame, ADR-0099 amendment). */
export const MAX_CLIENT_PICTURE = 8 * 1024 ** 2;
/** The picture types a client may attach, by their first bytes: a flattened drawing is a PNG or a JPEG, nothing else. */
const PICTURE_TYPES: Record<string, { ext: string; magic: number[] }> = {
  "image/png": { ext: ".png", magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  "image/jpeg": { ext: ".jpg", magic: [0xff, 0xd8, 0xff] },
};
export const CLIENT_PICTURE_TYPES = Object.keys(PICTURE_TYPES);

/** Where on a picture or a video a drawing was made: its file field, the time in seconds and the frame rate. */
export interface MediaFrame {
  field: string;
  t: number;
  fps: number | null;
}

/**
 * A view of a 3D model (ADR-0102): Sight's 3D view context (FORMAT.md 3D ctx), the same data a studio drawing on a
 * model carries: the camera (position, target, field of view, quarter turns), the meshes hidden (by their index in
 * the viewer's mesh order), the explode amount and the animation pose.
 */
export interface ModelView {
  cam: { p: [number, number, number]; t: [number, number, number]; fov: number; turns: number };
  hidden?: number[];
  explode?: number;
  anim?: { clip: number; t: number };
}

/** Where on the item's media a client note was made: a frame of a picture or video, or a view of a 3D model. */
export type NoteFrame = MediaFrame | { field: string; view: ModelView };

/** The most hidden meshes a view may list (a model with more meshes is still shown; the view lists at most this many). */
export const MAX_VIEW_HIDDEN = 5000;
/** The largest coordinate a camera may have (a model in millimetres of a city block is far below it). */
const MAX_COORD = 1e9;

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const vec3 = (x: unknown): [number, number, number] | null =>
  Array.isArray(x) && x.length === 3 && x.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= MAX_COORD)
    ? [round6(x[0] as number), round6(x[1] as number), round6(x[2] as number)]
    : null;

/**
 * A 3D view in its stored form, or null when it is not one: every part is checked for type and range, numbers are
 * kept to six decimals, the hidden list is sorted and without repeats. Parts a view may lack are left out.
 */
export function modelView(value: unknown): ModelView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const cam = v.cam && typeof v.cam === "object" && !Array.isArray(v.cam) ? (v.cam as Record<string, unknown>) : null;
  if (!cam) return null;
  const p = vec3(cam.p);
  const t = vec3(cam.t);
  const fov = cam.fov === undefined || cam.fov === null ? 50 : cam.fov;
  const turns = cam.turns === undefined || cam.turns === null ? 0 : cam.turns;
  if (!p || !t || typeof fov !== "number" || !(fov >= 1 && fov <= 179)) return null;
  if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 0 || turns > 3) return null;
  const out: ModelView = { cam: { p, t, fov: round6(fov), turns } };
  if (v.hidden !== undefined && v.hidden !== null) {
    if (!Array.isArray(v.hidden) || v.hidden.length > MAX_VIEW_HIDDEN) return null;
    if (!v.hidden.every((i) => typeof i === "number" && Number.isInteger(i) && i >= 0 && i < 1e7)) return null;
    out.hidden = [...new Set(v.hidden as number[])].sort((a, b) => a - b);
  }
  if (v.explode !== undefined && v.explode !== null) {
    if (typeof v.explode !== "number" || !(v.explode >= 0 && v.explode <= 1)) return null;
    out.explode = round6(v.explode);
  }
  if (v.anim !== undefined && v.anim !== null) {
    const a = typeof v.anim === "object" && !Array.isArray(v.anim) ? (v.anim as Record<string, unknown>) : null;
    if (!a || typeof a.clip !== "number" || !Number.isInteger(a.clip) || a.clip < 0 || a.clip > 10000) return null;
    if (typeof a.t !== "number" || !(a.t >= 0 && a.t <= 1e7)) return null;
    out.anim = { clip: a.clip, t: round6(a.t) };
  }
  return out;
}

/** What the feedback service needs of file storage: signed URLs, and storing a client's picture. */
export interface FeedbackFiles {
  describe(fileId: number): Promise<Record<string, unknown> | null>;
  storeBytes(user: { id: number; isAdmin: boolean }, input: { name: string; mime: string; bytes: Buffer }): Promise<{ id: number; name: string; size: number | string; mime: string }>;
}

/** A note's attachment as a reader gets it: name, type, size and signed URLs (`preview` a browser shows). */
async function attachmentView(files: FeedbackFiles | null, value: unknown) {
  const id = value && typeof value === "object" ? Number((value as { id?: unknown }).id) : NaN;
  if (!files || !Number.isSafeInteger(id) || id < 1) return null;
  const f = await files.describe(id);
  if (!f) return null;
  const urls = (f.urls ?? {}) as Record<string, string>;
  const mime = String(f.mime ?? "");
  const picture = mime.startsWith("image/");
  return {
    name: String(f.name ?? ""),
    mime,
    size: Number(f.size) || 0,
    width: (f.width as number | null) ?? null,
    height: (f.height as number | null) ?? null,
    url: urls.original ?? null,
    preview: picture ? (urls.web ?? urls.original ?? urls.thumb ?? null) : null,
    thumb: picture ? (urls.thumb ?? urls.web ?? urls.original ?? null) : null,
  };
}

/** A stored frame as readers get it: a picture's or video's with its frame number, or a 3D view. */
function frameView(frame: unknown): (MediaFrame & { frame: number }) | { field: string; view: ModelView } | null {
  if (!frame || typeof frame !== "object") return null;
  const f = frame as Record<string, unknown>;
  if (f.view !== undefined) {
    const view = modelView(f.view);
    return typeof f.field === "string" && view ? { field: f.field, view } : null;
  }
  const t = Number(f.t);
  const fps = f.fps === null || f.fps === undefined ? null : Number(f.fps);
  if (typeof f.field !== "string" || !Number.isFinite(t)) return null;
  return { field: f.field, t, fps, frame: fps ? Math.round(t * fps) : 0 };
}

/** The drawing's file name: the one the client proposed, cleaned, with the extension of its type. */
export function pictureName(proposed: string | undefined, mime: string, fallback: string): string {
  const ext = PICTURE_TYPES[mime]?.ext ?? "";
  const base = String(proposed ?? "")
    .replace(/\.(png|jpe?g)$/i, "")
    .replace(/[\u0000-\u001f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${base || fallback}${ext}`;
}

/** Whether the bytes are what their type says (its signature), so a client cannot store anything else as a picture. */
export function isPicture(mime: string, bytes: Buffer): boolean {
  const t = PICTURE_TYPES[mime];
  return !!t && bytes.length > t.magic.length && t.magic.every((b, i) => bytes[i] === b);
}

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
function noteFields(n: ResolvedNotes, attachment = false): Set<string> {
  return new Set([n.anchor, n.body, n.audience, ...(n.subject ? [n.subject] : []), ...(n.replyTo ? [n.replyTo] : []), ...(attachment && n.attachment ? [n.attachment] : [])]);
}

function noteOp(n: ResolvedNotes, item: { type: string; id: number; projectId: number }, text: string, replyTo: number | null, attachment: number | null = null): WriteOp {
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
      // The write path checks the file was uploaded by the writer (ADR-0013).
      ...(n.attachment && attachment ? { [n.attachment]: { id: attachment } } : {}),
    },
  };
}

/** Lists the new note in the client thread, in the write's transaction, with its own journal event. */
function linkNote(item: { type: string; id: number; projectId: number }, group: number | null, author: number, frame: NoteFrame | null = null) {
  return async (client: pg.ClientBase, records: Array<{ type: string; id: number }>, journal: NewEvent[], noteType: string) => {
    const note = records.find((r) => r.type === noteType);
    if (!note) throw new Error("the client note was not written");
    await client.query("INSERT INTO client_notes (note_type, note_id, item_type, item_id, group_id, author_id, frame) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
      note.type,
      note.id,
      item.type,
      item.id,
      group,
      author,
      frame === null ? null : JSON.stringify(frame),
    ]);
    journal.push({
      entityType: CLIENT_NOTE_EVENT,
      entityId: note.id,
      op: "create",
      projectId: item.projectId,
      changes: { thread: [null, { note: { type: note.type, id: note.id }, item: { type: item.type, id: item.id }, group, author, ...(frame ? { frame } : {}) }] },
    });
  };
}

interface ThreadRow {
  noteType: string;
  noteId: number;
  group: number | null;
  author: { id: number; name: string; kind: string } | null;
  createdAt: string;
  frame: ReturnType<typeof frameView>;
}

async function threadRows(db: pg.Pool | pg.ClientBase, n: ResolvedNotes, item: EntityRef, groups: number[] | "all"): Promise<ThreadRow[]> {
  const r = await db.query(
    `SELECT cn.note_type, cn.note_id, cn.group_id, cn.created_at, cn.frame, u.id AS uid, u.name, u.kind FROM client_notes cn LEFT JOIN users u ON u.id = cn.author_id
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
    frame: frameView(x.frame),
  }));
}

/**
 * The thread's notes that are still client-visible: live, still about the item, audience still client. Read with
 * `access` when given (a studio reader sees what their rules allow), else as the system (for a client, who never reads
 * note records directly).
 */
async function visibleNotes(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, n: ResolvedNotes, item: EntityRef, rows: ThreadRow[], access?: Access) {
  const out = new Map<number, { text: string; replyTo: number | null; createdAt: string; attachment: unknown }>();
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
      // A studio reader's access leaves out an attachment field they may not see (rule 3).
      const attachment = n.attachment ? (f[n.attachment] ?? null) : null;
      out.set(rec.id, { text: String(f[n.body] ?? ""), replyTo: reply && reply.type === n.type ? Number(reply.id) : null, createdAt: rec.createdAt, attachment });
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

/** A client note's optional drawing: the picture file the client stored and where on the media it was drawn. */
export interface ClientDrawing {
  attachment: number | null;
  frame: NoteFrame | null;
}

export class FeedbackService {
  private readonly pool: pg.Pool;
  private readonly files: FeedbackFiles | null;
  constructor(pool: pg.Pool, files: FeedbackFiles | null = null) {
    this.pool = pool;
    this.files = files;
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
            frame: r.frame,
            attachment: v.attachment,
          };
        });
      // Signed URLs only for the notes this client reads (the thread rules above), and only for this response.
      for (const x of notes as Array<{ attachment: unknown }>) x.attachment = await attachmentView(this.files, x.attachment);
    }
    return { decision: d ? decision : null, notes: n ? notes : null, drawings: !!(n?.attachment && this.files) };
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
  async addClientNote(
    schema: LoadedSchema,
    sharing: ResolvedSharing,
    scope: ClientScope,
    access: Access,
    type: string,
    id: number,
    text: string,
    replyTo: number | null,
    drawing: ClientDrawing = { attachment: null, frame: null },
  ): Promise<WriteResult> {
    const { item, groups } = await this.clientItem(schema, sharing, scope, type, id);
    const n = sharing.notes;
    if (!n) throw new FeedbackError(404, "notes_off", "client notes are not set up");
    if (replyTo !== null && !n.replyTo) throw new FeedbackError(400, "invalid", "replies are not set up");
    const body = cleanText(text);
    const attachment = drawing.attachment;
    if (attachment !== null) await this.checkClientPicture(n, access.user.id, item, attachment);
    const frame = drawing.frame === null ? null : this.checkFrame(access, type, drawing.frame);
    const group = replyTo === null ? groups[0]! : await this.clientReplyGroup(schema, n, item, groups, replyTo);
    const write = clientFeedbackAccess(access, schema, sharing, { itemType: type, itemId: id, note: { fields: noteFields(n, attachment !== null), replyTo } });
    const link = linkNote(item, group, access.user.id, frame);
    const verify = async (c: pg.ClientBase, records: Array<{ type: string; id: number }>, journal: NewEvent[]) => {
      await link(c, records, journal, n.type);
      if (attachment === null) return;
      // The note claims the picture in its own transaction: a second note racing for it finds it used and fails.
      const note = records.find((r) => r.type === n.type)!;
      const claimed = await c.query("UPDATE client_pictures SET note_type = $1, note_id = $2 WHERE file_id = $3 AND user_id = $4 AND item_type = $5 AND item_id = $6 AND note_id IS NULL", [
        note.type,
        note.id,
        attachment,
        access.user.id,
        item.type,
        item.id,
      ]);
      if (!claimed.rowCount) throw new FeedbackError(400, "invalid", "that picture is already attached");
    };
    return applyBatch(this.pool, schema, access.user.id, [noteOp(n, item, body, replyTo, attachment)], write, { source: "client", verify });
  }

  /**
   * A client's drawing may only be a picture this client stored through the client route for this item (client_pictures),
   * not sent with a note yet. The write path checks the uploader again, and the note claims the picture, in the transaction.
   */
  private async checkClientPicture(n: ResolvedNotes, userId: number, item: EntityRef, fileId: number) {
    if (!n.attachment || !this.files) throw new FeedbackError(400, "drawings_off", "drawings are not set up");
    const r = await this.pool.query(
      `SELECT cp.note_id, f.mime FROM client_pictures cp JOIN files f ON f.id = cp.file_id
       WHERE cp.file_id = $1 AND cp.user_id = $2 AND cp.item_type = $3 AND cp.item_id = $4 AND f.uploaded_by = $2`,
      [fileId, userId, item.type, item.id],
    );
    const f = r.rows[0];
    if (!f || !CLIENT_PICTURE_TYPES.includes(String(f.mime))) throw new FeedbackError(400, "invalid", "no such picture of yours for this item");
    // A picture goes with one note: a second note cannot re-attach (or take over) one already sent.
    if (f.note_id !== null) throw new FeedbackError(400, "invalid", "that picture is already attached");
  }

  /**
   * Where a note or drawing was made: a file field of the item the client may see, and either a time with an optional
   * frame rate (a picture or a video) or a 3D view (ADR-0102).
   */
  private checkFrame(access: Access, type: string, frame: NoteFrame): NoteFrame {
    const f = access.schema.types.get(type)?.fields.get(frame.field);
    if (!f || (f.def.type !== "file" && f.def.type !== "image")) throw new FeedbackError(400, "invalid", `no media field "${frame.field}" on this item`);
    if ("view" in frame) {
      const view = modelView(frame.view);
      if (!view) throw new FeedbackError(400, "invalid", "the view must be a 3D camera (position, target, field of view, turns) with optional hidden meshes, explode and pose");
      return { field: frame.field, view };
    }
    if (!Number.isFinite(frame.t) || frame.t < 0 || frame.t > 1e7) throw new FeedbackError(400, "invalid", "the frame time must be seconds from the start");
    if (frame.fps !== null && (!Number.isFinite(frame.fps) || frame.fps <= 0 || frame.fps > 1000)) throw new FeedbackError(400, "invalid", "the frame rate must be between 0 and 1000");
    return { field: frame.field, t: Math.round(frame.t * 1e6) / 1e6, fps: frame.fps === null ? null : Math.round(frame.fps * 1e6) / 1e6 };
  }

  /**
   * Stores a client's flattened drawing for a note on a shared item: a PNG or JPEG, at most MAX_CLIENT_PICTURE bytes,
   * checked by its first bytes, through the storage adapters with the client's own upload limits (size, per day). It
   * is attached to nothing until the client sends the note with it (the client site stores it as part of sending).
   */
  async storeClientPicture(schema: LoadedSchema, sharing: ResolvedSharing, scope: ClientScope, user: User, type: string, id: number, mime: string, bytes: Buffer, name?: string) {
    await this.clientItem(schema, sharing, scope, type, id);
    if (!sharing.notes?.attachment || !this.files) throw new FeedbackError(404, "drawings_off", "drawings are not set up");
    if (bytes.length > MAX_CLIENT_PICTURE) throw new FeedbackError(413, "too_large", `a picture is at most ${MAX_CLIENT_PICTURE} bytes`);
    if (!isPicture(mime, bytes)) throw new FeedbackError(415, "invalid_picture", "send a PNG or JPEG picture");
    const f = await this.files.storeBytes({ id: user.id, isAdmin: false }, { name: pictureName(name, mime, `${type}-${id}-drawing`), mime, bytes });
    await this.pool.query("INSERT INTO client_pictures (file_id, user_id, item_type, item_id) VALUES ($1, $2, $3, $4)", [f.id, user.id, type, id]);
    return { id: Number(f.id), name: f.name, size: Number(f.size), mime: f.mime };
  }

  // --- The studio's side ----------------------------------------------------------------------

  /**
   * The client groups that see the item now: every client group of the item's project, when a container on the client
   * site there lists it (the rules of loadClientScope, so the studio is never told about a share no client sees).
   */
  async sharedWith(schema: LoadedSchema, sharing: ResolvedSharing, type: string, id: number, projectId: number | null, known?: Map<number, OnSiteContainer[]>): Promise<Array<{ id: number; name: string }>> {
    if (projectId === null || ![...sharing.containers.values()].some((c) => c.itemType === type)) return [];
    // `known` caches a project's containers across the items of one summary (containerFeedback).
    let all = known?.get(projectId);
    if (!all) {
      all = await containersOnSite(this.pool, schema, sharing, [projectId]);
      known?.set(projectId, all);
    }
    const onSite = all.filter((c) => c.spec.itemType === type);
    if (!onSite.some((c) => listedItems(c).includes(id))) return [];
    return this.projectGroups(projectId);
  }

  /** The client groups of a live project. */
  private async projectGroups(projectId: number): Promise<Array<{ id: number; name: string }>> {
    const r = await this.pool.query(
      `SELECT g.id, g.name FROM client_groups g JOIN "${tableFor(PROJECT_TYPE)}" p ON p.id = g.project_id AND p.deleted_at IS NULL WHERE g.project_id = $1 ORDER BY g.id`,
      [projectId],
    );
    return r.rows.map((g) => ({ id: Number(g.id), name: g.name as string }));
  }

  /** The feedback on an item as a studio reader sees it: every client thread note their rules let them read. */
  async studioFeedback(schema: LoadedSchema, sharing: ResolvedSharing, access: Access, type: string, id: number, known?: Map<number, OnSiteContainer[]>) {
    const rec = await readItem(this.pool, schema, type, id, access);
    if (!rec) throw new FeedbackError(404, "not_found", `${type} ${id} does not exist`);
    if (!sharing.items.has(type)) return { enabled: false as const };
    const groups = await this.sharedWith(schema, sharing, type, id, rec.projectId, known);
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
            frame: r.frame,
            attachment: v.attachment,
          };
        });
      for (const x of notes as Array<{ attachment: unknown }>) x.attachment = await attachmentView(this.files, x.attachment);
    }
    const canReply = !!n && access.rows(n.type, "create") !== "deny" && rec.projectId !== null;
    // A reply can carry a picture when the reader may set the attachment field (rule 3).
    const canAttach = canReply && !!n?.attachment && !!this.files && access.canEditField(n.type, n.attachment);
    return { enabled: true as const, sharedWith: groups, decision: d ? decision : null, notes: n ? notes : null, canReply, canAttach, noteType: n?.type ?? null };
  }

  /**
   * A studio reply to the client, with the studio user's own rights: in the thread of the replied note, or a new note
   * for one group the item is shared with, or for every one (`group` null). Always client-visible: that is what this
   * path is for; an internal note is any other note.
   */
  async studioReply(schema: LoadedSchema, sharing: ResolvedSharing, access: Access, type: string, id: number, text: string, replyTo: number | null, group: number | null, attachment: number | null = null): Promise<WriteResult> {
    if (access.user.kind === "client") throw new PermissionError("studio accounts only");
    const rec = await readItem(this.pool, schema, type, id, access);
    if (!rec || rec.projectId === null) throw new FeedbackError(404, "not_found", `${type} ${id} does not exist`);
    const n = sharing.notes;
    if (!n || !sharing.items.has(type)) throw new FeedbackError(404, "notes_off", "client notes are not set up for this item");
    if (replyTo !== null && !n.replyTo) throw new FeedbackError(400, "invalid", "replies are not set up");
    if (attachment !== null && !n.attachment) throw new FeedbackError(400, "drawings_off", "attachments are not set up for client notes");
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
    // The studio user's own rights: their role must let them set the attachment field, and the file must be theirs.
    return applyBatch(this.pool, schema, access.user.id, [noteOp(n, item, body, replyTo, attachment)], access, { verify: (c, records, journal) => link(c, records, journal, n.type) });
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
    const known = new Map<number, OnSiteContainer[]>();
    for (const ref of refs) {
      try {
        items.push({ type: ref.type, id: Number(ref.id), ...(await this.studioFeedback(schema, sharing, access, ref.type, Number(ref.id), known)) });
      } catch (e) {
        if (!(e instanceof FeedbackError && e.status === 404)) throw e;
      }
    }
    // Every client group of its project sees it while it is on the client site.
    const onSite = rec.projectId !== null && (await containersOnSite(this.pool, schema, sharing, [rec.projectId], { only: { type, id } })).length > 0;
    const sharedWith = onSite ? await this.projectGroups(rec.projectId!) : [];
    return { container: { type, id }, truncated: refs.length < list.filter((ref) => ref && ref.type === spec.itemType).length, sharedWith, items };
  }
}
