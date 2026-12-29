// Review notes mirrored into note records (ADR-0042). The review owns a note's content; its state and replies go both
// ways. Every mirror write is a diff of wanted against stored values, made in the transaction of the change that
// caused it, so a round trip ends after one pass and nothing is journaled twice.

import { randomBytes } from "node:crypto";
import type pg from "pg";
import { isEntityRef, type EntityRef } from "@coreline/shared";
import { PermissionError, type Access } from "../auth/permissions.ts";
import { applyOpsIn, WriteError, type OpResult, type WriteOp } from "../data/write.ts";
import { rowToRecord, selectColumns, type StoredRecord } from "../data/records.ts";
import { queryRecords } from "../data/query.ts";
import { EventBuffer } from "../journal.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { PROJECT_TYPE } from "../meta/meta.ts";
import { loadSettings } from "../settings.ts";
import { RC, type ReviewRow } from "./core.ts";
import { anchorFor, DEFAULT_NOTE_MIRROR, resolveFrames, resolveMirror, sightState, stateFor, statusFor, type NoteMirrorConfig, type ResolvedMirror } from "./mirror-config.ts";
import { loadRows, mergeReviewIn, resolveTarget, REVIEW_EVENT, ReviewError, reviewIdOf, type ResolvedTarget, type Target } from "./review.ts";

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const SUBJECT_MAX = 120;

/** The mirror as the settings and the schema define it now, or null when it is off or cannot run. */
export async function loadMirror(db: pg.ClientBase | pg.Pool, schema: LoadedSchema): Promise<ResolvedMirror | null> {
  const config = (await loadSettings(db))["review.noteMirror"] as NoteMirrorConfig;
  const r = resolveMirror(schema, config);
  return "mirror" in r ? r.mirror : null;
}

/** Whether the mirror runs, and why not. */
export async function mirrorStatus(
  pool: pg.Pool,
  schema: LoadedSchema,
): Promise<{ active: boolean; problem: string | null; config: NoteMirrorConfig; frames: ReturnType<typeof resolveFrames> & { type: string } }> {
  const config = (await loadSettings(pool))["review.noteMirror"] as NoteMirrorConfig;
  const r = resolveMirror(schema, config);
  // The note frame roles (ADR-0123) hold whether or not the mirror runs: the dailies box writes them too.
  return { active: "mirror" in r, problem: "problem" in r ? r.problem : null, config, frames: { type: config.type, ...resolveFrames(schema, config) } };
}

/** The time a review note was written on (`ctx.t`, seconds), or null (a picture, a 3D view, no time). */
function timeOf(data: Record<string, unknown> | undefined): number | null {
  const c = data && isObj(data.ctx) ? data.ctx : null;
  return c && typeof c.t === "number" && Number.isFinite(c.t) && c.t >= 0 ? c.t : null;
}

/**
 * How a reviewed file's times become source frames (ADR-0123): its frame rate (measured by the media worker) and the
 * reviewed record's first frame (`startFrame`, else 0). Null when the file has no rate.
 */
async function frameClock(c: pg.ClientBase, schema: LoadedSchema, m: ResolvedMirror, t: ResolvedTarget): Promise<{ fps: number; start: number } | null> {
  if (t.fileId === null) return null;
  const fps = Number((await c.query("SELECT fps FROM files WHERE id = $1", [t.fileId])).rows[0]?.fps);
  if (!(fps > 0)) return null;
  const key = resolveFrames(schema, m.config).startFrame[t.type];
  const type = schema.types.get(t.type);
  let start = 0;
  if (key && type) {
    const row = (await c.query(`SELECT ${selectColumns(type)} FROM "${type.table}" WHERE id = $1`, [t.id])).rows[0];
    const v = row ? rowToRecord(type, row).fields[key] : null;
    if (typeof v === "number" && Number.isFinite(v)) start = Math.round(v);
  }
  return { fps, start };
}

interface Link {
  noteType: string;
  rowId: string;
  replyId: string;
  noteId: number;
}
const linkKey = (rowId: string, replyId: string) => (replyId ? `${rowId}:${replyId}` : rowId);

