// The review layer (ADR-0037): FORMAT.md v1 rows per file field of a record, merged by Sight's mergeRows, with
// permissions from the record and its field, and a journal event per write that changes something.

import { createHash } from "node:crypto";
import type pg from "pg";
import { FILE_TYPES } from "@coreline/shared";
import { REVIEW_CAPS, type Access, type ReviewCap } from "../auth/permissions.ts";
import type { FileService } from "../files/files.ts";
import { compileFilter } from "../filter/compile.ts";
import { appendEvents, EventBuffer, notifyEvents } from "../journal.ts";
import { mirrorReviewRows } from "./mirror.ts";
import { queryRecords } from "../data/query.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { RC, ROW_COLUMNS, type MergeStats, type ReviewRow, type ReviewTombstone } from "./core.ts";

/** Journal entity type of review events (system types start with "_"). */
export const REVIEW_EVENT = "_review";
export const MAX_ROWS = 10_000;
/** Largest `data` of one row, as JSON. */
export const MAX_ROW_DATA = 1024 * 1024;
/** Largest total of rows' `data` in one write, as JSON: a journal event holds two copies of each. */
export const MAX_WRITE_DATA = 16 * 1024 * 1024;
/** Row and shot ids in URLs: FORMAT.md's 16 hex chars, in either case (stored lower-cased). */
export const ID_PATTERN = "^[0-9a-fA-F]{16}$";
const HEX_ID = /^[0-9a-f]{16}$/;
const INT32 = 2 ** 31;

export class ReviewError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A review: one file field of one record. */
export interface Target {
  type: string;
  id: number;
  field: string;
}

export interface ResolvedTarget extends Target {
  projectId: number | null;
  /** The file the field holds now, if any. */
  fileId: number | null;
  /** What the user may do with this review (ADR-0039). */
  caps: ReviewCap[];
}

