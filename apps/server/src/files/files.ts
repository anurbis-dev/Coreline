// Uploads, files, signed media URLs (ADR-0013).

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type pg from "pg";
import type { StorageRegistry } from "./storage.ts";

export const MAX_FILE_SIZE = 20 * 1024 ** 3;
export const MAX_CHUNK = 64 * 1024 ** 2;
export const UPLOAD_HOURS = 24;
export const URL_SECONDS = 6 * 3600;

export class FileError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Sends a file to the media worker; the server only enqueues. */
export interface MediaQueue {
  enqueue(fileId: number): Promise<void>;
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

  constructor(pool: pg.Pool, storages: StorageRegistry, secret: string, queue: MediaQueue | null) {
    if (secret.length < 16) throw new Error("the media URL secret must be at least 16 characters");
    this.pool = pool;
    this.storages = storages;
    this.secret = Buffer.from(secret);
    this.queue = queue;
  }

  // --- Upload ------------------------------------------------------------------------------------

  async createUpload(userId: number, input: { name: string; size: number; mime: string }): Promise<{ id: string; received: number }> {
    const name = input.name.trim();
    if (!name || name.length > 255 || /[\u0000/\\]/.test(name)) throw new FileError(400, "invalid file name");
    if (!Number.isInteger(input.size) || input.size < 0 || input.size > MAX_FILE_SIZE) throw new FileError(400, `size must be 0..${MAX_FILE_SIZE} bytes`);
    const mime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(input.mime) ? input.mime.toLowerCase() : "application/octet-stream";
    const id = randomUUID();
    const storage = this.storages.default;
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
      const storage = this.storages.get(u.storage);
      try {
        await storage.put(u.key, Readable.from(limitStream(body, length)), { append: true });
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
  async completeUpload(userId: number, id: string, expectedSha256?: string): Promise<FileRow> {
    const u = await this.ownUpload(this.pool, userId, id);
    if (Number(u.received) !== Number(u.size)) throw new FileError(409, `upload has ${u.received} of ${u.size} bytes`, { received: Number(u.received) });
    const storage = this.storages.get(u.storage);
    const hash = createHash("sha256");
    for await (const chunk of storage.read(u.key)) hash.update(chunk as Buffer);
    const sha256 = hash.digest("hex");
    if (expectedSha256 && expectedSha256.toLowerCase() !== sha256) throw new FileError(400, "SHA-256 does not match the uploaded bytes");
    const client = await this.pool.connect();
    let file: FileRow;
    try {
      await client.query("BEGIN");
      const r = await client.query(
        `INSERT INTO files (storage, key, name, size, mime, sha256, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [u.storage, u.key, u.name, u.size, u.mime, sha256, userId],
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
    if (this.queue) await this.queue.enqueue(file.id);
    else await this.pool.query("UPDATE files SET status = 'ready' WHERE id = $1", [file.id]);
    return (await this.get(file.id))!;
  }

  /** Removes expired, unfinished uploads and their bytes. */
  async purgeExpiredUploads(): Promise<number> {
    const r = await this.pool.query("DELETE FROM uploads WHERE expires_at < now() RETURNING storage, key");
    for (const row of r.rows) await this.storages.get(row.storage).remove(row.key);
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
    const url = (kind: string) => `${baseUrl}/api/media/${f.id}/${kind}?exp=${exp}&sig=${this.sign(f.id, kind, exp)}`;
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
      urls: { original: url("original"), ...Object.fromEntries(renditions.map((r) => [r.kind, url(r.kind)])) },
      renditions: Object.fromEntries(renditions.map((r) => [r.kind, { mime: r.mime, size: Number(r.size), width: r.width, height: r.height, ...r.extra }])),
      expiresAt: new Date(exp * 1000).toISOString(),
    };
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
    if (kind === "original") return { storage: f.storage, key: f.key, mime: f.mime, size: Number(f.size), name: f.name };
    const r = (await this.pool.query("SELECT * FROM renditions WHERE file_id = $1 AND kind = $2", [fileId, kind])).rows[0] as RenditionRow | undefined;
    return r ? { storage: f.storage, key: r.key, mime: r.mime, size: Number(r.size), name: `${f.name}.${kind}` } : null;
  }

  storage(name: string) {
    return this.storages.get(name);
  }

  private async ownUpload(db: pg.Pool | pg.ClientBase, userId: number, id: string, lock = false) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new FileError(404, "no such upload");
    const r = await db.query(`SELECT * FROM uploads WHERE id = $1 AND user_id = $2 AND expires_at > now()${lock ? " FOR UPDATE" : ""}`, [id, userId]);
    if (!r.rowCount) throw new FileError(404, "no such upload (it may have expired)");
    return r.rows[0];
  }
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