async function linksOf(c: pg.ClientBase, reviewId: number, rowIds: string[]): Promise<Map<string, Link>> {
  const r = await c.query("SELECT note_type, row_id, reply_id, note_id FROM review_note_links WHERE review_id = $1 AND row_id = ANY($2::text[])", [reviewId, rowIds]);
  return new Map(
    r.rows.map((x) => [linkKey(x.row_id, x.reply_id), { noteType: x.note_type as string, rowId: x.row_id as string, replyId: x.reply_id as string, noteId: Number(x.note_id) }]),
  );
}

async function recordsOf(c: pg.ClientBase, m: ResolvedMirror, ids: number[]): Promise<Map<number, StoredRecord>> {
  if (!ids.length) return new Map();
  const r = await c.query(`SELECT ${selectColumns(m.type)} FROM "${m.type.table}" WHERE id = ANY($1::bigint[])`, [ids]);
  return new Map(r.rows.map((x) => {
    const rec = rowToRecord(m.type, x);
    return [rec.id, rec];
  }));
}

/** A note's text for the body: its text, else its picture texts, else an ellipsis (the body is required). */
function textOf(data: Record<string, unknown>): string {
  const text = typeof data.text === "string" ? data.text.trim() : "";
  if (text) return text;
  const caps = isObj(data.captions) ? Object.values(data.captions).filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];
  return caps.length ? caps.join("\n") : "…";
}
const firstLine = (s: string) => {
  const line = s.split("\n")[0]!.trim();
  return line.length > SUBJECT_MAX ? `${line.slice(0, SUBJECT_MAX - 1)}…` : line;
};
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The person an author name stands for: only the writer's own name maps to their person. Other names in review rows
 * are free text (Sight, a .srev, ADR-0037 "Author"), so they never become a person link: anyone with `write` could
 * otherwise make a note look written by somebody else.
 */
class Authors {
  private readonly targets: readonly string[];
  private readonly writer: { name: string; person: EntityRef | null } | null;
  constructor(targets: readonly string[], writer: { name: string; person: EntityRef | null } | null) {
    this.targets = targets;
    this.writer = writer;
  }

  person(name: unknown): EntityRef | null {
    if (typeof name !== "string" || !name || !this.writer || name !== this.writer.name || !this.writer.person) return null;
    return this.targets.includes(this.writer.person.type) ? this.writer.person : null;
  }
}

/** A body with its author's name in front when the record has no author person to show. */
const withName = (author: unknown, person: unknown, text: string) => (!isEntityRef(person) && typeof author === "string" && author ? `${author}: ${text}` : text);

async function writerOf(c: pg.ClientBase, actorId: number | null): Promise<{ name: string; person: EntityRef | null } | null> {
  if (actorId === null) return null;
  const u = (await c.query("SELECT login, name, person_type, person_id FROM users WHERE id = $1", [actorId])).rows[0];
  if (!u) return null;
  return { name: u.name || u.login, person: u.person_type ? { type: u.person_type, id: Number(u.person_id) } : null };
}

/** The people in the reviewed record's `notify` fields, who a new note is addressed to. */
async function recipients(c: pg.ClientBase, schema: LoadedSchema, m: ResolvedMirror, t: Target): Promise<EntityRef[]> {
  const fields = m.config.notify[t.type] ?? [];
  const type = schema.types.get(t.type);
  if (!fields.length || !type || !m.to) return [];
  const row = (await c.query(`SELECT ${selectColumns(type)} FROM "${type.table}" WHERE id = $1`, [t.id])).rows[0];
  if (!row) return [];
  const rec = rowToRecord(type, row);
  const targets = m.type.fields.get(m.to)!.def.targets ?? [];
  const out: EntityRef[] = [];
  for (const f of fields) {
    const v = rec.fields[f];
    for (const ref of Array.isArray(v) ? v : [v]) if (isEntityRef(ref) && targets.includes(ref.type) && !out.some((x) => x.type === ref.type && x.id === ref.id)) out.push({ type: ref.type, id: ref.id });
  }
  return out;
}

export interface MirrorContext {
  actorId: number | null;
  events: EventBuffer;
  /** The name the write stamped as author (the review's own clients): it stands for the writer. */
  author?: string | undefined;
  /** Links the caller made for records written in Coreline (a reply): their content is already the record's. */
  fresh?: ReadonlySet<string>;
}