export interface ShotView {
  file: number;
  url: string | null;
  mime: string | null;
  width: number | null;
  height: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The id a row is stored under: mergeRows lower-cases hex ids. */
export function rowKey(id: string): string {
  return id.toLowerCase();
}

/**
 * Gives rows and tombstones whose ids are not FORMAT.md's 16 hex chars a stable derived id, as Sight's import does
 * (`sha1("anno-import:<asset>:<id>")[:16]`, here with the review as the asset), and points `data.note` links at it.
 * The same package gives the same ids every time.
 */
export function rederiveIds(t: Target, rows: readonly unknown[], deleted: readonly unknown[]): { rows: unknown[]; deleted: unknown[] } {
  const map = new Map<string, string>();
  const idOf = (v: unknown): string | null => (typeof v === "string" || typeof v === "number" ? String(v) : null);
  const derive = (id: string) => {
    if (HEX_ID.test(id.toLowerCase())) return id;
    let d = map.get(id);
    if (!d) {
      d = createHash("sha1").update(`anno-import:coreline:${t.type}:${t.id}:${t.field}:${id}`).digest("hex").slice(0, 16);
      map.set(id, d);
    }
    return d;
  };
  const outRows = rows.map((r) => {
    if (!isObj(r)) return r;
    const id = idOf(r.id);
    return id === null || id === "" ? r : { ...r, id: derive(id) };
  });
  const outDeleted = deleted.map((d) => {
    if (!isObj(d)) return d;
    const id = idOf(d.id);
    return id === null || id === "" ? d : { ...d, id: derive(id) };
  });
  if (map.size === 0) return { rows: outRows, deleted: outDeleted };
  return {
    rows: outRows.map((r) => (isObj(r) && isObj(r.data) && typeof r.data.note === "string" && map.has(r.data.note) ? { ...r, data: { ...r.data, note: map.get(r.data.note) } } : r)),
    deleted: outDeleted,
  };
}

/**
 * Checks that the user may read (or write) the review: the record is visible to them and not deleted, the field is
 * a file field in their view of the schema, and for writing, the record matches their edit condition and the field is
 * editable for them. What they cannot see answers 404, what they see but may not change answers 403.
 */
export async function resolveTarget(db: pg.ClientBase | pg.Pool, schema: LoadedSchema, access: Access, t: Target, mode: "read" | "write"): Promise<ResolvedTarget> {
  const def = access.schema.types.get(t.type)?.fields.get(t.field)?.def;
  if (!def || !FILE_TYPES.has(def.type)) throw new ReviewError(404, `no file field "${t.field}" on ${t.type}`);
  if (access.rows(t.type, "view") === "deny") throw new ReviewError(404, `${t.type} ${t.id} does not exist`);
  const res = await queryRecords(db, schema, { type: t.type, filter: { field: "id", op: "is", value: t.id }, limit: 1 }, access);
  const record = res.records[0];
  if (!record) throw new ReviewError(404, `${t.type} ${t.id} does not exist`);
  // The review capabilities that hold on this record (ADR-0039).
  const caps: ReviewCap[] = [];
  for (const cap of REVIEW_CAPS) {
    const cond = access.reviewRows(t.type, t.field, cap);
    if (cond !== "deny" && (cond === null || (await matches(db, schema, t, cond)))) caps.push(cap);
  }
  // A review the user may not view is hidden like anything else they cannot see.
  if (!caps.includes("view")) throw new ReviewError(404, `no review on ${t.type} ${t.id} ${t.field}`);
  if (mode === "write" && caps.length === 1) throw new ReviewError(403, `you may not change the review of ${t.type} ${t.id}`);
  const value = record.fields[t.field] as { id?: unknown } | null | undefined;
  return { ...t, projectId: record.projectId, fileId: typeof value?.id === "number" ? value.id : null, caps };
}

async function matches(db: pg.ClientBase | pg.Pool, schema: LoadedSchema, t: Target, cond: Exclude<ReturnType<Access["rows"]>, null | "deny">): Promise<boolean> {
  const type = schema.types.get(t.type)!;
  const compiled = compileFilter(cond, schema.storage, { alias: "t", entityType: t.type, paramOffset: 1 });
  const r = await db.query(`SELECT 1 FROM "${type.table}" t WHERE t.id = $1 AND ${compiled.sql}`, [t.id, ...compiled.params]);
  return r.rowCount === 1;
}

// --- Reading -------------------------------------------------------------------------------------

const SELECT = ROW_COLUMNS.join(", ");

function fromDb(r: Record<string, unknown>): ReviewRow {
  return {
    id: r.id as string,
    kind: r.kind as string,
    shape_kind: (r.shape_kind as string | null) ?? null,
    x: r.x as number | null,
    y: r.y as number | null,
    w: r.w as number | null,
    h: r.h as number | null,
    rotation: r.rotation as number,
    z_index: r.z_index as number,
    color: (r.color as string | null) ?? null,
    locked: r.locked as number,
    data: r.data as Record<string, unknown>,
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
    deleted_at: r.deleted_at == null ? null : Number(r.deleted_at),
  };
}

/** Journal seqs after `since`, up to `until` (default: no limit). */
export interface SeqRange {
  since: number;
  until?: number;
}

/** The review's id, or null before its first write. */
export async function reviewIdOf(db: pg.ClientBase | pg.Pool, t: Target): Promise<number | null> {
  const r = await db.query("SELECT id FROM reviews WHERE record_type = $1 AND record_id = $2 AND field = $3", [t.type, t.id, t.field]);
  return r.rows[0] ? Number(r.rows[0].id) : null;
}

/** Creates the review on its first write and locks it for the transaction: writes to one review run one at a time. */
async function lockReview(c: pg.ClientBase, t: Target): Promise<number> {
  const find = () => c.query("SELECT id FROM reviews WHERE record_type = $1 AND record_id = $2 AND field = $3 FOR UPDATE", [t.type, t.id, t.field]);
  let r = await find();
  if (!r.rowCount) {
    // Two first writes at once: the second waits on the unique index, then finds the first one's row.
    await c.query("INSERT INTO reviews (record_type, record_id, field) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [t.type, t.id, t.field]);
    r = await find();
  }
  return Number(r.rows[0].id);
}

/**
 * Rows of a review, tombstones included: all of them, those with the given ids (and every status row), or those
 * changed after a journal seq.
 */
export async function loadRows(db: pg.ClientBase | pg.Pool, reviewId: number, only?: { ids: string[]; statusRows: boolean } | SeqRange): Promise<ReviewRow[]> {
  const params: unknown[] = [reviewId];
  let extra = "";
  if (only && "ids" in only) {
    params.push(only.ids);
    extra = ` AND (id = ANY($2::text[])${only.statusRows ? " OR kind = 'status'" : ""})`;
  } else if (only) {
    params.push(only.since, only.until ?? Number.MAX_SAFE_INTEGER);
    extra = " AND seq > $2 AND seq <= $3";
  }
  const r = await db.query(`SELECT ${SELECT} FROM review_rows WHERE review_id = $1${extra} ORDER BY z_index, created_at, id`, params);
  return r.rows.map(fromDb);
}

/** Live rows without `deleted_at`, and tombstones, as a client reads them. */
export function splitRows(rows: readonly ReviewRow[]): { rows: ReviewRow[]; deleted: ReviewTombstone[] } {
  const live: ReviewRow[] = [];
  const deleted: ReviewTombstone[] = [];
  for (const r of rows) {
    if (r.deleted_at != null) deleted.push({ id: r.id, deleted_at: r.deleted_at });
    else {
      const { deleted_at: _gone, ...rest } = r;
      live.push(rest);
    }
  }
  return { rows: live, deleted };
}

/** Shot ids → file ids of a review: all of them, some, or those added in a range of journal seqs. */
export async function loadShots(db: pg.ClientBase | pg.Pool, reviewId: number, only?: string[] | SeqRange): Promise<Map<string, number>> {
  const extra = Array.isArray(only) ? " AND shot_id = ANY($2::text[])" : only ? " AND seq > $2 AND seq <= $3" : "";
  const params = !only ? [reviewId] : Array.isArray(only) ? [reviewId, only] : [reviewId, only.since, only.until ?? Number.MAX_SAFE_INTEGER];
  const r = await db.query(`SELECT shot_id, file_id FROM review_shots WHERE review_id = $1${extra} ORDER BY shot_id`, params);
  return new Map(r.rows.map((x) => [x.shot_id as string, Number(x.file_id)]));
}

/** Signed URLs for shots, as for file fields (ADR-0013). Shots keep their originals (ADR-0037). */
export async function shotViews(files: FileService | undefined, shots: Map<string, number>): Promise<Record<string, ShotView>> {
  const out: Record<string, ShotView> = {};
  if (!files) return out;
  for (const [shot, fileId] of shots) {
    const d = (await files.describe(fileId)) as { urls?: Record<string, string>; mime?: string; width?: number | null; height?: number | null } | null;
    out[shot] = { file: fileId, url: d?.urls?.original ?? d?.urls?.web ?? null, mime: d?.mime ?? null, width: d?.width ?? null, height: d?.height ?? null };
  }
  return out;
}

export interface ReviewView {
  target: Target;
  /** The field's file with signed URLs (as GET /api/records/:type/:id/files/:field), or null. */
  file: Record<string, unknown> | null;
  rows: ReviewRow[];
  deleted: ReviewTombstone[];
  shots: Record<string, ShotView>;
  /** Journal position of this snapshot: subscribe with `since` = seq to get every later change. */
  seq: number;
  /** What the user may do with this review (ADR-0039). */
  caps: ReviewCap[];
}

/** Reads a review as the user may see it. `access` checks come first; one snapshot holds rows and seq. */
export async function readReview(pool: pg.Pool, schema: LoadedSchema, access: Access, files: FileService | undefined, target: Target): Promise<ReviewView> {
  const c = await pool.connect();
  let t: ResolvedTarget;
  let rows: ReviewRow[] = [];
  let shots = new Map<string, number>();
  let seq: number;
  try {
    // One snapshot, so the rows and the journal position agree (as realtime views do, ADR-0010).
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    seq = Number((await c.query("SELECT seq FROM journal_counter")).rows[0].seq);
    t = await resolveTarget(c, schema, access, target, "read");
    const id = await reviewIdOf(c, t);
    if (id !== null) {
      rows = await loadRows(c, id);
      shots = await loadShots(c, id);
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  const file = t.fileId !== null && files ? await files.describe(t.fileId) : null;
  return { target: { type: t.type, id: t.id, field: t.field }, file, ...splitRows(rows), shots: await shotViews(files, shots), seq, caps: t.caps };
}

// --- Writing -------------------------------------------------------------------------------------

export interface MergeInput {
  rows: readonly unknown[];
  deleted: readonly unknown[];
  /** Stamp authors with this name (the review's own clients, ADR-0037 "Author"); omitted keeps the authors given. */
  author?: string;
  /** Re-derive ids that are not 16 hex chars, as Sight's import does (merge and import); otherwise they are refused. */
  rederive?: boolean;
  /** Check everything (access, rows, capabilities) and store nothing: an import asks before it stores pictures. */
  dryRun?: boolean;
  /** Shot id renames, old → new (a .srev import that re-derived shot ids). */
  shotMap?: Readonly<Record<string, string>>;
  /** The merge clock; tests only. */
  now?: number;
}

export interface MergeResult {
  /** Rows the write changed, tombstones with `deleted_at`. */
  changed: ReviewRow[];
  /** The rows the input named, as stored after the write (changed or not), in input order. */
  merged: ReviewRow[];
  stats: MergeStats;
  seq: number | null;
}

/** Python's truthiness, as mergeRows uses it to skip rows (`pyTrue`). */
const truthy = (v: unknown) => (Array.isArray(v) ? v.length > 0 : isObj(v) ? Object.keys(v).length > 0 : !!v);
const isHexId = (v: unknown): v is string => typeof v === "string" && HEX_ID.test(v.toLowerCase());

/** Checks the shape of rows and tombstones before they reach the merge. */
function checkInput(rows: readonly unknown[], deleted: readonly unknown[]): void {
  if (rows.length > MAX_ROWS || deleted.length > MAX_ROWS) throw new ReviewError(400, `at most ${MAX_ROWS} rows and ${MAX_ROWS} tombstones per write`);
  let total = 0;
  rows.forEach((r, i) => {
    if (!isObj(r)) throw new ReviewError(400, `row ${i}: expected an object`);
    if (!isHexId(r.id)) throw new ReviewError(400, `row ${i}: id must be 16 hex characters`);
    if (r.data !== undefined && r.data !== null && !isObj(r.data)) throw new ReviewError(400, `row ${r.id}: data must be an object`);
    if (r.kind !== undefined && r.kind !== null && typeof r.kind !== "string") throw new ReviewError(400, `row ${r.id}: kind must be a string`);
    const size = bytes(r.data);
    if (size > MAX_ROW_DATA) throw new ReviewError(400, `row ${r.id}: data is larger than ${MAX_ROW_DATA} bytes`);
    total += size;
  });
  if (total > MAX_WRITE_DATA) throw new ReviewError(400, `the rows' data is larger than ${MAX_WRITE_DATA} bytes; send it in several writes`);
  deleted.forEach((d, i) => {
    if (!isObj(d) || !isHexId(d.id)) throw new ReviewError(400, `tombstone ${i}: expected { id, deleted_at } with a 16 hex character id`);
    if (!Number.isSafeInteger(RC.stamp(d.deleted_at))) throw new ReviewError(400, `tombstone ${d.id}: deleted_at must be a stamp (integer milliseconds)`);
  });
}

const isStamp = (v: unknown) => Number.isSafeInteger(v);
const optNum = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v));
/** Text PostgreSQL can store: no NUL character (text and jsonb refuse it) and no lone surrogate (jsonb refuses it). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const storable = (v: string) => !v.includes("\0") && !LONE_SURROGATE.test(v);
const optText = (v: unknown, max: number) => v === null || (typeof v === "string" && v.length <= max && storable(v));
/** Whether every string in a JSON value, keys included, is storable. */
function storableJson(v: unknown): boolean {
  if (typeof v === "string") return storable(v);
  if (Array.isArray(v)) return v.every(storableJson);
  if (isObj(v)) return Object.entries(v).every(([k, x]) => storable(k) && storableJson(x));
  return true;
}
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? {}));

