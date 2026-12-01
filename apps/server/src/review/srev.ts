// `.srev` packages (Sight's FORMAT.md "Package") for a review (ADR-0037): export with the pictures as data URLs, and
// import into the record and field it is sent to, through the same merge as POST .../merge.

import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { FileService } from "../files/files.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { RC, type MergeStats, type ReviewRow } from "./core.ts";
import { linkShot, loadShots, mergeReview, prepareInput, readReview, resolveTarget, reviewIdOf, ReviewError, type Target } from "./review.ts";

const HEX_ID = /^[0-9a-f]{16}$/;
const DATA_URL = /^data:image\/[a-z0-9.+-]*(;[^,]*)?;base64,(.*)$/is;
/** Largest picture in a package. */
export const MAX_SHOT_BYTES = 32 * 1024 * 1024;
/** Most pictures in one package; each is a file, a link and a journal event. */
export const MAX_SHOTS = 500;
/** Largest export: what an import (the 64 MiB body limit) can take back. */
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
/** How long an import waits for another import of the same review to store its pictures. */
const SHOT_LEASE_WAIT_MS = 30_000;
/** A lease left by a crashed import expires after this; an import of 500 pictures finishes well within it. */
const SHOT_LEASE_SECONDS = 600;

/**
 * Runs `fn` holding the review's picture lease (a row in review_shot_leases). Nothing holds a database connection
 * while it waits or works: a waiter tries, and tries again after a pause (503 after 30 s). An expired lease is taken over.
 */
async function withShotLease<T>(pool: pg.Pool, key: string, fn: () => Promise<T>): Promise<T> {
  const holder = randomUUID();
  const deadline = Date.now() + SHOT_LEASE_WAIT_MS;
  for (let wait = 20; ; wait = Math.min(wait * 2, 200)) {
    const got = await pool.query(
      `INSERT INTO review_shot_leases (review_key, holder, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT (review_key) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
       WHERE review_shot_leases.expires_at < now()
       RETURNING holder`,
      [key, holder, SHOT_LEASE_SECONDS],
    );
    if (got.rowCount) break;
    if (Date.now() > deadline) throw new ReviewError(503, "another import of this review is still storing its pictures; try again");
    await new Promise((r) => setTimeout(r, wait));
  }
  try {
    return await fn();
  } finally {
    await pool.query("DELETE FROM review_shot_leases WHERE review_key = $1 AND holder = $2", [key, holder]).catch(() => {});
  }
}

export interface ExportOptions {
  /** Written as `app`, e.g. "Coreline 0.1.0". */
  app: string;
  /** The sender's name. */
  author: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const extOf = (name: string) => {
  const m = /(\.[^./\\]+)$/.exec(name);
  return m ? m[1]!.toLowerCase() : "";
};

/** The picture type by its bytes, as Sight decides it (FORMAT.md "Shots": JPEG or PNG); null for anything else. */
export function pictureType(b: Buffer): "image/jpeg" | "image/png" | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}

/** Shot ids the live rows use: notes' and replies' pictures (not deleted replies'), reference images. */
export function usedShots(rows: readonly ReviewRow[]): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v) out.add(v);
  };
  for (const r of rows) {
    if (r.deleted_at != null) continue;
    const d = r.data;
    if (Array.isArray(d.shots)) d.shots.forEach(add);
    add(d.shot);
    if (Array.isArray(d.replies)) for (const x of d.replies) if (isObj(x) && !x.deleted && Array.isArray(x.shots)) x.shots.forEach(add);
  }
  return out;
}

/** This server's stable id (migration 0016, `server_identity`). */
export async function serverId(db: pg.Pool | pg.ClientBase): Promise<string> {
  return String((await db.query("SELECT id FROM server_identity")).rows[0].id);
}

/**
 * A review as a FORMAT.md v1 package: live rows, tombstones, the media's identity, and the pictures the live rows use
 * as data URLs (as Sight's build_package). A picture whose bytes cannot be read is left out, as Sight does.
 */
