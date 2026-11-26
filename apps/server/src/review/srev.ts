// `.srev` packages (Sight's FORMAT.md "Package") for a review (ADR-0037): export with the pictures as data URLs, and
// import into the record and field it is sent to, through the same merge as POST .../merge.

import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { FileError, type FileService } from "../files/files.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { RC, type MergeStats, type ReviewRow } from "./core.ts";
import { linkShot, loadShots, mergeReview, readReview, resolveTarget, reviewIdOf, ReviewError, type Target } from "./review.ts";

const HEX_ID = /^[0-9a-f]{16}$/;
const DATA_URL = /^data:(image\/[a-z0-9.+-]+)(;[^,]*)?;base64,(.*)$/is;
/** Largest picture in a package. */
export const MAX_SHOT_BYTES = 32 * 1024 * 1024;

export interface ExportOptions {
  /** The server's host name, for the asset id `coreline:<host>:<file id>`. */
  host: string;
  /** Written as `app`, e.g. "Coreline 0.1.0". */
  app: string;
  /** The sender's name. */
  author: string;
}

const extOf = (name: string) => {
  const m = /(\.[^./\\]+)$/.exec(name);
  return m ? m[1]!.toLowerCase() : "";
};

/** A review as a FORMAT.md v1 package: live rows, tombstones, the media's identity and the pictures as data URLs. */
export async function exportReview(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  files: FileService | undefined,
  target: Target,
  opts: ExportOptions,
): Promise<Record<string, unknown>> {
  const review = await readReview(pool, schema, access, files, target);
  const file = review.file as { id: number; name: string; size: number; kind: string | null; width: number | null; height: number | null; duration: number | null } | null;
  const asset = file
    ? {
        id: `coreline:${opts.host}:${file.id}`,
        name: file.name,
        path: file.name,
        ext: extOf(file.name),
        kind: file.kind ?? "other",
        size: file.size,
        mtime: null,
        width: file.width,
        height: file.height,
        duration: file.duration,
      }
    : { id: `coreline:${opts.host}:${target.type}:${target.id}:${target.field}`, name: null, path: null, ext: null, kind: null, size: null, mtime: null, width: null, height: null, duration: null };
  const shots: Record<string, string> = {};
  if (files) {
    for (const [shot, view] of Object.entries(review.shots)) {
      const where = await files.locate(view.file, "original");
      if (!where) continue;
      const chunks: Buffer[] = [];
      for await (const c of await files.storage(where.storage).read(where.key)) chunks.push(c as Buffer);
      shots[shot] = `data:${where.mime};base64,${Buffer.concat(chunks).toString("base64")}`;
    }
  }
  return {
    format: RC.FORMAT,
    version: RC.FORMAT_VERSION,
    app: opts.app,
    exported_at: Date.now(),
    author: opts.author,
    asset,
    annotations: review.rows,
    deleted: review.deleted,
    shots,
  };
}

export interface ImportResult {
  stats: MergeStats;
  changed: ReviewRow[];
  seq: number | null;
  /** Pictures stored by this import (already known ones are not stored again). */
  shotsAdded: number;
}

/**
 * Imports a package into the review it is sent to. Pictures are uploaded as the importing user and linked as shots
 * first (hex ids kept, others derived from the bytes, as Sight's review.put_shot does), then the rows are merged with
 * the authors given. A bundle is refused: its clips name other files.
 */
export async function importReview(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  files: FileService | undefined,
  target: Target,
  pkg: unknown,
): Promise<ImportResult> {
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new ReviewError(400, "not a Sight review file");
  const p = pkg as Record<string, unknown>;
  if (p.format === "sight-review-bundle") throw new ReviewError(400, "this is a review bundle of several clips; import each clip's package into its own record");
  if (p.format !== RC.FORMAT) throw new ReviewError(400, "not a Sight review file");
  if (typeof p.version !== "number" || p.version > RC.FORMAT_VERSION) throw new ReviewError(400, "this review file was made by a newer Sight");
  if (!p.asset || typeof p.asset !== "object") throw new ReviewError(400, "the review file has no asset");
  if (!Array.isArray(p.annotations)) throw new ReviewError(400, "the review file has no annotations list");
  const deleted = p.deleted === undefined || p.deleted === null ? [] : p.deleted;
  if (!Array.isArray(deleted)) throw new ReviewError(400, "deleted must be a list");
  const shotsIn = p.shots === undefined || p.shots === null ? {} : p.shots;
  if (typeof shotsIn !== "object" || Array.isArray(shotsIn)) throw new ReviewError(400, "shots must be an object");

  // Refuse before storing any picture when the user may not write the review.
  await resolveTarget(pool, schema, access, target, "write");
  const shotMap: Record<string, string> = {};
  const pictures: Array<{ id: string; bytes: Buffer; mime: string }> = [];
  for (const [sid, url] of Object.entries(shotsIn as Record<string, unknown>)) {
    const m = typeof url === "string" ? DATA_URL.exec(url) : null;
    // Sight skips what it cannot decode too; FORMAT.md pictures are JPEG or PNG.
    if (!m || !["image/jpeg", "image/png"].includes(m[1]!.toLowerCase())) continue;
    const bytes = Buffer.from(m[3]!, "base64");
    if (bytes.length === 0) continue;
    if (bytes.length > MAX_SHOT_BYTES) throw new ReviewError(400, `picture ${sid} is larger than ${MAX_SHOT_BYTES} bytes`);
    const id = HEX_ID.test(sid.toLowerCase()) ? sid.toLowerCase() : createHash("sha1").update(bytes).digest("hex").slice(0, 16);
    if (id !== sid) shotMap[sid] = id;
    pictures.push({ id, bytes, mime: m[1]!.toLowerCase() });
  }
  let shotsAdded = 0;
  if (pictures.length) {
    if (!files) throw new ReviewError(503, "file storage is not configured on this server");
    const reviewId = await reviewIdOf(pool, target);
    const known = reviewId === null ? new Map<string, number>() : await loadShots(pool, reviewId, pictures.map((x) => x.id));
    for (const pic of pictures) {
      if (known.has(pic.id)) continue;
      const ext = pic.mime === "image/png" ? "png" : "jpg";
      try {
        const up = await files.createUpload(access.user, { name: `shot-${pic.id}.${ext}`, size: pic.bytes.length, mime: pic.mime });
        await files.appendChunk(access.user.id, up.id, { start: 0, end: pic.bytes.length - 1, total: pic.bytes.length }, Readable.from([pic.bytes]));
        const f = await files.completeUpload(access.user.id, up.id);
        const r = await linkShot(pool, schema, access, target, pic.id, f.id);
        known.set(pic.id, f.id);
        if (r.created) shotsAdded++;
      } catch (e) {
        if (e instanceof FileError) throw new ReviewError(e.status === 429 || e.status === 413 ? 400 : e.status, `picture ${pic.id}: ${e.message}`);
        // Another import linked the same picture meanwhile: it is the same picture (same id).
        if (e instanceof ReviewError && e.status === 409) continue;
        throw e;
      }
    }
  }
  const merged = await mergeReview(pool, schema, access, target, { rows: p.annotations, deleted, rederive: true, shotMap });
  return { stats: merged.stats, changed: merged.changed, seq: merged.seq, shotsAdded };
}