/** Checks a merged row against what the table holds and what clients can read back. */
function checkRow(r: ReviewRow): void {
  const bad = (what: string) => new ReviewError(400, `row ${r.id}: ${what}`);
  if (!HEX_ID.test(r.id)) throw bad("invalid id");
  if (typeof r.kind !== "string" || r.kind.length === 0 || r.kind.length > 64 || !storable(r.kind)) throw bad("kind must be 1 to 64 characters");
  if (!optText(r.shape_kind, 64)) throw bad("shape_kind must be a short string or null");
  if (!optText(r.color, 64)) throw bad("color must be a short string or null");
  for (const k of ["x", "y", "w", "h"] as const) if (!optNum(r[k])) throw bad(`${k} must be a finite number or null`);
  if (!Number.isFinite(r.rotation)) throw bad("rotation must be a finite number");
  if (!Number.isInteger(r.z_index) || Math.abs(r.z_index) >= INT32) throw bad("z_index must be an integer below 2^31");
  if (r.locked !== 0 && r.locked !== 1) throw bad("locked must be 0 or 1");
  if (!isStamp(r.created_at) || !isStamp(r.updated_at) || !(r.deleted_at == null || isStamp(r.deleted_at))) throw bad("stamps must be integer milliseconds");
  if (bytes(r.data) > MAX_ROW_DATA) throw bad(`data is larger than ${MAX_ROW_DATA} bytes`);
  if (!storableJson(r.data)) throw bad("text must not contain the NUL character or unpaired surrogates");
}

