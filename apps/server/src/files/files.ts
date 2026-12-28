// Uploads, files, signed media URLs (ADR-0013).

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type pg from "pg";
import { findMember, isZip, memberType, openMember, readZipIndex, ZipError, type ZipMember } from "./zip.ts";
import type { StorageRegistry } from "./storage.ts";
import { loadSettings } from "../settings.ts";
import { COLOR_SPACES, isColorSpace } from "./color.ts";
import type { Picture, ScrubSprite } from "../data/columns.ts";

export const MAX_CHUNK = 64 * 1024 ** 2;
export const UPLOAD_HOURS = 24;
export const URL_SECONDS = 6 * 3600;
/** Thumbnail picture kinds, best first (ADR-0028). */
const PICTURE_KINDS = ["thumb", "poster", "web", "original"];
/** The big picture of a file, best first (ADR-0078): a header's picture. */
const LARGE_PICTURE_KINDS = ["web", "poster", "original", "thumb"];
const BROWSER_IMAGES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_ORIGINAL_PICTURE = 10 * 1024 ** 2;
/** Archive directories kept in memory (ADR-0040): the last ones read, by file and stored key. */
const ZIP_INDEX_CACHE = 64;

export class FileError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Sends a file to the media worker; the server only enqueues. Higher priority runs first. */
export interface MediaQueue {
  enqueue(fileId: number, priority?: number): Promise<void>;
  /** Moves a file to another storage in the worker (ADR-0024). */
  enqueueMove?(fileId: number, to: string): Promise<void>;
  /** Makes files' renditions again as items of a regenerate job (ADR-0072 amendment), after new uploads. */
  enqueueRegenerate?(fileIds: readonly number[], jobId: number): Promise<void>;
}

/** Upload limits for one user, and what is left of the daily volume (ADR-0015). */
export interface UploadLimits {
  maxFileSize: number;
  /** null: no daily limit (administrators, or the setting is 0). */
  dailyBytes: number | null;
  usedToday: number;
  remainingToday: number | null;
  maxActive: number;
  active: number;
}

export interface FileRow {
  id: number;
  storage: string;
  key: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
  status: string;
  kind: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  fps: number | null;
  error: string | null;
  uploaded_by: number | null;
  /** An ISO time (the pool reads timestamps as strings). */
  processed_at: string | null;
  skipped: string | null;
  original_deleted_at: Date | null;
  /** The file's own input colour space (ADR-0106), or null for the settings. */
  color_space: string | null;
  project_id: number | null;
  /** What the worker applied: { space, view, display, warning? } (ADR-0106). */
  color: Record<string, unknown> | null;
}

export interface RenditionRow {
  file_id: number;
  kind: string;
  key: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  extra: Record<string, unknown>;
}

/** The value a `file` field stores: enough to show a name and a size without another query. */
export interface FileValue {
  id: number;
  name: string;
  size: number;
  mime: string;
}

export class FileService {
  private readonly pool: pg.Pool;
  private readonly storages: StorageRegistry;
  private readonly secret: Buffer;
  private readonly queue: MediaQueue | null;
  private readonly zipIndexes = new Map<string, Promise<ZipMember[]>>();

  constructor(pool: pg.Pool, storages: StorageRegistry, secret: string, queue: MediaQueue | null) {
    if (secret.length < 16) throw new Error("the media URL secret must be at least 16 characters");
    this.pool = pool;
    this.storages = storages;
    this.secret = Buffer.from(secret);
    this.queue = queue;
  }

  // --- Upload ------------------------------------------------------------------------------------

  async uploadLimits(user: { id: number; isAdmin: boolean }): Promise<UploadLimits> {
    const s = await loadSettings(this.pool);
    const r = await this.pool.query(
      `SELECT (SELECT coalesce(sum(size), 0) FROM files WHERE uploaded_by = $1 AND created_at > now() - interval '24 hours')
            + (SELECT coalesce(sum(size), 0) FROM uploads WHERE user_id = $1 AND created_at > now() - interval '24 hours') AS used,
              (SELECT count(*) FROM uploads WHERE user_id = $1 AND expires_at > now()) AS active`,
      [user.id],
    );
    const used = Number(r.rows[0].used);
    const daily = user.isAdmin || s["uploads.dailyBytesPerUser"] === 0 ? null : s["uploads.dailyBytesPerUser"];
    return {
      maxFileSize: s["uploads.maxFileSize"],
      dailyBytes: daily,
      usedToday: used,
      remainingToday: daily === null ? null : Math.max(0, daily - used),
      maxActive: s["uploads.maxActivePerUser"],
      active: Number(r.rows[0].active),
    };
  }