/**
 * Mirrors the note rows a review write changed into note records: creates, updates, deletes and restores them and
 * their reply notes, adds their events to `ctx.events`, and returns the links it made (journaled with the review
 * event). `before` holds the stored copies; a row missing there counts as wholly changed (a re-mirror).
 */
export async function mirrorReviewRows(
  c: pg.ClientBase,
  schema: LoadedSchema,
  ctx: MirrorContext,
  t: ResolvedTarget,
  reviewId: number,
  changed: readonly ReviewRow[],
  before: ReadonlyMap<string, ReviewRow>,
): Promise<Record<string, { type: string; id: number }>> {
  const rows = changed.filter((r) => r.kind === "note" || before.get(r.id)?.kind === "note");
  if (!rows.length) return {};
  const m = await loadMirror(c, schema);
  if (!m) return {};
  const project = t.projectId;
  if (m.type.projectScoped && project === null) return {};
  if (project !== null && !schema.enabledIn(project, m.type.key)) return {};
  const anchor = anchorFor(m, t.type);
  if (!anchor) return {};
  const usable = (f: string | null): f is string => f !== null && (project === null || schema.fieldEnabledIn(project, m.type.key, f));
  if (!usable(m.body) || !usable(m.replyTo) || !usable(anchor)) return {};

  const links = await linksOf(c, reviewId, rows.map((r) => r.id));
  // Links made while the mirror wrote another type stay with those records; their rows are not mirrored again.
  const notes = await recordsOf(c, m, [...links.values()].filter((l) => l.noteType === m.type.key).map((l) => l.noteId));
  const found = await writerOf(c, ctx.actorId);
  const writer = found && ctx.author !== undefined ? { ...found, name: ctx.author } : found;
  // The writer's own name stands for them; other names (Sight, a .srev) are matched to one active user if they can be.
  const authors = new Authors((m.author && m.type.fields.get(m.author)?.def.targets) || [], writer);
  let to: EntityRef[] | null = null;
  const toOf = async () => (to ??= await recipients(c, schema, m, t));
  // The note's frame (ADR-0123): read once per write, only when a note with a time needs it.
  let clock: { fps: number; start: number } | null | undefined;
  const frameOf = async (data: Record<string, unknown>) => {
    const at = m.frame ? timeOf(data) : null;
    if (at === null) return null;
    if (clock === undefined) clock = await frameClock(c, schema, m, t);
    return clock ? clock.start + Math.round(at * clock.fps) : null;
  };

  const ops: WriteOp[] = [];
  /** The link each create makes, by op index. */
  const creates = new Map<number, { rowId: string; replyId: string }>();
  /** The review row each operation is for, by op index (error messages). */
  const rowOf = new Map<number, string>();
  let current = "";
  const push = (op: WriteOp, link?: { rowId: string; replyId: string }) => {
    if (link) creates.set(ops.length, link);
    rowOf.set(ops.length, current);
    ops.push(op);
  };
  const base = () => ({ ...(project !== null && m.type.projectScoped ? { project: { type: PROJECT_TYPE, id: project } } : {}), [anchor]: { type: t.type, id: t.id } });
  const set = (fields: Record<string, unknown>, key: string | null, value: unknown) => {
    if (usable(key)) fields[key] = value;
  };
  /** Brings a deleted note back, then the update the caller asks for. */
  const updateNote = (note: StoredRecord, fields: Record<string, unknown>) => {
    if (note.deleted) push({ op: "restore", type: m.type.key, id: note.id });
    if (Object.keys(fields).length) push({ op: "update", type: m.type.key, id: note.id, fields });
  };
  const deleteNote = (note: StoredRecord | undefined) => {
    if (note && !note.deleted) push({ op: "delete", type: m.type.key, id: note.id });
  };

  for (const row of rows) {
    current = row.id;
    const old = before.get(row.id);
    const live = row.kind === "note" && row.deleted_at == null;
    const link = links.get(linkKey(row.id, ""));
    if (link && link.noteType !== m.type.key) continue;
    const note = link ? notes.get(link.noteId) : undefined;
    const replies = Array.isArray(row.data.replies) ? row.data.replies.filter((x): x is Record<string, unknown> => isObj(x) && typeof x.id === "string" && !x.event) : [];
    if (!live) {
      // A deleted review note takes its record and reply records with it.
      deleteNote(note);
      for (const l of links.values()) if (l.rowId === row.id && l.replyId) deleteNote(notes.get(l.noteId));
      continue;
    }
    const authorPerson = authors.person(row.data.author);
    const text = textOf(row.data);
    // The text or its author changed in the review (or nothing is stored to compare): the body is written again.
    const contentChanged = !old || old.kind !== "note" || textOf(old.data) !== text || old.data.author !== row.data.author || timeOf(old.data) !== timeOf(row.data);
    const subject = firstLine(typeof row.data.text === "string" && row.data.text.trim() ? row.data.text : text);
    const state = sightState(row.data);
    const stateChanged = !old || old.kind !== "note" || old.deleted_at != null || sightState(old.data) !== state;
    let parentRef: EntityRef | { type: string; ref: string };
    let parentSubject = subject;
    let parentTo: EntityRef[] = [];
    if (link && !note) continue; // linked to a record that no longer exists: never re-created under the same link
    if (!note) {
      const fields: Record<string, unknown> = { ...m.config.set, ...base() };
      set(fields, m.body, withName(row.data.author, authorPerson, text));
      set(fields, m.subject, subject);
      set(fields, m.status, statusFor(m.config, state, null));
      // Set even when nobody matches: an author field defaulting to "me" must not credit the writer (ADR-0044).
      set(fields, m.author, authorPerson ?? null);
      const frame = await frameOf(row.data);
      if (frame !== null) set(fields, m.frame, frame);
      parentTo = (await toOf()).filter((p) => !(authorPerson && p.type === authorPerson.type && p.id === authorPerson.id));
      if (parentTo.length) set(fields, m.to, parentTo);
      const ref = `n${ops.length}`;
      push({ op: "create", type: m.type.key, ref, fields }, { rowId: row.id, replyId: "" });
      parentRef = { type: m.type.key, ref };
    } else {
      const fields: Record<string, unknown> = {};
      const want = (key: string | null, value: unknown) => {
        if (usable(key) && !sameValue(note.fields[key], value)) fields[key] = value;
      };
      // Who writes now does not change the body: the name goes in front only when the record shows no author.
      if (contentChanged || note.deleted) {
        want(m.body, withName(row.data.author, m.author ? note.fields[m.author] : null, text));
        want(m.subject, subject);
        if (m.frame) {
          want(m.frame, await frameOf(row.data));
          want(m.frameEnd, null);
        }
      }
      if (stateChanged || note.deleted) want(m.status, statusFor(m.config, state, m.status ? note.fields[m.status] : null));
      updateNote(note, fields);
      parentRef = { type: m.type.key, id: note.id };
      if (m.subject && typeof note.fields[m.subject] === "string") parentSubject = String(note.fields[m.subject]);
      parentTo = m.to && Array.isArray(note.fields[m.to]) ? (note.fields[m.to] as EntityRef[]) : [];
    }
    const parentAuthor = note && m.author && isEntityRef(note.fields[m.author]) ? (note.fields[m.author] as EntityRef) : authorPerson;
    for (const reply of replies) {
      const rl = links.get(linkKey(row.id, reply.id as string));
      const rnote = rl ? notes.get(rl.noteId) : undefined;
      if (reply.deleted) {
        deleteNote(rnote);
        continue;
      }
      const rAuthor = authors.person(reply.author);
      const rText = typeof reply.text === "string" && reply.text.trim() ? reply.text.trim() : "…";
      if (rnote) {
        const was = old && Array.isArray(old.data.replies) ? old.data.replies.find((x) => isObj(x) && x.id === reply.id) : undefined;
        const replyChanged = !isObj(was) || was.text !== reply.text || was.author !== reply.author || !!was.deleted;
        const rBody = withName(reply.author, m.author ? rnote.fields[m.author] : null, rText);
        const fields: Record<string, unknown> = {};
        if (usable(m.body) && (replyChanged || rnote.deleted) && !ctx.fresh?.has(linkKey(row.id, reply.id as string)) && !sameValue(rnote.fields[m.body], rBody)) fields[m.body] = rBody;
        updateNote(rnote, fields);
        continue;
      }
      if (rl) continue; // linked to a record that no longer exists: never re-created under the same link
      const fields: Record<string, unknown> = { ...m.config.set, ...base(), [m.replyTo]: parentRef };
      set(fields, m.body, withName(reply.author, rAuthor, rText));
      set(fields, m.subject, parentSubject.startsWith("Re: ") ? parentSubject : `Re: ${parentSubject}`);
      set(fields, m.author, rAuthor ?? null);
      // The thread's people: the note's addressees and its author, without the one replying.
      const people = [...parentTo, ...(parentAuthor ? [parentAuthor] : [])].filter(
        (p, i, all) => !(rAuthor && p.type === rAuthor.type && p.id === rAuthor.id) && all.findIndex((x) => x.type === p.type && x.id === p.id) === i,
      );
      if (people.length) set(fields, m.to, people);
      push({ op: "create", type: m.type.key, fields }, { rowId: row.id, replyId: reply.id as string });
    }
  }
  if (!ops.length) return {};
  // A derived write: checked by nobody, made as the review's writer (ADR-0042). Its errors name the review note, not
  // an operation the caller never sent.
  let results: OpResult[];
  try {
    results = await applyOpsIn(c, schema, ctx.actorId, ops, undefined);
  } catch (e) {
    if (!(e instanceof WriteError) && (e as { code?: string }).code !== "23505") throw e;
    const op = e instanceof WriteError ? ops[e.index] : undefined;
    const row = e instanceof WriteError ? (rowOf.get(e.index) ?? "?") : "?";
    throw new ReviewError(400, `review note ${row} could not be mirrored into ${op?.type ?? m.type.key} records: ${(e as Error).message}`);
  }
  const made: Record<string, { type: string; id: number }> = {};
  for (const [i, r] of results.entries()) {
    if (r.event) ctx.events.add(r.event);
    const l = creates.get(i);
    if (!l) continue;
    await c.query("INSERT INTO review_note_links (review_id, row_id, reply_id, note_type, note_id) VALUES ($1, $2, $3, $4, $5)", [reviewId, l.rowId, l.replyId, m.type.key, r.record.id]);
    made[linkKey(l.rowId, l.replyId)] = { type: m.type.key, id: r.record.id };
  }
  return made;
}