/** A row with exactly the stored columns (mergeRows keeps whatever extra keys a local row had). */
function normalize(r: ReviewRow): ReviewRow {
  const out: Record<string, unknown> = {};
  for (const k of ROW_COLUMNS) out[k] = (r as unknown as Record<string, unknown>)[k] ?? null;
  return out as unknown as ReviewRow;
}

/**
 * Merges rows and tombstones into a review in one transaction, under a lock on the review: Sight's mergeRows decides,
 * the server stores and journals only the rows that changed.
 */
/**
 * Rows and tombstones as a write stores them, checked: what mergeRows skips is dropped the same way, ids re-derived
 * when asked, shapes checked; and each row, merged on its own, must be storable. Throws a 400 for what a write would
 * refuse, so an import can check its rows before it stores any picture.
 */
export function prepareInput(
  target: Target,
  input: Pick<MergeInput, "rows" | "deleted" | "rederive" | "shotMap">,
  opts: { dryMerge?: boolean } = {},
): { rows: unknown[]; deleted: unknown[] } {
  const given = {
    rows: input.rows.filter((r) => isObj(r) && truthy(r.id)),
    deleted: input.deleted.filter((d) => isObj(d) && truthy(d.id) && RC.stamp(d.deleted_at) !== 0),
  };
  const out = input.rederive ? rederiveIds(target, given.rows, given.deleted) : given;
  checkInput(out.rows, out.deleted);
  // The merge coerces values (numbers from strings and the like); a row merged into nothing shows what it becomes. Only
  // an import needs this ahead of the write (the write itself checks what the merge changed).
  if (opts.dryMerge) for (const r of RC.mergeRows([], out.rows, { now: 0, ...(input.shotMap ? { shotMap: input.shotMap } : {}) }).rows) checkRow(normalize(r));
  return out;
}