  async createUpload(user: { id: number; isAdmin: boolean }, input: { name: string; size: number; mime: string }): Promise<{ id: string; received: number }> {
    const userId = user.id;
    const name = input.name.trim();
    if (!name || name.length > 255 || /[\u0000/\\]/.test(name)) throw new FileError(400, "invalid file name");
    const limits = await this.uploadLimits(user);
    if (!Number.isInteger(input.size) || input.size < 0 || input.size > limits.maxFileSize)
      throw new FileError(413, `files may be at most ${limits.maxFileSize} bytes`, { maxFileSize: limits.maxFileSize });
    if (limits.active >= limits.maxActive) throw new FileError(429, `finish or wait out your ${limits.active} unfinished uploads first`, { active: limits.active, maxActive: limits.maxActive });
    if (limits.remainingToday !== null && input.size > limits.remainingToday)
      throw new FileError(429, `daily upload limit reached: ${limits.remainingToday} bytes left in the last 24 hours`, { remainingToday: limits.remainingToday, dailyBytes: limits.dailyBytes });
    const mime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(input.mime) ? input.mime.toLowerCase() : "application/octet-stream";
    const id = randomUUID();
    // Uploads are staged on the server disk; finished files move to the default storage (ADR-0024).
    const storage = this.storages.staging;
    const key = `originals/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`;
    await storage.put(key, Readable.from([]));
    await this.pool.query(
      `INSERT INTO uploads (id, user_id, name, size, mime, storage, key, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(hours => $8))`,
      [id, userId, name, input.size, mime, storage.name, key, UPLOAD_HOURS],
    );
    return { id, received: 0 };
  }

  async uploadStatus(userId: number, id: string): Promise<{ id: string; size: number; received: number }> {
    const u = await this.ownUpload(this.pool, userId, id);
    return { id, size: Number(u.size), received: Number(u.received) };
  }