// --- Note → review ---------------------------------------------------------------------------------

interface NoteLink extends Link {
  reviewId: number;
}

const hexId = () => randomBytes(8).toString("hex");

/**
 * Called by the record write path (applyBatch) for every batch, before its events are appended. A batch that
 * touches mirrored notes sends a status change and new replies back to their review, in the same transaction;
 * changes of fields the review owns, and deleting or restoring a mirrored note, are refused (ADR-0042).
 */
export async function noteWriteHook(
  c: pg.ClientBase,
  schema: LoadedSchema,
  access: Access | undefined,
  actorId: number | null,
  ops: readonly WriteOp[],
  results: readonly OpResult[],
  events: EventBuffer,
): Promise<void> {
  // One indexed lookup of the records the batch names; most batches stop here. The settings are read only when a
  // create could be a reply to a mirrored note.
  let m = ops.some((o) => o.op === "create") ? await loadMirror(c, schema) : null;
  const parentOf = (r: OpResult) =>
    m && r.record.type === m.type.key && isEntityRef(r.record.fields[m.replyTo]) ? (r.record.fields[m.replyTo] as EntityRef) : null;
  const named: EntityRef[] = [];
  ops.forEach((o, i) => {
    if (o.op !== "create") named.push({ type: o.type, id: o.id });
    else if (o.type === m?.type.key) {
      const p = parentOf(results[i]!);
      if (p) named.push(p);
    }
  });
  if (!named.length) return;
  const found = await c.query(
    `SELECT l.note_type, l.review_id, l.row_id, l.reply_id, l.note_id FROM review_note_links l
     JOIN unnest($1::text[], $2::bigint[]) AS n(type, id) ON n.type = l.note_type AND n.id = l.note_id`,
    [named.map((n) => n.type), named.map((n) => n.id)],
  );
  if (!found.rowCount) return;
  const links = new Map<string, NoteLink>(
    found.rows.map((x) => [`${x.note_type}:${x.note_id}`, { reviewId: Number(x.review_id), noteType: x.note_type as string, rowId: x.row_id as string, replyId: x.reply_id as string, noteId: Number(x.note_id) }]),
  );
  const linkOf = (type: string, id: number) => links.get(`${type}:${id}`);
  m ??= await loadMirror(c, schema);
  // With the mirror off, the fields the configuration names stay the review's all the same.
  const config = m?.config ?? ((await loadSettings(c))["review.noteMirror"] as NoteMirrorConfig);
  // The mirror can be off while links exist: the links alone keep what the review owns from being changed here.
  const mine = ops.map((o, i) => ({ o, i })).filter(({ o, i }) => (o.op === "create" ? parentOf(results[i]!) !== null : linkOf(o.type, o.id) !== undefined));
  /** Per review row: the new state and the replies to add. */
  const perRow = new Map<string, { index: number; type: string; reviewId: number; rowId: string; state: string | null; replies: { id: string; text: string; noteId: number }[] }>();
  const entry = (l: NoteLink, index: number, type: string) => {
    const k = `${l.reviewId}:${l.rowId}`;
    let e = perRow.get(k);
    if (!e) perRow.set(k, (e = { index, type, reviewId: l.reviewId, rowId: l.rowId, state: null, replies: [] }));
    return e;
  };
  for (const { o, i } of mine) {
    const r = results[i]!;
    if (o.op === "delete" || o.op === "restore") {
      throw new WriteError(i, `${o.type} ${o.id} mirrors a review note; ${o.op === "delete" ? "delete" : "restore"} it on the review screen`);
    }
    if (o.op === "update") {
      const l = linkOf(o.type, o.id)!;
      if (!r.event) continue;
      const f = config.fields;
      const frames = m ? [m.frame, m.frameEnd] : [f.frame === undefined ? DEFAULT_NOTE_MIRROR.fields.frame : f.frame, f.frameEnd === undefined ? DEFAULT_NOTE_MIRROR.fields.frameEnd : f.frameEnd];
      const owned = new Set(["project", f.body, f.subject, f.author, f.replyTo, ...frames, ...config.anchors, ...(m ? anchorsOf(m, r.before) : [])].filter((x): x is string => !!x));
      const bad = Object.keys(r.event.changes).find((k) => owned.has(k));
      if (bad) throw new WriteError(i, `mirrors a review note; change it on the review screen`, bad);
      if (m?.status && m.status in r.event.changes && !l.replyId) {
        const state = stateFor(m.config, r.record.fields[m.status]);
        if (state) entry(l, i, o.type).state = state;
      }
      continue;
    }
    // A reply to a mirrored note (or to one of its replies, Sight threads are flat) joins the review's thread.
    const p = parentOf(r);
    const l = p ? linkOf(p.type, p.id) : undefined;
    if (!l || !m) continue;
    const body = r.record.fields[m.body];
    entry(l, i, o.type).replies.push({ id: hexId(), text: typeof body === "string" ? body : "", noteId: r.record.id });
  }
  if (!perRow.size) return;

  const writer = await writerOf(c, actorId);
  const name = access ? access.user.name || access.user.login : (writer?.name ?? "");
  const now = Date.now();
  const byReview = new Map<number, typeof perRow extends Map<string, infer V> ? V[] : never>();
  for (const e of perRow.values()) byReview.set(e.reviewId, [...(byReview.get(e.reviewId) ?? []), e]);
  // Reviews before records is the order every path takes (applyBatch locked the reviews of updated notes already).
  await lockReviews(c, [...byReview.keys()]);
  for (const [reviewId, list] of byReview) {
    const rv = (await c.query("SELECT record_type, record_id, field FROM reviews WHERE id = $1", [reviewId])).rows[0];
    const target: Target = { type: rv.record_type, id: Number(rv.record_id), field: rv.field };
    const stored = new Map((await loadRows(c, reviewId, { ids: list.map((e) => e.rowId), statusRows: false })).map((r) => [r.id, r]));
    const incoming: ReviewRow[] = [];
    const preLinks: Record<string, { type: string; id: number }> = {};
    for (const e of list) {
      const row = stored.get(e.rowId);
      if (!row || row.deleted_at != null || row.kind !== "note") throw new WriteError(e.index, `the review note this ${e.type} mirrors was deleted`);
      const data = { ...row.data };
      const replies = Array.isArray(data.replies) ? [...data.replies] : [];
      if (e.state && e.state !== sightState(data)) {
        data.status = e.state;
        // Later than the stored stamp, so the merge takes it even when a reviewer's clock ran ahead of ours.
        data.status_at = Math.max(now, RC.stamp(data.status_at) + 1);
        replies.push({ id: hexId(), event: e.state, author: name, created: now });
      }
      for (const x of e.replies) {
        replies.push({ id: x.id, text: x.text, author: name, created: now });
        // Linked before the merge, so the mirror finds the record and does not make a second one.
        await c.query("INSERT INTO review_note_links (review_id, row_id, reply_id, note_type, note_id) VALUES ($1, $2, $3, $4, $5)", [reviewId, e.rowId, x.id, e.type, x.noteId]);
        preLinks[linkKey(e.rowId, x.id)] = { type: e.type, id: x.noteId };
      }
      if (replies.length !== (Array.isArray(row.data.replies) ? row.data.replies.length : 0)) incoming.push({ ...row, data: { ...data, replies } });
    }
    if (!incoming.length && !Object.keys(preLinks).length) continue;
    try {
      await mergeReviewIn(c, schema, { access: access ?? null, actorId, events, links: preLinks }, target, { rows: incoming, deleted: [], author: name, now });
    } catch (e) {
      if (e instanceof ReviewError && (e.status === 403 || e.status === 404)) throw new PermissionError(`you may not change the review this note mirrors: ${e.message}`);
      throw e;
    }
  }
}