export async function mergeReview(pool: pg.Pool, schema: LoadedSchema, access: Access, target: Target, input: MergeInput): Promise<MergeResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const events = new EventBuffer();
    const res = await mergeReviewIn(client, schema, { access, actorId: access.user.id, events, mirror: !input.dryRun }, target, input);
    if (input.dryRun) {
      await client.query("ROLLBACK");
      return { ...res, seq: null };
    }
    await events.flush(client, access.user.id);
    await client.query("COMMIT");
    return { changed: res.changed, merged: res.merged, stats: res.stats, seq: res.seq() };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Who writes, and where the events of the write go (appended by the caller as its transaction's last step). */
export interface MergeContext {
  /** Null: a system write, checked by nobody (a mirrored note's change, already checked by the caller). */
  access: Access | null;
  actorId: number | null;
  events: EventBuffer;
  /** Mirror changed notes into note records (ADR-0042); default true. */
  mirror?: boolean;
  /** Links the caller made for this write (a reply note written in Coreline), journaled with the review event. */
  links?: Record<string, { type: string; id: number }>;
}

/**
 * The merge inside a transaction the caller holds. The review event is added to `ctx.events`; `seq()` gives its seq
 * once the caller has flushed them (null when the write changed nothing).
 */
export async function mergeReviewIn(
  client: pg.ClientBase,
  schema: LoadedSchema,
  ctx: MergeContext,
  target: Target,
  input: MergeInput,
): Promise<Omit<MergeResult, "seq"> & { seq(): number | null; target: ResolvedTarget }> {
  const { rows: inRows, deleted: inDeleted } = prepareInput(target, input);
  const t = ctx.access ? await resolveTarget(client, schema, ctx.access, target, "write") : await systemTarget(client, schema, target);
  const reviewId = await lockReview(client, t);
  const named = [...new Set([...inRows, ...inDeleted].map((r) => rowKey((r as { id: string }).id)))];
  const local = await loadRows(client, reviewId, { ids: named, statusRows: input.author !== undefined });
  const incoming = input.author !== undefined ? stampAuthors(local, inRows, input.author) : inRows;
  const res = RC.mergeRows(local, incoming, { deleted: inDeleted, now: input.now ?? Date.now(), ...(input.shotMap ? { shotMap: input.shotMap } : {}) });
  const before = new Map(local.map((r) => [r.id, r]));
  const after = new Map(res.rows.map((r) => [r.id, normalize(r)]));
  const changed = [...after.values()].filter((r) => {
    const old = before.get(r.id);
    return !old || !RC.same(old, r);
  });
  changed.forEach(checkRow);
  if (ctx.access) requireCaps(t, changed, before);
  const merged = named.map((id) => after.get(id)).filter((r): r is ReviewRow => r !== undefined);
  let seq: number | null = null;
  const out = { changed, merged, stats: res.stats, seq: () => seq, target: t };
  if (input.dryRun) return out;
  if (changed.length) await upsertRows(client, reviewId, changed);
  const links = { ...ctx.links };
  if (ctx.mirror !== false) {
    const mirrored = await mirrorReviewRows(client, schema, { actorId: ctx.actorId, events: ctx.events, author: input.author, fresh: new Set(Object.keys(links)) }, t, reviewId, changed, before);
    Object.assign(links, mirrored);
  }
  if (changed.length === 0 && Object.keys(links).length === 0) return out;
  const rows = Object.fromEntries(changed.map((r) => [r.id, [before.get(r.id) ?? null, r]]));
  const changes: Record<string, unknown> = { target: { type: t.type, id: t.id, field: t.field }, rows };
  if (Object.keys(links).length) changes.notes = Object.fromEntries(Object.entries(links).map(([k, v]) => [k, [null, v]]));
  ctx.events.add({ entityType: REVIEW_EVENT, entityId: reviewId, op: "update", projectId: t.projectId, changes }, async (s) => {
    seq = s;
    // The rows carry the event's seq; the counter lock appendEvents took is held until commit (ADR-0037).
    if (changed.length) await client.query("UPDATE review_rows SET seq = $1 WHERE review_id = $2 AND id = ANY($3::text[])", [s, reviewId, changed.map((r) => r.id)]);
  });
  return out;
}

/** The review's record for a system write: the field is a file field, the record exists and is not deleted. */
async function systemTarget(db: pg.ClientBase, schema: LoadedSchema, t: Target): Promise<ResolvedTarget> {
  const type = schema.types.get(t.type);
  const field = type?.fields.get(t.field);
  if (!type || !field || !FILE_TYPES.has(field.def.type)) throw new ReviewError(404, `no file field "${t.field}" on ${t.type}`);
  const r = await db.query(`SELECT project_id, deleted_at IS NOT NULL AS deleted FROM "${type.table}" WHERE id = $1`, [t.id]);
  if (!r.rowCount || r.rows[0].deleted) throw new ReviewError(404, `${t.type} ${t.id} does not exist`);
  return { ...t, projectId: r.rows[0].project_id == null ? null : Number(r.rows[0].project_id), fileId: null, caps: [...REVIEW_CAPS] };
}

// --- Capabilities (ADR-0039) ---------------------------------------------------------------------

/** A note's state: `status` / `status_at`, and the state events in its thread (replies with `event`). */
const NOTE_STATE_KEYS = new Set(["status", "status_at"]);
const isEvent = (x: unknown): x is Record<string, unknown> => isObj(x) && typeof x.event === "string" && x.event !== "";
/** What a state event is; any other key of an event reply (text, pictures) is content. */
const EVENT_KEYS = new Set(["id", "event", "author", "created", "edited", "deleted"]);

/** The note's data without its state, and its state alone, for telling content changes from state changes. */
function splitNote(data: Record<string, unknown>): { content: Record<string, unknown>; state: Record<string, unknown> } {
  const content: Record<string, unknown> = {};
  const state: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (NOTE_STATE_KEYS.has(k)) state[k] = v;
    else if (k === "replies" && Array.isArray(v)) {
      content.replies = v.filter((x) => !isEvent(x));
      const events = v.filter(isEvent);
      state.events = events.map((x) => Object.fromEntries(Object.entries(x).filter(([key]) => EVENT_KEYS.has(key))));
      // Text or pictures carried by an event are content, never a state change.
      content.eventExtras = events
        .map((x) => ({ id: x.id, extra: Object.fromEntries(Object.entries(x).filter(([key]) => !EVENT_KEYS.has(key))) }))
        .filter((x) => Object.keys(x.extra).length > 0);
    } else content[k] = v;
  }
  return { content, state };
}

