// Reading members of a .zip kept in a storage, without unpacking it anywhere (ADR-0040, model archives): a 3D model
// with its textures and buffers is uploaded as one archive, and the review screen loads its members by name.
// Only the central directory and the asked member's bytes are read (range reads), so it works the same on the server
// disk and on object storages. Nothing is ever written to disk or executed; names are only keys into the directory.
// Supports stored and deflated members and ZIP64; refuses encrypted members.

import { Readable, Transform } from "node:stream";
import { createInflateRaw } from "node:zlib";

/** At most this many entries in an archive's directory. */
export const MAX_ENTRIES = 20_000;
/** A member larger than this, unpacked, is refused (and an inflate that grows past its declared size is cut). */
export const MAX_MEMBER_BYTES = 512 * 1024 ** 2;
/** A deflated member may unpack to at most this many times its packed size (above 1 MiB): a bomb is refused. */
export const MAX_RATIO = 1000;
/** The central directory may be at most this large: 20,000 entries with names of reasonable length. */
export const MAX_DIRECTORY_BYTES = 8 * 1024 ** 2;
/** Entries with a longer name are left out (no real model path is this long). */
export const MAX_NAME_BYTES = 1024;

export class ZipError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ZipMember {
  /** The member's path, normalized: "/" separators, no leading "/" or "./". */
  path: string;
  size: number;
  compressedSize: number;
  method: number;
  localOffset: number;
}

/** Reads bytes [start, end] (inclusive) of the archive. */
export type ReadRange = (start: number, end: number) => Promise<Buffer>;

/**
 * The archive's member list. Directories, entries whose path climbs out (`..`) or is absolute on Windows, and
 * duplicate paths (the first wins) are left out.
 */
export async function readZipIndex(read: ReadRange, size: number): Promise<ZipMember[]> {
  if (size < 22) throw new ZipError(415, "not a zip archive");
  // The end-of-central-directory record is in the last 22 bytes plus a comment of at most 64 KiB.
  const tailStart = Math.max(0, size - (22 + 0xffff));
  const tail = await read(tailStart, size - 1);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError(415, "not a zip archive");
  let count = tail.readUInt16LE(eocd + 10);
  let dirSize = tail.readUInt32LE(eocd + 12);
  let dirOffset = tail.readUInt32LE(eocd + 16);
  // ZIP64: a locator just before the record points at the ZIP64 end record with the real values.
  if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
    const at = Number(tail.readBigUInt64LE(eocd - 20 + 8));
    if (!(at >= 0 && at + 56 <= size)) throw new ZipError(415, "broken ZIP64 directory");
    const rec = await read(at, at + 55);
    if (rec.length < 56 || rec.readUInt32LE(0) !== 0x06064b50) throw new ZipError(415, "broken ZIP64 directory");
    count = Number(rec.readBigUInt64LE(32));
    dirSize = Number(rec.readBigUInt64LE(40));
    dirOffset = Number(rec.readBigUInt64LE(48));
  }
  if (count > MAX_ENTRIES) throw new ZipError(415, `the archive has more than ${MAX_ENTRIES} entries`);
  if (dirSize > MAX_DIRECTORY_BYTES) throw new ZipError(415, "the archive's directory is too large");
  if (dirOffset + dirSize > size) throw new ZipError(415, "broken zip directory");
  const dir = dirSize ? await read(dirOffset, dirOffset + dirSize - 1) : Buffer.alloc(0);
  const out: ZipMember[] = [];
  const seen = new Set<string>();
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50) throw new ZipError(415, "broken zip directory");
    const flags = dir.readUInt16LE(p + 8);
    const method = dir.readUInt16LE(p + 10);
    let compressedSize = dir.readUInt32LE(p + 20);
    let usize = dir.readUInt32LE(p + 24);
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    let localOffset = dir.readUInt32LE(p + 42);
    const rawName = dir.subarray(p + 46, p + 46 + nameLen);
    // Bit 11: UTF-8 names; older tools wrote CP437, read here as latin1 (ASCII names, the usual case, are the same).
    const name = (flags & 0x800 ? rawName.toString("utf8") : rawName.toString("latin1"));
    const extra = dir.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    // ZIP64 extra field: the 8-byte values for the fields that hold 0xFFFFFFFF, in this order.
    for (let e = 0; e + 4 <= extra.length; ) {
      const id = extra.readUInt16LE(e);
      const len = extra.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        const next = () => {
          const v = q + 8 <= e + 4 + len ? Number(extra.readBigUInt64LE(q)) : NaN;
          q += 8;
          return v;
        };
        if (usize === 0xffffffff) usize = next();
        if (compressedSize === 0xffffffff) compressedSize = next();
        if (localOffset === 0xffffffff) localOffset = next();
      }
      e += 4 + len;
    }
    p += 46 + nameLen + extraLen + commentLen;
    const path = normalizeMemberPath(name);
    const sane = [usize, compressedSize, localOffset].every(Number.isFinite) && localOffset + 30 + compressedSize <= size;
    if (!path || nameLen > MAX_NAME_BYTES || flags & 0x1 || seen.has(path) || !sane) continue;
    seen.add(path);
    out.push({ path, size: usize, compressedSize, method, localOffset });
  }
  return out;
}