/** Locks reviews in id order, the order every writer takes them in. */
async function lockReviews(c: pg.ClientBase, ids: number[]): Promise<void> {
  if (ids.length) await c.query("SELECT id FROM reviews WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE", [ids]);
}

/**
 * Called by applyBatch before its operations: locks the reviews of mirrored notes the batch changes, so a note
 * write takes the review before the note, as a review write does (it locks the review, then writes the notes).
 */
export async function lockMirroredReviews(c: pg.ClientBase, ops: readonly WriteOp[]): Promise<void> {
  const named = ops.filter((o) => o.op !== "create") as Array<{ type: string; id: number }>;
  if (!named.length) return;
  const r = await c.query(
    `SELECT DISTINCT l.review_id FROM review_note_links l JOIN unnest($1::text[], $2::bigint[]) AS n(type, id) ON n.type = l.note_type AND n.id = l.note_id`,
    [named.map((n) => n.type), named.map((n) => n.id)],
  );
  await lockReviews(c, r.rows.map((x) => Number(x.review_id)));
}

/** The anchor the mirror chose for a note's record: the anchor fields that point at a record. */
function anchorsOf(m: ResolvedMirror, before: StoredRecord | null): string[] {
  if (!before) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(before.fields)) if (isEntityRef(v) && anchorFor(m, v.type) === k) out.push(k);
  return out;
}