/**
 * The capabilities a change of one row needs: the review state row needs `reviewState`; a note's state and state
 * events need `noteState`; anything else (a new, deleted or revived row, a drawing, a note's text, a plain reply)
 * needs `write`.
 */
export function capsNeeded(old: ReviewRow | undefined, row: ReviewRow): Set<ReviewCap> {
  // A review state row that stays one (or a new one) needs only reviewState; turning any row into a state row, or
  // a state row into anything else, also replaces content: write as well.
  if (row.kind === "status" || old?.kind === "status") {
    const stays = row.kind === "status" && (!old || old.kind === "status") && (!old || (old.deleted_at == null) === (row.deleted_at == null));
    return new Set<ReviewCap>(stays ? ["reviewState"] : ["reviewState", "write"]);
  }
  if (!old || (old.deleted_at == null) !== (row.deleted_at == null) || old.kind !== "note" || row.kind !== "note") return new Set(["write"]);
  const need = new Set<ReviewCap>();
  const a = splitNote(old.data), b = splitNote(row.data);
  const columns = (r: ReviewRow) => ROW_COLUMNS.filter((c) => c !== "data" && c !== "updated_at").map((c) => r[c]);
  if (!RC.same(a.content, b.content) || !RC.same(columns(old), columns(row))) need.add("write");
  if (!RC.same(a.state, b.state)) need.add("noteState");
  // Only the stamp moved: count it as a content change.
  if (need.size === 0) need.add("write");
  return need;
}