/** A member name as a safe relative path, or null (a directory, or a path that climbs out or is absolute). */
export function normalizeMemberPath(name: string): string | null {
  if (!name || name.endsWith("/") || name.endsWith("\\")) return null;
  const s = name.replace(/\\/g, "/");
  if (/^[a-z]:/i.test(s) || s.includes("\0")) return null;
  const parts = s.split("/").filter((x) => x !== "" && x !== ".");
  if (!parts.length || parts.includes("..")) return null;
  return parts.join("/");
}

/**
 * The member a loader asks for: the exact path, else the same path in any letter case, else the one member whose
 * file name matches in any letter case (a model naming its textures by another folder, or a Windows path, as
 * Sight's model-res finds them). Null when none, or when a name-only match is ambiguous.
 */
export function findMember(members: ZipMember[], asked: string): ZipMember | null {
  const path = normalizeMemberPath(asked);
  if (!path) return null;
  const exact = members.find((m) => m.path === path);
  if (exact) return exact;
  const lower = path.toLowerCase();
  const sameCase = members.filter((m) => m.path.toLowerCase() === lower);
  if (sameCase.length) return sameCase[0]!;
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  const byName = members.filter((m) => m.path.slice(m.path.lastIndexOf("/") + 1).toLowerCase() === base);
  return byName.length === 1 ? byName[0]! : null;
}

/**
 * A member's bytes as a stream, unpacked. `open(start, end)` streams that byte range of the archive. A deflated
 * member that unpacks to more than its declared size fails (a zip bomb cannot run past what the directory says).
 */
export async function openMember(
  read: ReadRange,
  open: (start: number, end: number) => Promise<Readable>,
  m: ZipMember,
  archiveSize: number,
): Promise<Readable> {
  if (m.method !== 0 && m.method !== 8) throw new ZipError(415, `member "${m.path}" uses an unsupported compression`);
  if (m.size > MAX_MEMBER_BYTES) throw new ZipError(413, `member "${m.path}" is too large`);
  if (m.method === 0 && m.size !== m.compressedSize) throw new ZipError(415, `member "${m.path}" has inconsistent sizes`);
  if (m.method === 8 && m.size > 1024 ** 2 && m.size > m.compressedSize * MAX_RATIO) throw new ZipError(415, `member "${m.path}" unpacks too far`);
  if (m.localOffset + 30 > archiveSize) throw new ZipError(415, "broken zip member");
  const header = await read(m.localOffset, m.localOffset + 29);
  if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) throw new ZipError(415, "broken zip member");
  const start = m.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (start + m.compressedSize > archiveSize) throw new ZipError(415, "broken zip member");
  if (m.compressedSize === 0) {
    if (m.size !== 0) throw new ZipError(415, "broken zip member");
    return Readable.from([]);
  }
  const raw = await open(start, start + m.compressedSize - 1);
  // Exactly the declared size comes out, or the stream fails: the response's Content-Length is that size.
  let total = 0;
  const exact = new Transform({
    transform(chunk: Buffer, _enc, done) {
      total += chunk.length;
      if (total > m.size) done(new ZipError(415, `member "${m.path}" unpacks past its declared size`));
      else done(null, chunk);
    },
    flush(done) {
      done(total === m.size ? null : new ZipError(415, `member "${m.path}" is shorter than declared`));
    },
  });
  raw.on("error", (e) => exact.destroy(e));
  if (m.method === 0) return raw.pipe(exact);
  const inflate = createInflateRaw();
  inflate.on("error", (e) => exact.destroy(e));
  return raw.pipe(inflate).pipe(exact);
}

/** Content types for members a viewer loads; anything else is served as bytes to download, never rendered. */
const MEMBER_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".ktx2": "image/ktx2",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

/** The content type to serve a member with; text, HTML, SVG and everything unknown are plain bytes. */
export function memberType(path: string): string {
  const dot = path.lastIndexOf(".");
  return (dot >= 0 && MEMBER_TYPES[path.slice(dot).toLowerCase()]) || "application/octet-stream";
}

/** Whether a stored file is a zip archive, by its name or type. */
export function isZip(file: { name: string; mime: string }): boolean {
  return /\.zip$/i.test(file.name) || file.mime === "application/zip" || file.mime === "application/x-zip-compressed";
}