// --- Whole reviews and sources --------------------------------------------------------------------

/** Mirrors every note of one review again (notes written before the mirror was on, or after its settings changed). */
export async function remirrorReview(pool: pg.Pool, schema: LoadedSchema, access: Access, target: Target): Promise<{ seq: number | null; notes: number }> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const t = await resolveTarget(c, schema, access, target, "write");
    if (!t.caps.includes("write")) throw new ReviewError(403, `you may not change the review of ${t.type} ${t.id} (needs "write")`);
    if (!(await loadMirror(c, schema))) throw new ReviewError(409, "the review note mirror is off or does not fit the schema (coreline review mirror-config)");
    const reviewId = await reviewIdOf(c, t);
    if (reviewId === null) {
      await c.query("COMMIT");
      return { seq: null, notes: 0 };
    }
    await c.query("SELECT 1 FROM reviews WHERE id = $1 FOR UPDATE", [reviewId]);
    const rows = await loadRows(c, reviewId);
    const events = new EventBuffer();
    const links = await mirrorReviewRows(c, schema, { actorId: access.user.id, events }, t, reviewId, rows, new Map());
    const notes = new Set(events.events.map((e) => e.entityId)).size;
    if (Object.keys(links).length) {
      events.add({ entityType: REVIEW_EVENT, entityId: reviewId, op: "update", projectId: t.projectId, changes: { target: { type: t.type, id: t.id, field: t.field }, rows: {}, notes: Object.fromEntries(Object.entries(links).map(([k, v]) => [k, [null, v]])) } });
    }
    const seq = await events.flush(c, access.user.id);
    await c.query("COMMIT");
    return { seq: seq?.last ?? null, notes };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** The most takes a stored comparison names (ADR-0111): the file, 12 other takes and 12 screening items. */