/** Refuses the whole write when it needs a capability the user lacks (ADR-0039). */
function requireCaps(t: ResolvedTarget, changed: readonly ReviewRow[], before: ReadonlyMap<string, ReviewRow>): void {
  const missing = new Set<ReviewCap>();
  for (const row of changed) for (const cap of capsNeeded(before.get(row.id), row)) if (!t.caps.includes(cap)) missing.add(cap);
  if (missing.size) throw new ReviewError(403, `you may not make this change to the review of ${t.type} ${t.id} (needs ${[...missing].map((c) => `"${c}"`).join(", ")})`);
}

async function upsertRows(c: pg.ClientBase, reviewId: number, rows: ReviewRow[]): Promise<void> {
  await c.query(
    `INSERT INTO review_rows (review_id, ${SELECT}, seq)
     SELECT $1, ${SELECT}, 0 FROM jsonb_to_recordset($2::jsonb) AS x(
       id text, kind text, shape_kind text, x double precision, y double precision, w double precision, h double precision,
       rotation double precision, z_index integer, color text, locked smallint, data jsonb, created_at bigint, updated_at bigint, deleted_at bigint)
     ON CONFLICT (review_id, id) DO UPDATE SET
       kind = EXCLUDED.kind, shape_kind = EXCLUDED.shape_kind, x = EXCLUDED.x, y = EXCLUDED.y, w = EXCLUDED.w, h = EXCLUDED.h,
       rotation = EXCLUDED.rotation, z_index = EXCLUDED.z_index, color = EXCLUDED.color, locked = EXCLUDED.locked, data = EXCLUDED.data,
       created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at, deleted_at = EXCLUDED.deleted_at`,
    [reviewId, JSON.stringify(rows)],
  );
}

// --- Authors -------------------------------------------------------------------------------------

type AuthorOf = { has: boolean; value: unknown };
const historyKey = (at: unknown, state: unknown) => `${RC.stamp(at)}\u0000${state == null ? "" : String(state)}`;
const own = (o: Record<string, unknown>): AuthorOf => ({ has: Object.prototype.hasOwnProperty.call(o, "author"), value: o.author });
const NOBODY: AuthorOf = { has: false, value: undefined };
function setAuthor(o: Record<string, unknown>, src: AuthorOf): void {
  if (src.has) o.author = src.value;
  else delete o.author;
}
const withAuthor = (x: Record<string, unknown>, src: AuthorOf) => {
  const out = { ...x };
  setAuthor(out, src);
  return out;
};

/** A status row's stored changes by time and state; a row from Sight 0.17 has no history, only its state. */
function stateChanges(r: ReviewRow): Map<string, AuthorOf> {
  const m = new Map<string, AuthorOf>();
  const history = Array.isArray(r.data.history) ? r.data.history.filter(isObj) : [];
  for (const h of history) if (!m.has(historyKey(h.at, h.state))) m.set(historyKey(h.at, h.state), own(h));
  if (!history.length) m.set(historyKey(r.data.at, r.data.state), own(r.data));
  return m;
}

/**
 * Sets the signed-in user as the author of what is new in incoming rows, and keeps the stored author of what is
 * already there (ADR-0037), whatever kind the incoming copy claims: a note's author, the replies and status events of
 * its thread, a review state and its history. Other new rows name nobody. `local` holds the stored copies of the
 * incoming rows and every status row of the review.
 */