  /** Appends bytes [start, end] of `total`; the start must equal the bytes already received. */
  async appendChunk(userId: number, id: string, range: { start: number; end: number; total: number }, body: Readable): Promise<{ received: number }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // The row lock keeps two requests from appending to the same upload at once.
      const u = await this.ownUpload(client, userId, id, true);
      const received = Number(u.received);
      if (range.total !== Number(u.size)) throw new FileError(400, `total size ${range.total} does not match the upload (${u.size})`);
      if (range.start !== received) throw new FileError(409, `expected a chunk starting at byte ${received}`, { received });
      const length = range.end - range.start + 1;
      if (length <= 0 || length > MAX_CHUNK || range.end >= range.total) throw new FileError(400, `a chunk is 1..${MAX_CHUNK} bytes inside the file`);
      const storage = this.staging(u.storage);
      try {
        await storage.append(u.key, Readable.from(limitStream(body, length)));
      } catch {
        // The connection dropped mid-chunk: fall through to the size check below.
      }
      const written = (await storage.stat(u.key))?.size ?? 0;
      if (written !== received + length) {
        // A short or broken body: cut back to the last whole chunk so the client can resume from there.
        await storage.truncate(u.key, received);
        await client.query("ROLLBACK");
        throw new FileError(400, `received ${written - received} of ${length} bytes; resume from ${received}`, { received });
      }
      await client.query("UPDATE uploads SET received = $2 WHERE id = $1", [id, written]);
      await client.query("COMMIT");
      return { received: written };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /** Checks size (and SHA-256 when given), creates the file, and queues it for processing. */
  async completeUpload(userId: number, id: string, expectedSha256?: string, options: { colorSpace?: string | null; project?: number | null } = {}): Promise<FileRow> {
    if (options.colorSpace != null && !isColorSpace(options.colorSpace)) throw new FileError(400, `colorSpace must be one of ${Object.keys(COLOR_SPACES).join(", ")}`);
    if (options.project != null && !Number.isSafeInteger(options.project)) throw new FileError(400, "project must be a project id");
    const u = await this.ownUpload(this.pool, userId, id);
    if (Number(u.received) !== Number(u.size)) throw new FileError(409, `upload has ${u.received} of ${u.size} bytes`, { received: Number(u.received) });
    const storage = this.staging(u.storage);
    const hash = createHash("sha256");
    for await (const chunk of await storage.read(u.key)) hash.update(chunk as Buffer);
    const sha256 = hash.digest("hex");
    if (expectedSha256 && expectedSha256.toLowerCase() !== sha256) throw new FileError(400, "SHA-256 does not match the uploaded bytes");
    const client = await this.pool.connect();
    let file: FileRow;
    try {
      await client.query("BEGIN");
      const r = await client.query(
        `INSERT INTO files (storage, key, name, size, mime, sha256, uploaded_by, color_space, project_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [u.storage, u.key, u.name, u.size, u.mime, sha256, userId, options.colorSpace ?? null, options.project ?? null],
      );
      await client.query("DELETE FROM uploads WHERE id = $1", [id]);
      await client.query("COMMIT");
      file = r.rows[0];
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    if (this.queue) {
      // Fair order: the more of this person's files are already waiting, the lower the new one's priority.
      const waiting = await this.pool.query("SELECT count(*) AS n FROM files WHERE uploaded_by = $1 AND status = 'processing'", [userId]);
      await this.queue.enqueue(file.id, Math.max(0, 1000 - Number(waiting.rows[0].n)));
    }
    else {
      // Without a worker (tests, tools), the file moves to the default storage right away.
      await this.pool.query("UPDATE files SET status = 'ready' WHERE id = $1", [file.id]);
      await moveFile(this.pool, this.storages, file.id, this.storages.defaultName);
    }
    return (await this.get(file.id))!;
  }

  /**
   * A small file made on the server from bytes already in memory (a client's flattened drawing, ADR-0099 amendment):
   * the same path as an upload, so the user's size and daily limits apply and the file lands in the default storage.
   */
  async storeBytes(user: { id: number; isAdmin: boolean }, input: { name: string; mime: string; bytes: Buffer }): Promise<FileRow> {
    const size = input.bytes.length;
    if (size < 1 || size > MAX_CHUNK) throw new FileError(413, `a stored file is 1..${MAX_CHUNK} bytes`);
    const upload = await this.createUpload(user, { name: input.name, size, mime: input.mime });
    await this.appendChunk(user.id, upload.id, { start: 0, end: size - 1, total: size }, Readable.from([input.bytes]));
    return this.completeUpload(user.id, upload.id);
  }

  /** Removes expired, unfinished uploads and their bytes. */
  async purgeExpiredUploads(): Promise<number> {
    const r = await this.pool.query("DELETE FROM uploads WHERE expires_at < now() RETURNING storage, key");
    for (const row of r.rows) await this.staging(row.storage).remove(row.key);
    return r.rowCount ?? 0;
  }

  // --- Files -------------------------------------------------------------------------------------

  async get(id: number): Promise<FileRow | null> {
    const r = await this.pool.query("SELECT * FROM files WHERE id = $1", [id]);
    return r.rows[0] ?? null;
  }

  async renditions(fileId: number): Promise<RenditionRow[]> {
    return (await this.pool.query("SELECT * FROM renditions WHERE file_id = $1 ORDER BY kind", [fileId])).rows;
  }

  /** What a file field stores. Throws when the file is missing or the writer may not attach it. */
  async valueFor(fileId: number, actor: { id: number | null; admin: boolean }, current: unknown): Promise<FileValue> {
    const f = await this.get(fileId);
    if (!f) throw new FileError(400, `file ${fileId} does not exist`);
    const unchanged = typeof current === "object" && current !== null && (current as { id?: unknown }).id === fileId;
    if (!actor.admin && !unchanged && f.uploaded_by !== actor.id) throw new FileError(403, `file ${fileId} was uploaded by someone else`);
    return { id: f.id, name: f.name, size: Number(f.size), mime: f.mime };
  }

  /** File details with signed URLs for the original and every rendition. */
  async describe(fileId: number, baseUrl = ""): Promise<Record<string, unknown> | null> {
    const f = await this.get(fileId);
    if (!f) return null;
    const exp = Math.floor(Date.now() / 1000) + URL_SECONDS;
    const v = renditionVersion(f.processed_at);
    const url = (kind: string) => `${baseUrl}/api/media/${f.id}/${kind}?exp=${exp}&sig=${this.sign(f.id, kind, exp)}${kind === "original" ? "" : v}`;
    const renditions = await this.renditions(f.id);
    return {
      id: f.id,
      name: f.name,
      size: Number(f.size),
      mime: f.mime,
      sha256: f.sha256,
      status: f.status,
      kind: f.kind,
      width: f.width,
      height: f.height,
      duration: f.duration,
      fps: f.fps,
      error: f.error,
      skipped: f.skipped,
      processedAt: f.processed_at ? new Date(f.processed_at).toISOString() : null,
      originalDeleted: f.original_deleted_at !== null,
      // Colour management (ADR-0106): the file's own input space, and what its renditions were made with.
      colorSpace: f.color_space,
      color: f.color,
      urls: {
        ...(f.original_deleted_at ? {} : { original: url("original") }),
        ...Object.fromEntries(renditions.map((r) => [r.kind, url(r.kind)])),
        // An archive's members (ADR-0040): the signature is in the path, so a member's relative URLs keep it.
        ...(!f.original_deleted_at && isZip(f) ? { zip: `${baseUrl}/api/media/${f.id}/zip/${exp}/${this.sign(f.id, "zip", exp)}/` } : {}),
      },
      renditions: Object.fromEntries(renditions.map((r) => [r.kind, { mime: r.mime, size: Number(r.size), width: r.width, height: r.height, ...r.extra }])),
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  /**
   * A small picture per file for thumbnails (ADR-0028): the thumb rendition, a video's poster, an image's web
   * rendition, or the original when browsers show it and it is small. A file the media worker is still processing
   * and that has none of these yet is marked `processing` (ADR-0061); other files without one are left out.
   * A picture carries its dominant colour when the worker found one (ADR-0078). With `large`, it also carries the best
   * big picture: the web rendition, a video's poster, a browser original up to 10 MB, else the small one.
   */
  async pictures(fileIds: number[], baseUrl = "", options: { large?: boolean } = {}): Promise<Map<number, Picture>> {
    const out = new Map<number, Picture>();
    if (!fileIds.length) return out;
    const r = await this.pool.query(
      `SELECT f.id, f.mime, f.size, f.width, f.height, f.status, f.processed_at, f.original_deleted_at, r.kind, r.mime AS r_mime, r.width AS r_width, r.height AS r_height, r.extra AS r_extra
         FROM files f LEFT JOIN renditions r ON r.file_id = f.id AND r.kind IN ('thumb', 'poster', 'web', 'scrub')
        WHERE f.id = ANY($1::bigint[])`,
      [fileIds],
    );
    // The same URLs for an hour, so browsers keep thumbnails cached across refreshes; still valid five hours or more.
    const exp = (Math.floor(Date.now() / 1000 / 3600) + 1) * 3600 + URL_SECONDS - 3600;
    const versions = new Map<number, string>();
    const signed = (id: number, kind: string) => `${baseUrl}/api/media/${id}/${kind}?exp=${exp}&sig=${this.sign(id, kind, exp)}${kind === "original" ? "" : (versions.get(id) ?? "")}`;
    const rank = (kind: string) => PICTURE_KINDS.indexOf(kind);
    const best = new Map<number, { kind: string; width: number | null; height: number | null }>();
    const large = new Map<number, { kind: string; width: number | null; height: number | null }>();
    const largeRank = (kind: string) => LARGE_PICTURE_KINDS.indexOf(kind);
    const colors = new Map<number, string>();
    const processing = new Set<number>();
    const scrubs = new Map<number, Omit<ScrubSprite, "url">>();
    for (const row of r.rows) {
      const id = Number(row.id);
      if (row.status === "processing") processing.add(id);
      versions.set(id, renditionVersion(row.processed_at));
      if (row.kind === "scrub") {
        const layout = scrubLayout(row.r_extra);
        if (layout) scrubs.set(id, layout);
        continue;
      }
      const color = (row.r_extra as { color?: unknown } | null)?.color;
      if (typeof color === "string" && /^#[0-9a-f]{6}$/.test(color) && (row.kind === "thumb" || !colors.has(id))) colors.set(id, color);
      const choices: Array<{ kind: string; width: number | null; height: number | null }> = [];
      if (row.kind && String(row.r_mime).startsWith("image/")) choices.push({ kind: row.kind, width: row.r_width, height: row.r_height });
      if (!row.original_deleted_at && BROWSER_IMAGES.has(row.mime) && Number(row.size) <= MAX_ORIGINAL_PICTURE) choices.push({ kind: "original", width: row.width, height: row.height });
      for (const o of choices) {
        const current = best.get(id);
        if (!current || rank(o.kind) < rank(current.kind)) best.set(id, o);
        const big = large.get(id);
        if (options.large && (!big || largeRank(o.kind) < largeRank(big.kind))) large.set(id, o);
      }
    }
    for (const [id, b] of best) {
      // Hover scrubbing goes with a video's poster; not while the file is processed again, as its sprite may change.
      const layout = b.kind === "poster" && !processing.has(id) ? scrubs.get(id) : undefined;
      // A picture shown while the file is processed again carries the mark too, so the thumbnail can say so.
      const big = large.get(id);
      const color = colors.get(id);
      out.set(id, {
        url: signed(id, b.kind),
        width: b.width,
        height: b.height,
        ...(color ? { color } : {}),
        ...(big ? { large: { url: signed(id, big.kind), width: big.width, height: big.height } } : {}),
        ...(layout ? { scrub: { url: signed(id, "scrub"), ...layout } } : {}),
        ...(processing.has(id) ? { processing: true as const } : {}),
      });
    }
    for (const id of processing) if (!out.has(id)) out.set(id, { processing: true });
    return out;
  }

  sign(fileId: number, kind: string, exp: number): string {
    return createHmac("sha256", this.secret).update(`${fileId}.${kind}.${exp}`).digest("base64url");
  }

  verify(fileId: number, kind: string, exp: number, sig: string): boolean {
    if (!Number.isInteger(exp) || exp < Date.now() / 1000) return false;
    const expected = Buffer.from(this.sign(fileId, kind, exp));
    const given = Buffer.from(sig);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Where to read a file's original or rendition. */
  async locate(fileId: number, kind: string): Promise<{ storage: string; key: string; mime: string; size: number; name: string } | null> {
    const f = await this.get(fileId);
    if (!f) return null;
    if (kind === "original") return f.original_deleted_at ? null : { storage: f.storage, key: f.key, mime: f.mime, size: Number(f.size), name: f.name };
    const r = (await this.pool.query("SELECT * FROM renditions WHERE file_id = $1 AND kind = $2", [fileId, kind])).rows[0] as RenditionRow | undefined;
    return r ? { storage: f.storage, key: r.key, mime: r.mime, size: Number(r.size), name: `${f.name}.${kind}` } : null;
  }

  /** The members of a zip file's original (ADR-0040), or null when the file is not an archive. */
  async zipIndex(fileId: number): Promise<ZipMember[] | null> {
    const at = await this.zipSource(fileId);
    return at ? this.indexOf(at) : null;
  }

  /** One member of a zip file, unpacked, found as findMember does; null when the file or the member is not there. */
  async zipMember(fileId: number, path: string): Promise<{ stream: Readable; path: string; size: number; mime: string } | null> {
    const at = await this.zipSource(fileId);
    if (!at) return null;
    const m = findMember(await this.indexOf(at), path);
    if (!m) return null;
    const stream = await openMember(at.read, (start, end) => at.storage.read(at.key, { start, end }), m, at.size);
    return { stream, path: m.path, size: m.size, mime: memberType(m.path) };
  }

  private async zipSource(fileId: number) {
    const f = await this.get(fileId);
    if (!f || f.original_deleted_at || !isZip(f)) return null;
    const storage = this.storages.get(f.storage);
    const read = async (start: number, end: number) => {
      const b = await buffer(await storage.read(f.key, { start, end }));
      if (b.length !== end - start + 1) throw new ZipError(502, "the storage answered another byte range than asked");
      return b;
    };
    return { id: f.id, key: f.key, size: Number(f.size), storage, read };
  }

  private indexOf(at: { id: number; key: string; size: number; read: (start: number, end: number) => Promise<Buffer> }) {
    const cacheKey = `${at.id}:${at.key}`;
    let index = this.zipIndexes.get(cacheKey);
    if (index) this.zipIndexes.delete(cacheKey);
    else {
      index = readZipIndex(at.read, at.size);
      // A failed read is not kept: the next request tries again.
      index.catch(() => this.zipIndexes.get(cacheKey) === index && this.zipIndexes.delete(cacheKey));
    }
    this.zipIndexes.set(cacheKey, index);
    for (const k of this.zipIndexes.keys()) {
      if (this.zipIndexes.size <= ZIP_INDEX_CACHE) break;
      this.zipIndexes.delete(k);
    }
    return index;
  }

  storage(name: string) {
    return this.storages.get(name);
  }

  /** The storage new files go to (ADR-0024). */
  get defaultStorage(): string {
    return this.storages.defaultName;
  }

  /** The worker's queue, or null without a worker (tests, tools). */
  get mediaQueue(): MediaQueue | null {
    return this.queue;
  }

  /** Storages, which one new files go to, and how much each holds (ADR-0024). */
  async storageSummary(): Promise<{ default: string; storages: Array<{ name: string; files: number; bytes: number }> }> {
    const r = await this.pool.query(
      `SELECT f.storage, count(*) AS files,
              sum(CASE WHEN f.original_deleted_at IS NULL THEN f.size ELSE 0 END) + coalesce(sum((SELECT sum(size) FROM renditions r WHERE r.file_id = f.id)), 0) AS bytes
       FROM files f GROUP BY f.storage`,
    );
    const used = new Map(r.rows.map((x) => [x.storage as string, { files: Number(x.files), bytes: Number(x.bytes) }]));
    const names = [...new Set([...this.storages.names(), ...used.keys()])];
    return { default: this.storages.defaultName, storages: names.map((name) => ({ name, ...(used.get(name) ?? { files: 0, bytes: 0 }) })) };
  }

  /** Writes, reads back, and removes a small object: proves the storage's settings and credentials work. */
  async checkStorage(name: string): Promise<{ storage: string; ok: true; ms: number }> {
    let storage;
    try {
      storage = this.storages.get(name);
    } catch {
      throw new FileError(404, `storage "${name}" is not configured`);
    }
    const started = Date.now();
    const key = `checks/${randomUUID()}`;
    const data = Buffer.from(`coreline storage check ${new Date().toISOString()}`);
    try {
      await storage.put(key, Readable.from([data]), data.length);
      if ((await storage.stat(key))?.size !== data.length) throw new Error("the written object has the wrong size");
      const chunks: Buffer[] = [];
      for await (const c of await storage.read(key)) chunks.push(c as Buffer);
      if (!Buffer.concat(chunks).equals(data)) throw new Error("the object read back differs");
      const part = await storage.read(key, { start: 0, end: 7 });
      const head: Buffer[] = [];
      for await (const c of part) head.push(c as Buffer);
      if (Buffer.concat(head).toString() !== "coreline") throw new Error("range reads do not work");
    } catch (e) {
      throw new FileError(502, `storage "${name}" check failed: ${(e as Error).message}`);
    } finally {
      await storage.remove(key).catch(() => {});
    }
    return { storage: name, ok: true, ms: Date.now() - started };
  }

  /**
   * Moves files from other storages to `to`: through the worker when there is one, otherwise right away.
   * Files still being processed, or waiting in a regenerate job, are left out (they move when processing ends).
   */
  async moveFiles(to: string, options: { from?: string; limit?: number } = {}): Promise<{ queued: number; moved: number }> {
    if (!this.storages.names().includes(to)) throw new FileError(404, `storage "${to}" is not configured`);
    const r = await this.pool.query(
      `SELECT id FROM files f WHERE storage <> $1 AND ($2::text IS NULL OR storage = $2) AND status <> 'processing'
         AND NOT EXISTS (SELECT 1 FROM file_job_items i WHERE i.file_id = f.id AND i.state = 'queued') ORDER BY id LIMIT $3`,
      [to, options.from ?? null, Math.min(Math.max(options.limit ?? 1000, 1), 100_000)],
    );
    let queued = 0;
    let moved = 0;
    for (const { id } of r.rows) {
      if (this.queue?.enqueueMove) {
        await this.queue.enqueueMove(Number(id), to);
        queued++;
      } else if (await moveFile(this.pool, this.storages, Number(id), to)) moved++;
    }
    return { queued, moved };
  }

  /** The disk storage that holds an upload in progress. */
  private staging(name: string) {
    if (name !== this.storages.staging.name) throw new FileError(409, `upload is stored in "${name}", which is not the staging disk`);
    return this.storages.staging;
  }

  private async ownUpload(db: pg.Pool | pg.ClientBase, userId: number, id: string, lock = false) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new FileError(404, "no such upload");
    const r = await db.query(`SELECT * FROM uploads WHERE id = $1 AND user_id = $2 AND expires_at > now()${lock ? " FOR UPDATE" : ""}`, [id, userId]);
    if (!r.rowCount) throw new FileError(404, "no such upload (it may have expired)");
    return r.rows[0];
  }
}

/** Puts an object in the trash: the worker removes it once every signed link to it has expired (URL_SECONDS). */
export async function trashLater(db: pg.Pool | pg.ClientBase, storage: string, key: string): Promise<void> {
  await db.query("INSERT INTO storage_trash (storage, key, remove_after) VALUES ($1, $2, now() + make_interval(secs => $3))", [storage, key, URL_SECONDS]);
}

/**
 * Removes trashed objects that are due. One that cannot be removed now (a storage down or no longer configured) is tried
 * again a day later. Returns how many were removed.
 */
export async function emptyTrash(pool: pg.Pool, storages: StorageRegistry, limit = 1000): Promise<number> {
  const due = await pool.query("SELECT id, storage, key FROM storage_trash WHERE remove_after <= now() ORDER BY remove_after LIMIT $1", [limit]);
  let n = 0;
  for (const t of due.rows) {
    try {
      await storages.get(t.storage).remove(t.key);
      await pool.query("DELETE FROM storage_trash WHERE id = $1", [t.id]);
      n++;
    } catch {
      await pool.query("UPDATE storage_trash SET remove_after = now() + interval '1 day' WHERE id = $1", [t.id]);
    }
  }
  return n;
}

/**
 * The `v` part of a rendition's URL (ADR-0072 amendment): renditions made again keep their storage key, so the URL
 * changes with the time they were made and browsers fetch the new ones instead of a cached copy. The signature does not
 * cover it: it only names a version of what the signature already allows.
 */
export function renditionVersion(processedAt: Date | string | null): string {
  const ms = processedAt === null ? NaN : new Date(processedAt).getTime();
  return Number.isFinite(ms) ? `&v=${ms.toString(36)}` : "";
}

/** Passes at most `limit` bytes through, so a client cannot write past its declared range. */
async function* limitStream(body: Readable, limit: number): AsyncGenerator<Buffer> {
  let left = limit;
  for await (const chunk of body) {
    const buf = chunk as Buffer;
    if (left <= 0) break;
    const part = buf.length > left ? buf.subarray(0, left) : buf;
    left -= part.length;
    yield part;
  }
}

/**
 * In "delete" mode, removes stored originals of processed videos and images whose web version exists
 * and whose delay has passed (ADR-0015), except review shots (ADR-0037). Other files are never touched. Returns how many were deleted.
 */
export async function deleteDueOriginals(pool: pg.Pool, storages: StorageRegistry, limit = 500): Promise<number> {
  const s = await loadSettings(pool);
  if (s["media.originals"] !== "delete") return 0;
  const due = await pool.query(
    `SELECT f.id, f.storage, f.key FROM files f
     WHERE f.status = 'ready' AND f.original_deleted_at IS NULL AND f.kind IN ('video', 'image')
       AND f.processed_at <= now() - make_interval(hours => $1)
       AND EXISTS (SELECT 1 FROM renditions r WHERE r.file_id = f.id AND r.kind = 'web')
       -- a review's shot keeps its original: an export writes the JPEG / PNG bytes (ADR-0037)
       AND NOT EXISTS (SELECT 1 FROM review_shots s WHERE s.file_id = f.id)
     ORDER BY f.processed_at LIMIT $2`,
    [s["media.deleteOriginalsAfterHours"], limit],
  );
  let n = 0;
  for (const f of due.rows) {
    // Mark first: a crash between the two steps leaves a stray file on disk, never a link to a missing one. The file row
    // is locked before the shot check, in its own statement, so a review linking the file as a shot meanwhile (which
    // holds the row FOR SHARE until it commits) is seen: a single UPDATE would re-check only the file row (ADR-0037).
    const c = await pool.connect();
    let marked = false;
    try {
      await c.query("BEGIN");
      // Still ready: a regenerate may have marked the file processing since it was picked (ADR-0072 amendment).
      const row = await c.query("SELECT 1 FROM files WHERE id = $1 AND original_deleted_at IS NULL AND status = 'ready' FOR UPDATE", [f.id]);
      const shot = row.rowCount ? await c.query("SELECT 1 FROM review_shots WHERE file_id = $1 LIMIT 1", [f.id]) : null;
      if (row.rowCount && !shot?.rowCount) {
        await c.query("UPDATE files SET original_deleted_at = now(), updated_at = now() WHERE id = $1", [f.id]);
        marked = true;
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    if (!marked) continue;
    await storages.get(f.storage).remove(f.key);
    n++;
  }
  return n;
}

/**
 * Moves a file with its renditions to another storage (ADR-0024): copies every object and checks its size, switches
 * the file row, then removes the old objects. A failure before the switch leaves the file where it was.
 * Returns false when there was nothing to move.
 */
export async function moveFile(pool: pg.Pool, storages: StorageRegistry, fileId: number, to: string): Promise<boolean> {
  const f = (await pool.query("SELECT * FROM files WHERE id = $1", [fileId])).rows[0] as FileRow | undefined;
  if (!f || f.storage === to) return false;
  const from = storages.get(f.storage);
  const dest = storages.get(to);
  const keys = [...(f.original_deleted_at ? [] : [f.key]), ...(await pool.query("SELECT key FROM renditions WHERE file_id = $1", [fileId])).rows.map((r) => r.key as string)];
  for (const key of keys) {
    const st = await from.stat(key);
    if (!st) throw new FileError(500, `file ${fileId}: ${key} is missing in storage "${from.name}"`);
    await dest.put(key, await from.read(key), st.size);
    const copied = await dest.stat(key);
    if (copied?.size !== st.size) throw new FileError(500, `file ${fileId}: ${key} has ${copied?.size ?? "no"} bytes in "${dest.name}", expected ${st.size}`);
  }
  // Switched only if no rendition changed meanwhile (a regenerate writes new keys on the old storage, ADR-0072
  // amendment): otherwise the copies are dropped and the file stays where it is, whole.
  const renditionKeys = keys.slice(f.original_deleted_at ? 0 : 1).sort();
  const switched = await pool.query(
    `UPDATE files SET storage = $3, updated_at = now() WHERE id = $1 AND storage = $2
        AND coalesce((SELECT array_agg(key ORDER BY key) FROM renditions WHERE file_id = $1), '{}') = $4::text[]`,
    [fileId, f.storage, to, renditionKeys],
  );
  if (!switched.rowCount) {
    for (const key of keys) await dest.remove(key).catch(() => {});
    return false;
  }
  for (const key of keys) await from.remove(key).catch(() => {});
  return true;
}


/** The tile layout the worker stored with a scrub sprite (ADR-0013), or null when it is incomplete. */
export function scrubLayout(extra: unknown): Omit<ScrubSprite, "url"> | null {
  const e = (extra ?? {}) as Record<string, unknown>;
  const n = (k: string) => (Number.isInteger(e[k]) && (e[k] as number) > 0 ? (e[k] as number) : null);
  const frames = n("frames");
  const columns = n("columns");
  const rows = n("rows");
  const tileWidth = n("tileWidth");
  const tileHeight = n("tileHeight");
  if (!frames || !columns || !rows || !tileWidth || !tileHeight || columns * rows < frames) return null;
  return { frames, columns, rows, tileWidth, tileHeight };
}