const MAX_COMPARE = 25;
const ASSET_ID = /^([a-z][a-z0-9_]{0,39})\/([1-9][0-9]{0,15})\/([a-z][a-z0-9_]{0,39})$/;

/**
 * The takes a note written in Sight's version compare names (FORMAT.md `compare.ids`, Coreline asset ids
 * `type/id/field`), each once, in layer order, without the ones this user cannot see; null when fewer than two remain.
 */
async function compareOf(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  data: Record<string, unknown>,
): Promise<{ takes: Target[]; at: number | null } | null> {
  const c = data.compare;
  if (!isObj(c) || !Array.isArray(c.ids)) return null;
  const refs: Target[] = [];
  for (const x of c.ids) {
    const m = typeof x === "string" ? ASSET_ID.exec(x) : null;
    if (!m || refs.length >= MAX_COMPARE) continue;
    const t = { type: m[1]!, id: Number(m[2]), field: m[3]! };
    if (Number.isSafeInteger(t.id) && !refs.some((r) => r.type === t.type && r.id === t.id && r.field === t.field)) refs.push(t);
  }
  if (refs.length < 2) return null;
  const seen = await Promise.all(refs.map((t) => resolveTarget(pool, schema, access, t, "read").then(() => true, (e) => {
    if (e instanceof ReviewError) return false;
    throw e;
  })));
  const takes = refs.filter((_, i) => seen[i]);
  if (takes.length < 2) return null;
  const ctx = isObj(data.ctx) ? data.ctx : null;
  const at = ctx && typeof ctx.t === "number" && Number.isFinite(ctx.t) && ctx.t >= 0 ? ctx.t : null;
  return { takes, at };
}