export function stampAuthors(local: readonly ReviewRow[], incoming: readonly unknown[], name: string): unknown[] {
  const me: AuthorOf = { has: true, value: name };
  const stored = new Map(local.map((r) => [r.id, r]));
  // A new review-state row carries the history of the ones it retires, so every status row's changes count.
  const anyState = new Map<string, AuthorOf>();
  for (const r of local) if (r.kind === "status") for (const [k, v] of stateChanges(r)) if (!anyState.has(k)) anyState.set(k, v);
  return incoming.map((raw) => {
    const r = raw as Record<string, unknown>;
    const kind = typeof r.kind === "string" && r.kind ? r.kind : "shape";
    const old = stored.get(rowKey(r.id as string));
    const data: Record<string, unknown> = isObj(r.data) ? { ...r.data } : {};
    if (kind === "status") {
      // The row's own stored changes first, then the review's.
      const known = old?.kind === "status" ? new Map([...anyState, ...stateChanges(old)]) : anyState;
      // A stored row of another kind keeps its author, as below.
      setAuthor(data, old && old.kind !== "status" ? own(old.data) : (known.get(historyKey(data.at, data.state)) ?? me));
      if (Array.isArray(data.history)) data.history = data.history.map((h: unknown) => (isObj(h) ? withAuthor(h, known.get(historyKey(h.at, h.state)) ?? me) : h));
    } else {
      setAuthor(data, old ? own(old.data) : kind === "note" ? me : NOBODY);
    }
    if (Array.isArray(data.replies)) {
      const oldReplies = new Map((old && Array.isArray(old.data.replies) ? old.data.replies : []).filter(isObj).map((x) => [String(x.id), x]));
      data.replies = data.replies.map((x: unknown) => {
        if (!isObj(x) || !x.id) return x;
        const prev = oldReplies.get(String(x.id));
        if (prev) return withAuthor(x, own(prev));
        // A tombstone of a reply this server never had keeps only what a tombstone holds (FORMAT.md "Reply").
        if (x.deleted) return { id: x.id, created: x.created, deleted: x.deleted };
        return withAuthor(x, me);
      });
    }
    return { ...r, data };
  });
}

// --- Shots ---------------------------------------------------------------------------------------

/**
 * Links an uploaded file to a review as a shot. The file must be the caller's own upload (as for file fields) with its
 * original still stored; a shot id is never re-pointed to another file.
 */
export async function linkShot(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  target: Target,
  shotId: string,
  fileId: number,
): Promise<{ created: boolean; seq: number | null }> {
  if (!isHexId(shotId)) throw new ReviewError(400, "a shot id is 16 hex characters");
  const shot = shotId.toLowerCase();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const t = await resolveTarget(client, schema, access, target, "write");
    if (!t.caps.includes("write")) throw new ReviewError(403, `you may not add pictures to the review of ${t.type} ${t.id} (needs "write")`);
    const reviewId = await lockReview(client, t);
    // FOR SHARE: "delete originals" (ADR-0015) cannot mark this file while the link is being made.
    const f = (await client.query("SELECT uploaded_by, original_deleted_at, mime, status FROM files WHERE id = $1 FOR SHARE", [fileId])).rows[0] as
      | { uploaded_by: string | null; original_deleted_at: Date | null; mime: string; status: string }
      | undefined;
    if (!f) throw new ReviewError(400, `file ${fileId} does not exist`);
    if (!access.admin && Number(f.uploaded_by) !== access.user.id) throw new ReviewError(403, `file ${fileId} was uploaded by someone else`);
    const existing = (await loadShots(client, reviewId, [shot])).get(shot);
    if (existing !== undefined) {
      if (existing !== fileId) throw new ReviewError(409, `shot ${shot} is already another picture`);
      await client.query("COMMIT");
      return { created: false, seq: null };
    }
    if (f.original_deleted_at) throw new ReviewError(400, `file ${fileId} no longer has its original`);
    // FORMAT.md "Shots": pictures are JPEG or PNG.
    if (f.mime !== "image/jpeg" && f.mime !== "image/png") throw new ReviewError(400, `a shot is a JPEG or PNG picture; file ${fileId} is ${f.mime}`);
    if (f.status === "failed") throw new ReviewError(400, `file ${fileId} could not be processed`);
    await client.query("INSERT INTO review_shots (review_id, shot_id, file_id, created_by, seq) VALUES ($1, $2, $3, $4, 0)", [reviewId, shot, fileId, access.user.id]);
    const { last } = await appendEvents(client, access.user.id, [
      { entityType: REVIEW_EVENT, entityId: reviewId, op: "update", projectId: t.projectId, changes: { target: { type: t.type, id: t.id, field: t.field }, shots: { [shot]: [null, fileId] } } },
    ]);
    await client.query("UPDATE review_shots SET seq = $1 WHERE review_id = $2 AND shot_id = $3", [last, reviewId, shot]);
    await notifyEvents(client, last);
    await client.query("COMMIT");
    return { created: true, seq: last };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