export async function exportReview(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  files: FileService | undefined,
  target: Target,
  opts: ExportOptions,
): Promise<Record<string, unknown>> {
  const review = await readReview(pool, schema, access, files, target);
  const server = await serverId(pool);
  const file = review.file as { id: number; name: string; size: number; kind: string | null; width: number | null; height: number | null; duration: number | null } | null;
  const asset = file
    ? {
        id: `coreline:${server}:${file.id}`,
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
    : { id: `coreline:${server}:${target.type}:${target.id}:${target.field}`, name: null, path: null, ext: null, kind: null, size: null, mtime: null, width: null, height: null, duration: null };
  const shots: Record<string, string> = {};
  let total = Buffer.byteLength(JSON.stringify(review.rows));
  if (files) {
    const used = usedShots(review.rows);
    for (const [shot, view] of Object.entries(review.shots)) {
      if (!used.has(shot)) continue;
      let bytes: Buffer;
      try {
        const where = await files.locate(view.file, "original");
        if (!where) continue;
        const chunks: Buffer[] = [];
        for await (const c of await files.storage(where.storage).read(where.key)) chunks.push(c as Buffer);
        bytes = Buffer.concat(chunks);
      } catch {
        continue; // missing bytes or a storage no longer configured
      }
      const mime = pictureType(bytes);
      if (!mime) continue;
      total += Math.ceil(bytes.length / 3) * 4;
      if (total > MAX_EXPORT_BYTES) throw new ReviewError(413, `the review with its pictures is larger than ${MAX_EXPORT_BYTES} bytes, which an import cannot take back`);
      shots[shot] = `data:${mime};base64,${bytes.toString("base64")}`;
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
  /** Pictures left out: not decodable, or not JPEG / PNG. */
  shotsSkipped: number;
}

const BUNDLE_FORMAT = "sight-review-bundle";
const BUNDLE_VERSION = 1;

/** The one package of a bundle, with the header checks of Sight's review.parse_review_file. */
function onlyClip(bundle: Record<string, unknown>): unknown {
  const version = bundle.version === undefined || bundle.version === null || bundle.version === false || bundle.version === "" || bundle.version === 0 ? 0 : Number(bundle.version);
  if (!Number.isInteger(version)) throw new ReviewError(400, "review file is incomplete");
  if (version > BUNDLE_VERSION) throw new ReviewError(400, "this review file was made by a newer Sight");
  const pkgs = bundle.packages;
  if (!Array.isArray(pkgs)) throw new ReviewError(400, "review file is incomplete");
  if (!pkgs.length) throw new ReviewError(400, "this review file holds no clips");
  if (pkgs.length > 1) throw new ReviewError(400, "this is a review bundle of several clips; import each clip's package into its own record");
  return pkgs[0];
}

/**
 * Imports a package into the review it is sent to. Everything is checked first (access, the package, every row), so a
 * refused import stores nothing. Then pictures are uploaded as the importing user and linked as shots, one import of a
 * review at a time (hex ids kept, others derived from the bytes, as Sight's review.put_shot), and the rows are merged
 * with the authors given. A bundle of one clip is its package; a larger bundle is refused, its clips name other files.
 */
export async function importReview(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  files: FileService | undefined,
  target: Target,
  pkg: unknown,
): Promise<ImportResult> {
  // A bundle (FORMAT.md "Bundle") with one clip is that clip's package: Sight's HTML page writes one when a reviewer
  // answers one clip (ADR-0041). Clips of a larger bundle name other files, so it is refused.
  if (isObj(pkg) && pkg.format === BUNDLE_FORMAT) pkg = onlyClip(pkg);
  // The package checks of Sight's review._check_package, with its messages.
  if (!isObj(pkg) || pkg.format !== RC.FORMAT) throw new ReviewError(400, "not a Sight review file");
  const version = pkg.version === undefined || pkg.version === null || pkg.version === false || pkg.version === "" || pkg.version === 0 ? 0 : Number(pkg.version);
  if (!Number.isInteger(version)) throw new ReviewError(400, "review file is incomplete");
  if (version > RC.FORMAT_VERSION) throw new ReviewError(400, "this review file was made by a newer Sight");
  if (!Array.isArray(pkg.annotations) || !isObj(pkg.asset)) throw new ReviewError(400, "review file is incomplete");
  const deleted = Array.isArray(pkg.deleted) ? pkg.deleted : [];
  const shotsIn = isObj(pkg.shots) ? pkg.shots : {};

  // Refuse before storing any picture when the user may not write the review or a row would be refused.
  await resolveTarget(pool, schema, access, target, "write");
  const shotMap: Record<string, string> = {};
  const pictures: Array<{ id: string; bytes: Buffer; mime: "image/jpeg" | "image/png" }> = [];
  let shotsSkipped = 0;
  const entries = Object.entries(shotsIn);
  if (entries.length > MAX_SHOTS) throw new ReviewError(400, `a review file holds at most ${MAX_SHOTS} pictures`);
  for (const [sid, url] of entries) {
    const m = typeof url === "string" ? DATA_URL.exec(url) : null;
    if (m && (m[2]!.length * 3) / 4 > MAX_SHOT_BYTES + 3) throw new ReviewError(413, `picture ${sid} is larger than ${MAX_SHOT_BYTES} bytes`);
    const bytes = m ? Buffer.from(m[2]!, "base64") : Buffer.alloc(0);
    // Sight skips what it cannot decode; FORMAT.md pictures are JPEG or PNG, told by their bytes.
    const mime = pictureType(bytes);
    if (!mime) {
      shotsSkipped++;
      continue;
    }
    const id = HEX_ID.test(sid.toLowerCase()) ? sid.toLowerCase() : createHash("sha1").update(bytes).digest("hex").slice(0, 16);
    if (id !== sid) shotMap[sid] = id;
    pictures.push({ id, bytes, mime });
  }
  const input = { rows: pkg.annotations, deleted, rederive: true, shotMap };
  prepareInput(target, input, { dryMerge: true });
  // The rows as the merge would store them, against the stored review: a capability missing for any row (ADR-0039)
  // is refused here, before a picture is stored or a shot linked.
  await mergeReview(pool, schema, access, target, { ...input, dryRun: true });
  const { caps } = await resolveTarget(pool, schema, access, target, "write");
  if (pictures.length && !caps.includes("write")) throw new ReviewError(403, `you may not add pictures to the review of ${target.type} ${target.id} (needs "write")`);

  let shotsAdded = 0;
  if (pictures.length) {
    if (!files) throw new ReviewError(503, "file storage is not configured on this server");
    // One import of a review stores its pictures at a time, so two imports of one package store each picture once.
    shotsAdded = await withShotLease(pool, `${target.type}:${target.id}:${target.field}`, async () => {
      let added = 0;
      const reviewId = await reviewIdOf(pool, target);
      const known = reviewId === null ? new Map<string, number>() : await loadShots(pool, reviewId, pictures.map((x) => x.id));
      for (const pic of pictures) {
        if (known.has(pic.id)) continue;
        // Upload limits answer as for any upload (413, 429 with details): FileError goes through as it is.
        const up = await files.createUpload(access.user, { name: `shot-${pic.id}.${pic.mime === "image/png" ? "png" : "jpg"}`, size: pic.bytes.length, mime: pic.mime });
        await files.appendChunk(access.user.id, up.id, { start: 0, end: pic.bytes.length - 1, total: pic.bytes.length }, Readable.from([pic.bytes]));
        const f = await files.completeUpload(access.user.id, up.id);
        try {
          const r = await linkShot(pool, schema, access, target, pic.id, f.id);
          if (r.created) added++;
        } catch (e) {
          // A client linked this shot id meanwhile (PUT .../shots/:id): it is that picture now; this upload stays
          // unused, as an upload never attached to a record does.
          if (!(e instanceof ReviewError && e.status === 409)) throw e;
        }
        known.set(pic.id, f.id);
      }
      return added;
    });
  }
  const merged = await mergeReview(pool, schema, access, target, input);
  return { stats: merged.stats, changed: merged.changed, seq: merged.seq, shotsAdded, shotsSkipped };
}