/**
 * The review a mirrored note comes from, if the user may see both; 404 otherwise. A note written in the version compare
 * also gives the comparison's takes the user can see and the note's frame (`compare`, ADR-0111).
 */
export async function noteSource(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  noteType: string,
  noteId: number,
): Promise<{ type: string; id: number; field: string; row: string; reply: string | null; compare?: { takes: Target[]; at: number | null } }> {
  const notFound = () => new ReviewError(404, `${noteType} ${noteId} is not a mirrored review note`);
  if (!access.schema.types.has(noteType) || access.rows(noteType, "view") === "deny") throw notFound();
  const seen = await queryRecords(pool, schema, { type: noteType, filter: { field: "id", op: "is", value: noteId }, limit: 1 }, access);
  if (!seen.records.length) throw notFound();
  const r = (
    await pool.query(
      `SELECT l.row_id, l.reply_id, v.record_type, v.record_id, v.field, r.data FROM review_note_links l JOIN reviews v ON v.id = l.review_id
       LEFT JOIN review_rows r ON r.review_id = l.review_id AND r.id = l.row_id AND r.kind = 'note'
       WHERE l.note_type = $1 AND l.note_id = $2`,
      [noteType, noteId],
    )
  ).rows[0];
  if (!r) throw notFound();
  const target = { type: r.record_type as string, id: Number(r.record_id), field: r.field as string };
  await resolveTarget(pool, schema, access, target, "read").catch((e) => {
    throw e instanceof ReviewError ? notFound() : e;
  });
  const compare = isObj(r.data) ? await compareOf(pool, schema, access, r.data) : null;
  return { ...target, row: r.row_id, reply: r.reply_id || null, ...(compare ? { compare } : {}) };
}
