// Gaussian splat files read for posters (ADR-0118): PLY (3DGS attributes), .splat, SPZ (v2–v4), KSPLAT (v0.1+,
// compression 0–2) and SOG (PlayCanvas, meta v1 and v2). Each reader decodes what a still needs and nothing more:
// centre, scale, rotation, opacity and the base colour (spherical harmonics degree 0). Higher SH bands are skipped.
//
// A file with more splats than the budget is read with a stride (every k-th splat), so a huge scan costs the same
// memory as a budget-sized one. Layouts follow the formats' own readers (Spark, the PlayCanvas splat-transform
// reference, Niantic's SPZ, mkkellogg's GaussianSplats3D); everything is in the file's own frame (Y down for 3DGS
// exports), turned upright by the renderer as Sight turns it.

import { spawn } from "node:child_process";
import { createGunzip } from "node:zlib";
import * as zlib from "node:zlib";
import { readZipIndex, openMember, findMember, type ZipMember } from "../../server/src/files/zip.ts";
import { Readable } from "node:stream";

/** Random access to a file's bytes: a local file or a buffer (a member read from an archive). */
export interface ByteSource {
  size: number;
  /** Up to `length` bytes from `start` (fewer at the end). */
  read(start: number, length: number): Promise<Buffer>;
}

/** A source over bytes already in memory. */
export function bufferSource(b: Buffer): ByteSource {
  return { size: b.length, read: async (start, length) => b.subarray(start, Math.min(b.length, start + length)) };
}

/** The decoded splats, in the file's frame. Scales are linear (one sigma); rotations are (w, x, y, z). */
export interface Splats {
  /** How many splats the file holds. */
  total: number;
  /** How many were read (every `stride`-th). */
  count: number;
  stride: number;
  pos: Float32Array;
  scale: Float32Array;
  rot: Float32Array;
  /** Base colour, display-referred 0–1 (may exceed the range before clamping). */
  rgb: Float32Array;
  alpha: Float32Array;
}

/** A variant the poster does not draw (it keeps the icon, no failure): the reason says which. */
export class SplatUnsupported extends Error {}

/** The splat file formats the poster reads, by the review screen's file type names. */
export type SplatFormat = "ply" | "splat" | "spz" | "ksplat" | "sog";

/** More splats than this in one file are refused: the file is not a reasonable poster source. */
export const MAX_SPLATS_IN_FILE = 200_000_000;
/** SH degree 0 to colour: 0.5 + C0 · f_dc. */
export const SH_C0 = 0.28209479177387814;

const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));

/** Collects every `stride`-th splat of `total` into typed arrays. */
class Sink implements Splats {
  total: number;
  count: number;
  stride: number;
  pos: Float32Array;
  scale: Float32Array;
  rot: Float32Array;
  rgb: Float32Array;
  alpha: Float32Array;
  constructor(total: number, budget: number) {
    if (!(total > 0)) throw new Error("the file holds no splats");
    if (total > MAX_SPLATS_IN_FILE) throw new Error(`the file holds ${total} splats, more than ${MAX_SPLATS_IN_FILE} are not drawn`);
    this.total = total;
    this.stride = Math.max(1, Math.ceil(total / Math.max(1, budget)));
    this.count = Math.ceil(total / this.stride);
    this.pos = new Float32Array(this.count * 3);
    this.scale = new Float32Array(this.count * 3);
    this.rot = new Float32Array(this.count * 4);
    this.rgb = new Float32Array(this.count * 3);
    this.alpha = new Float32Array(this.count);
  }
  /** The slot of splat `i` of the file, or -1 when it is skipped. */
  slot(i: number): number {
    return i % this.stride === 0 ? i / this.stride : -1;
  }
  set(j: number, x: number, y: number, z: number, sx: number, sy: number, sz: number, qw: number, qx: number, qy: number, qz: number, r: number, g: number, b: number, a: number): void {
    const j3 = j * 3;
    const j4 = j * 4;
    this.pos[j3] = x;
    this.pos[j3 + 1] = y;
    this.pos[j3 + 2] = z;
    this.scale[j3] = sx;
    this.scale[j3 + 1] = sy;
    this.scale[j3 + 2] = sz;
    this.rot[j4] = qw;
    this.rot[j4 + 1] = qx;
    this.rot[j4 + 2] = qy;
    this.rot[j4 + 3] = qz;
    this.rgb[j3] = r;
    this.rgb[j3 + 1] = g;
    this.rgb[j3 + 2] = b;
    this.alpha[j] = a;
  }
}

/** Reads `[start, start + length)` whole, or fails: a file shorter than its header says is broken. */
async function exact(src: ByteSource, start: number, length: number): Promise<Buffer> {
  if (start + length > src.size) throw new Error("the file is shorter than its header says");
  const parts: Buffer[] = [];
  let got = 0;
  while (got < length) {
    const b = await src.read(start + got, Math.min(length - got, 64 << 20));
    if (!b.length) throw new Error("the file is shorter than its header says");
    parts.push(b);
    got += b.length;
  }
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, length);
}

/**
 * Visits fixed-size records `[0, count)` at `offset` in chunks, calling `each` with a view on the record's chunk
 * and its byte offset in it, for the records the sink keeps.
 */
async function records(src: ByteSource, offset: number, size: number, count: number, sink: Sink, each: (v: DataView, at: number, j: number) => void): Promise<void> {
  if (offset + size * count > src.size) throw new Error("the file is shorter than its header says");
  const perChunk = Math.max(1, Math.floor((8 << 20) / size));
  for (let first = 0; first < count; first += perChunk) {
    const n = Math.min(perChunk, count - first);
    // Skip chunks without a kept record (a large stride): nothing to read.
    const nextKept = Math.ceil(first / sink.stride) * sink.stride;
    if (nextKept >= first + n) continue;
    const b = await exact(src, offset + first * size, n * size);
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let i = nextKept; i < first + n; i += sink.stride) each(v, (i - first) * size, i / sink.stride);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// PLY

const PLY_TYPES: Record<string, { size: number; get: (v: DataView, o: number, le: boolean) => number }> = {
  char: { size: 1, get: (v, o) => v.getInt8(o) },
  int8: { size: 1, get: (v, o) => v.getInt8(o) },
  uchar: { size: 1, get: (v, o) => v.getUint8(o) },
  uint8: { size: 1, get: (v, o) => v.getUint8(o) },
  short: { size: 2, get: (v, o, le) => v.getInt16(o, le) },
  int16: { size: 2, get: (v, o, le) => v.getInt16(o, le) },
  ushort: { size: 2, get: (v, o, le) => v.getUint16(o, le) },
  uint16: { size: 2, get: (v, o, le) => v.getUint16(o, le) },
  int: { size: 4, get: (v, o, le) => v.getInt32(o, le) },
  int32: { size: 4, get: (v, o, le) => v.getInt32(o, le) },
  uint: { size: 4, get: (v, o, le) => v.getUint32(o, le) },
  uint32: { size: 4, get: (v, o, le) => v.getUint32(o, le) },
  float: { size: 4, get: (v, o, le) => v.getFloat32(o, le) },
  float32: { size: 4, get: (v, o, le) => v.getFloat32(o, le) },
  double: { size: 8, get: (v, o, le) => v.getFloat64(o, le) },
  float64: { size: 8, get: (v, o, le) => v.getFloat64(o, le) },
};

interface PlyElement {
  name: string;
  count: number;
  props: { name: string; type: string; list: boolean }[];
}

/** A PLY header: format, elements and where the body starts. */
export function parsePlyHeader(head: Buffer): { format: string; elements: PlyElement[]; body: number } {
  const text = head.toString("latin1");
  const m = /end_header[^\S\n]*\r?\n/.exec(text);
  if (!text.startsWith("ply") || !m) throw new Error("not a PLY file (no header)");
  const elements: PlyElement[] = [];
  let format = "";
  for (const raw of text.slice(0, m.index).split(/\r?\n/)) {
    const w = raw.trim().split(/\s+/);
    if (w[0] === "format") format = w[1] ?? "";
    else if (w[0] === "element") elements.push({ name: w[1] ?? "", count: Number(w[2]), props: [] });
    else if (w[0] === "property" && elements.length) {
      const list = w[1] === "list";
      elements[elements.length - 1]!.props.push({ name: (list ? w[4] : w[2]) ?? "", type: (list ? w[3] : w[1]) ?? "", list });
    }
  }
  return { format, elements, body: m.index + m[0].length };
}

async function readPly(src: ByteSource, budget: number): Promise<Splats> {
  const head = await src.read(0, Math.min(src.size, 1 << 20));
  const { format, elements, body } = parsePlyHeader(head);
  if (format !== "binary_little_endian" && format !== "binary_big_endian") throw new SplatUnsupported(`a ${format || "PLY"} splat file is not drawn (binary only)`);
  const le = format === "binary_little_endian";
  let offset = body;
  for (const el of elements) {
    if (el.props.some((p) => p.list || !PLY_TYPES[p.type])) {
      if (el.name === "vertex") throw new Error(`the PLY vertex has a property of an unknown type`);
      throw new SplatUnsupported("a splat PLY with list properties before its vertices is not drawn");
    }
    const size = el.props.reduce((n, p) => n + PLY_TYPES[p.type]!.size, 0);
    if (!Number.isSafeInteger(el.count) || el.count < 0) throw new Error("the PLY header has a bad element count");
    if (el.name !== "vertex") {
      offset += size * el.count;
      continue;
    }
    const at: Record<string, { o: number; get: (v: DataView, o: number, le: boolean) => number }> = {};
    let o = 0;
    for (const p of el.props) {
      at[p.name] = { o, get: PLY_TYPES[p.type]!.get };
      o += PLY_TYPES[p.type]!.size;
    }
    const field = (name: string) => at[name] ?? null;
    const x = field("x"), y = field("y"), z = field("z");
    if (!x || !y || !z) throw new Error("the PLY vertex has no position");
    const dc = [field("f_dc_0"), field("f_dc_1"), field("f_dc_2")];
    const rgb8 = [field("red"), field("green"), field("blue")];
    const op = field("opacity");
    const sc = [field("scale_0"), field("scale_1"), field("scale_2")];
    const ro = [field("rot_0"), field("rot_1"), field("rot_2"), field("rot_3")];
    const hasDc = dc.every(Boolean);
    const hasRgb = !hasDc && rgb8.every(Boolean);
    const hasScale = sc.every(Boolean);
    const hasRot = ro.every(Boolean);
    const sink = new Sink(el.count, budget);
    const g = (v: DataView, base: number, f: { o: number; get: (v: DataView, o: number, le: boolean) => number }) => f.get(v, base + f.o, le);
    await records(src, offset, size, el.count, sink, (v, b, j) => {
      let r = 0.8, gg = 0.8, bb = 0.8;
      if (hasDc) {
        r = 0.5 + SH_C0 * g(v, b, dc[0]!);
        gg = 0.5 + SH_C0 * g(v, b, dc[1]!);
        bb = 0.5 + SH_C0 * g(v, b, dc[2]!);
      } else if (hasRgb) {
        r = g(v, b, rgb8[0]!) / 255;
        gg = g(v, b, rgb8[1]!) / 255;
        bb = g(v, b, rgb8[2]!) / 255;
      }
      sink.set(
        j,
        g(v, b, x),
        g(v, b, y),
        g(v, b, z),
        hasScale ? Math.exp(g(v, b, sc[0]!)) : 0,
        hasScale ? Math.exp(g(v, b, sc[1]!)) : 0,
        hasScale ? Math.exp(g(v, b, sc[2]!)) : 0,
        hasRot ? g(v, b, ro[0]!) : 1,
        hasRot ? g(v, b, ro[1]!) : 0,
        hasRot ? g(v, b, ro[2]!) : 0,
        hasRot ? g(v, b, ro[3]!) : 0,
        r,
        gg,
        bb,
        op ? sigmoid(g(v, b, op)) : 1,
      );
    });
    return sink;
  }
  throw new Error("the PLY file has no vertex element");
}

// ---------------------------------------------------------------------------------------------------------------
// .splat (antimatter15): 32 bytes per splat — centre (3 × f32), scale (3 × f32, linear), RGBA (4 × u8), rotation
// (4 × u8, w x y z, (v − 128) / 128).

async function readDotSplat(src: ByteSource, budget: number): Promise<Splats> {
  if (src.size < 32) throw new Error("the .splat file is empty");
  const total = Math.floor(src.size / 32);
  const sink = new Sink(total, budget);
  await records(src, 0, 32, total, sink, (v, b, j) => {
    sink.set(
      j,
      v.getFloat32(b, true),
      v.getFloat32(b + 4, true),
      v.getFloat32(b + 8, true),
      v.getFloat32(b + 12, true),
      v.getFloat32(b + 16, true),
      v.getFloat32(b + 20, true),
      (v.getUint8(b + 28) - 128) / 128,
      (v.getUint8(b + 29) - 128) / 128,
      (v.getUint8(b + 30) - 128) / 128,
      (v.getUint8(b + 31) - 128) / 128,
      v.getUint8(b + 24) / 255,
      v.getUint8(b + 25) / 255,
      v.getUint8(b + 26) / 255,
      v.getUint8(b + 27) / 255,
    );
  });
  return sink;
}

// ---------------------------------------------------------------------------------------------------------------
// SPZ (Niantic). v2 / v3: gzip around a 16-byte header and columns (positions as 24-bit fixed point, alphas,
// colours, scales, rotations, SH). v4: a 32-byte header, a table of streams, each compressed with Zstandard.

const SPZ_MAGIC = 0x5053474e;
const SPZ_COLOR_SCALE = 0.15;
/** At most this many decompressed bytes of an SPZ are held (the columns a poster reads): about 40 M splats. */
const SPZ_MAX_BYTES = 1 << 30;
/**
 * The decompressed columns may be at most this many times the file's size. Real SPZ columns barely compress
 * (they are quantized already); a larger ratio is a decompression bomb (as zip.ts's MAX_RATIO).
 */
const SPZ_MAX_RATIO = 64;

/** Refuses a splat count whose columns (`bytesPerSplat` each) would be too large, before anything is decompressed. */
function spzBudget(n: number, bytesPerSplat: number, fileSize: number): void {
  if (!(n > 0)) throw new Error("the file holds no splats");
  const bytes = n * bytesPerSplat;
  if (n > MAX_SPLATS_IN_FILE || bytes > SPZ_MAX_BYTES) throw new Error(`the SPZ file holds ${n} splats, too many to draw`);
  if (bytes > Math.max(1 << 20, fileSize * SPZ_MAX_RATIO)) throw new Error("the SPZ header claims far more splats than the file can hold");
}

/** The first `length` decompressed bytes of a gzip stream from the source (less at its end). */
async function gunzipPrefix(src: ByteSource, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let pos = 0;
    const input = new Readable({
      read() {
        if (pos >= src.size) return void this.push(null);
        src.read(pos, 4 << 20).then(
          (b) => {
            pos += b.length;
            this.push(b.length ? b : null);
          },
          (e) => this.destroy(e as Error),
        );
      },
    });
    const gunzip = createGunzip();
    // Written in place, never more than `length` bytes held.
    const out = Buffer.allocUnsafe(length);
    let got = 0;
    let done = false;
    const finish = (e?: Error) => {
      if (done) return;
      done = true;
      input.destroy();
      gunzip.destroy();
      if (e) reject(e);
      else resolve(out.subarray(0, got));
    };
    gunzip.on("data", (d: Buffer) => {
      const take = Math.min(d.length, length - got);
      d.copy(out, got, 0, take);
      got += take;
      if (got >= length) finish();
    });
    gunzip.on("end", () => finish());
    gunzip.on("error", (e) => finish(got >= length ? undefined : new Error(`the SPZ data is not readable: ${e.message}`)));
    input.on("error", (e) => finish(e));
    input.pipe(gunzip);
  });
}

async function readSpz(src: ByteSource, budget: number): Promise<Splats> {
  const first = await src.read(0, 32);
  let header: Buffer;
  let body: (offset: number, length: number) => Buffer;
  let streams: Buffer[] | null = null;
  if (first[0] === 0x1f && first[1] === 0x8b) {
    header = await gunzipPrefix(src, 16);
    if (header.length < 16 || header.readUInt32LE(0) !== SPZ_MAGIC) throw new Error("not an SPZ file");
    const version = header.readUInt32LE(4);
    if (version < 2 || version > 3) throw new SplatUnsupported(`SPZ version ${version} is not drawn`);
    const n = header.readUInt32LE(8);
    spzBudget(n, 9 + 1 + 3 + 3 + (version === 2 ? 3 : 4), src.size);
    const need = 16 + n * (9 + 1 + 3 + 3 + (version === 2 ? 3 : 4));
    const data = await gunzipPrefix(src, need);
    if (data.length < need) throw new Error("the SPZ data is shorter than its header says");
    body = (offset, length) => data.subarray(16 + offset, 16 + offset + length);
  } else {
    header = first;
    if (header.length < 32 || header.readUInt32LE(0) !== SPZ_MAGIC) throw new Error("not an SPZ file");
    const version = header.readUInt32LE(4);
    if (version !== 4) throw new SplatUnsupported(`SPZ version ${version} is not drawn`);
    const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer, o?: object) => Buffer }).zstdDecompressSync;
    if (!zstd) throw new SplatUnsupported("SPZ version 4 needs a Node.js with Zstandard");
    const n = header.readUInt32LE(8);
    const shDegree = header.readUInt8(12);
    const numStreams = header.readUInt8(15);
    const toc = header.readUInt32LE(16);
    if (numStreams < 5 || numStreams > 6 || toc < 32) throw new Error("the SPZ stream table is broken");
    spzBudget(n, 9 + 1 + 3 + 3 + 4, src.size);
    const table = await exact(src, toc, numStreams * 16);
    const expected = [n * 9, n, n * 3, n * 3, n * 4];
    let at = toc + numStreams * 16;
    streams = [];
    for (let i = 0; i < 5; i++) {
      const packed = Number(table.readBigUInt64LE(i * 16));
      const size = Number(table.readBigUInt64LE(i * 16 + 8));
      if (size !== expected[i]) throw new Error("the SPZ stream table does not match its splat count");
      const raw = await exact(src, at, packed);
      const out = zstd(raw, { maxOutputLength: size });
      if (out.length !== size) throw new Error("an SPZ stream is shorter than its table says");
      streams.push(out);
      at += packed;
    }
    void shDegree;
    body = () => Buffer.alloc(0);
  }
  const version = header.readUInt32LE(4);
  const n = header.readUInt32LE(8);
  const frac = header.readUInt8(13);
  const sink = new Sink(n, budget);
  const rotBytes = version === 2 ? 3 : 4;
  const positions = streams ? streams[0]! : body(0, n * 9);
  const alphas = streams ? streams[1]! : body(n * 9, n);
  const colors = streams ? streams[2]! : body(n * 10, n * 3);
  const scales = streams ? streams[3]! : body(n * 13, n * 3);
  const rotations = streams ? streams[4]! : body(n * 16, n * rotBytes);
  const posScale = 1 / (1 << frac);
  const fixed = (o: number) => {
    let v = positions[o]! | (positions[o + 1]! << 8) | (positions[o + 2]! << 16);
    if (v & 0x800000) v |= ~0xffffff;
    return v * posScale;
  };
  const col = (b: number) => 0.5 + SH_C0 * ((b / 255 - 0.5) / SPZ_COLOR_SCALE);
  const q = [0, 0, 0, 0];
  for (let i = 0; i < n; i += sink.stride) {
    const j = i / sink.stride;
    if (rotBytes === 3) {
      const x = rotations[i * 3]! / 127.5 - 1;
      const y = rotations[i * 3 + 1]! / 127.5 - 1;
      const z = rotations[i * 3 + 2]! / 127.5 - 1;
      q[0] = x;
      q[1] = y;
      q[2] = z;
      q[3] = Math.sqrt(Math.max(0, 1 - (x * x + y * y + z * z)));
    } else {
      // Smallest three: the largest component's index in the top 2 bits, the others as 9-bit magnitude + sign.
      let packed = rotations.readUInt32LE(i * 4);
      const largest = packed >>> 30;
      let sum = 0;
      for (let k = 3; k >= 0; k--) {
        if (k === largest) continue;
        const mag = packed & 511;
        const neg = (packed >>> 9) & 1;
        packed >>>= 10;
        const v = (Math.SQRT1_2 * mag) / 511;
        q[k] = neg ? -v : v;
        sum += v * v;
      }
      q[largest] = Math.sqrt(Math.max(0, 1 - sum));
    }
    sink.set(
      j,
      fixed(i * 9),
      fixed(i * 9 + 3),
      fixed(i * 9 + 6),
      Math.exp(scales[i * 3]! / 16 - 10),
      Math.exp(scales[i * 3 + 1]! / 16 - 10),
      Math.exp(scales[i * 3 + 2]! / 16 - 10),
      q[3]!,
      q[0]!,
      q[1]!,
      q[2]!,
      col(colors[i * 3]!),
      col(colors[i * 3 + 1]!),
      col(colors[i * 3 + 2]!),
      alphas[i]! / 255,
    );
  }
  return sink;
}

// ---------------------------------------------------------------------------------------------------------------
// KSPLAT (GaussianSplats3D): a 4096-byte header, 1024-byte section headers, then per section the partial bucket
// sizes, the bucket centres and the splats. Compression 0: f32 everything; 1 and 2: u16 centres relative to their
// bucket, f16 scales and rotations (w x y z); colour RGBA u8 in all.

const KSPLAT_MODES = [
  { center: 12, scale: 12, rot: 16, sh: 4, range: 1 },
  { center: 6, scale: 6, rot: 8, sh: 2, range: 32767 },
  { center: 6, scale: 6, rot: 8, sh: 1, range: 32767 },
] as const;
const SH_COMPONENTS = [0, 9, 24, 45];

const HALF = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const e = (h >> 10) & 31;
    const m = h & 1023;
    const s = h & 32768 ? -1 : 1;
    t[h] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return t;
})();

async function readKsplat(src: ByteSource, budget: number): Promise<Splats> {
  const head = await exact(src, 0, 4096);
  const major = head.readUInt8(0);
  const minor = head.readUInt8(1);
  if (major !== 0 || minor < 1) throw new SplatUnsupported(`KSPLAT version ${major}.${minor} is not drawn`);
  const maxSections = head.readUInt32LE(4);
  const total = head.readUInt32LE(16);
  const mode = head.readUInt16LE(20);
  if (mode > 2) throw new Error(`the KSPLAT compression level ${mode} is unknown`);
  if (maxSections > 1 << 20 || 4096 + maxSections * 1024 > src.size) throw new Error("the KSPLAT header is broken");
  const M = KSPLAT_MODES[mode]!;
  const sink = new Sink(total, budget);
  const sections = await exact(src, 4096, maxSections * 1024);
  let dataAt = 4096 + maxSections * 1024;
  let index = 0;
  for (let s = 0; s < maxSections; s++) {
    const h = sections.subarray(s * 1024, s * 1024 + 1024);
    const count = h.readUInt32LE(0);
    const maxCount = h.readUInt32LE(4);
    const bucketSize = h.readUInt32LE(8);
    const bucketCount = h.readUInt32LE(12);
    const blockSize = h.readFloatLE(16);
    const bucketStorage = h.readUInt16LE(20);
    const range = h.readUInt32LE(24) || M.range;
    const fullBuckets = h.readUInt32LE(32);
    const partialBuckets = h.readUInt32LE(36);
    const shDegree = h.readUInt16LE(40);
    if (shDegree > 3 || count > maxCount) throw new Error("a KSPLAT section header is broken");
    const perSplat = M.center + M.scale + M.rot + 4 + SH_COMPONENTS[shDegree]! * M.sh;
    const bucketBytes = bucketStorage * bucketCount + partialBuckets * 4;
    const meta = await exact(src, dataAt, bucketBytes);
    const stride = bucketStorage;
    const partial = (k: number) => meta.readUInt32LE(k * 4);
    const centre = (b: number, k: number) => meta.readFloatLE(partialBuckets * 4 + b * stride + k * 4);
    const posScale = blockSize / 2 / range;
    const splatsAt = dataAt + bucketBytes;
    if (count > 0 && mode > 0 && (bucketStorage < 12 || !(bucketSize > 0) || fullBuckets + partialBuckets > bucketCount)) throw new Error("a KSPLAT section header is broken");
    // Bucket of each splat: full buckets of `bucketSize`, then partially filled ones with their own sizes.
    let partialIndex = 0;
    let partialEnd = fullBuckets * bucketSize;
    const bucketOf = (i: number): number => {
      if (i < fullBuckets * bucketSize) return Math.floor(i / bucketSize);
      while (i >= partialEnd && partialIndex < partialBuckets) {
        partialEnd += partial(partialIndex);
        partialIndex++;
      }
      return fullBuckets + partialIndex - 1;
    };
    if (index + count > total) throw new Error("the KSPLAT sections hold more splats than its header says");
    const chunk = Math.max(1, Math.floor((8 << 20) / perSplat));
    for (let first = 0; first < count; first += chunk) {
      const n = Math.min(chunk, count - first);
      const firstKept = Math.ceil((index + first) / sink.stride) * sink.stride - index;
      if (firstKept >= first + n) continue;
      const b = await exact(src, splatsAt + first * perSplat, n * perSplat);
      for (let i = firstKept; i < first + n; i += sink.stride) {
        const o = (i - first) * perSplat;
        let x: number, y: number, z: number, sx: number, sy: number, sz: number, qw: number, qx: number, qy: number, qz: number;
        if (mode === 0) {
          x = b.readFloatLE(o);
          y = b.readFloatLE(o + 4);
          z = b.readFloatLE(o + 8);
          sx = b.readFloatLE(o + 12);
          sy = b.readFloatLE(o + 16);
          sz = b.readFloatLE(o + 20);
          qw = b.readFloatLE(o + 24);
          qx = b.readFloatLE(o + 28);
          qy = b.readFloatLE(o + 32);
          qz = b.readFloatLE(o + 36);
        } else {
          const k = bucketOf(i);
          if (k >= bucketCount) throw new Error("a KSPLAT splat is outside its buckets");
          x = (b.readUInt16LE(o) - range) * posScale + centre(k, 0);
          y = (b.readUInt16LE(o + 2) - range) * posScale + centre(k, 1);
          z = (b.readUInt16LE(o + 4) - range) * posScale + centre(k, 2);
          sx = HALF[b.readUInt16LE(o + 6)]!;
          sy = HALF[b.readUInt16LE(o + 8)]!;
          sz = HALF[b.readUInt16LE(o + 10)]!;
          qw = HALF[b.readUInt16LE(o + 12)]!;
          qx = HALF[b.readUInt16LE(o + 14)]!;
          qy = HALF[b.readUInt16LE(o + 16)]!;
          qz = HALF[b.readUInt16LE(o + 18)]!;
        }
        const c = o + M.center + M.scale + M.rot;
        sink.set((index + i) / sink.stride, x, y, z, sx, sy, sz, qw, qx, qy, qz, b[c]! / 255, b[c + 1]! / 255, b[c + 2]! / 255, b[c + 3]! / 255);
      }
    }
    index += count;
    dataAt += bucketBytes + perSplat * maxCount;
  }
  if (index !== total) throw new Error("the KSPLAT sections hold fewer splats than its header says");
  return sink;
}

// ---------------------------------------------------------------------------------------------------------------
// SOG (PlayCanvas): a zip of meta.json and lossless WebP pictures, one pixel per splat. v2: 16-bit log-encoded
// centres in two pictures, scales and colours through 256-entry codebooks, rotations as smallest-three with the
// largest component's index in alpha. v1: the same pictures with per-channel min / max instead of codebooks. v3: as
// v2, with rotations as an exponential map in RGB and opacity as (byte / 204)².

/** A WebP picture's size from its header (VP8L, VP8X or VP8). */
export function webpSize(b: Buffer): { width: number; height: number } {
  if (b.length < 30 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP") throw new Error("not a WebP picture");
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8L") {
    if (b[20] !== 0x2f) throw new Error("a broken WebP picture");
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8X") return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  throw new Error("a WebP picture of an unknown kind");
}

/** Decodes a WebP picture to RGBA bytes with ffmpeg (exact for lossless pictures, as SOG writes them). */
export async function decodeWebp(b: Buffer): Promise<{ width: number; height: number; rgba: Buffer }> {
  const { width, height } = webpSize(b);
  if (width * height > 64 << 20) throw new Error("a SOG picture is too large");
  const rgba = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("ffmpeg", ["-v", "error", "-f", "webp_pipe", "-i", "pipe:0", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    child.on("error", (e) => reject(new Error(`ffmpeg could not start: ${e.message}`)));
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`a SOG picture could not be decoded: ${err.trim().split("\n").pop() ?? code}`))));
    child.stdin.on("error", () => {});
    child.stdin.end(b);
  });
  if (rgba.length !== width * height * 4) throw new Error("a SOG picture decoded to an unexpected size");
  return { width, height, rgba };
}

const nums = (v: unknown, n: number): number[] => {
  if (!Array.isArray(v) || v.length < n || v.slice(0, n).some((x) => typeof x !== "number" || !Number.isFinite(x))) throw new Error("the SOG meta.json is broken");
  return v as number[];
};
const files = (v: unknown): string[] => {
  const f = (v as { files?: unknown })?.files;
  if (!Array.isArray(f) || !f.length || f.some((x) => typeof x !== "string")) throw new Error("the SOG meta.json is broken");
  return f as string[];
};
const unlog = (v: number) => (v < 0 ? -(Math.exp(-v) - 1) : Math.exp(v) - 1);

async function readSog(src: ByteSource, budget: number): Promise<Splats> {
  const readRange = (start: number, end: number) => src.read(start, end - start + 1);
  const members = await readZipIndex(readRange, src.size).catch((e: Error) => {
    throw new Error(`the SOG archive cannot be read: ${e.message}`);
  });
  // The shallowest meta.json, outside macOS resource folders and hidden folders (as pickMainModel skips them).
  const metaMember =
    members
      .filter((m) => m.path.split("/").pop() === "meta.json" && !/(^|\/)(__MACOSX|\.)/.test(m.path))
      .sort((a, b) => a.path.split("/").length - b.path.split("/").length || (a.path < b.path ? -1 : 1))[0] ?? null;
  if (!metaMember) throw new Error("the SOG archive has no meta.json");
  const dir = metaMember.path.slice(0, metaMember.path.length - "meta.json".length);
  const readMember = async (m: ZipMember) => {
    const stream = await openMember(readRange, async (start, end) => Readable.from([await src.read(start, end - start + 1)]), m, src.size);
    const parts: Buffer[] = [];
    for await (const c of stream) parts.push(c as Buffer);
    return Buffer.concat(parts);
  };
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse((await readMember(metaMember)).toString("utf8"));
  } catch {
    throw new Error("the SOG meta.json is not JSON");
  }
  const version = meta.version;
  if (version !== undefined && version !== 2 && version !== 3) throw new SplatUnsupported(`SOG version ${String(version)} is not drawn`);
  const v3 = version === 3;
  const picture = async (name: string) => {
    const m = findMember(members, dir + name);
    if (!m) throw new Error(`the SOG archive has no ${name}`);
    return decodeWebp(await readMember(m));
  };
  const means = meta.means as Record<string, unknown>;
  const scalesMeta = meta.scales as Record<string, unknown>;
  const sh0Meta = meta.sh0 as Record<string, unknown>;
  const quatsMeta = meta.quats as Record<string, unknown>;
  if (!means || !scalesMeta || !sh0Meta || !quatsMeta) throw new Error("the SOG meta.json is broken");
  const total = version !== undefined ? Number(meta.count) : Number((means.shape as number[] | undefined)?.[0]);
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error("the SOG meta.json has no splat count");
  const [loName, hiName] = files(means);
  if (!hiName) throw new Error("the SOG meta.json is broken");
  const mins = nums(means.mins, 3);
  const maxs = nums(means.maxs, 3);
  const lo = await picture(loName!);
  const hi = await picture(hiName);
  const quats = await picture(files(quatsMeta)[0]!);
  const scales = await picture(files(scalesMeta)[0]!);
  const sh0 = await picture(files(sh0Meta)[0]!);
  for (const p of [lo, hi, quats, scales, sh0]) if (p.width * p.height < total) throw new Error("a SOG picture is smaller than its splat count");
  let scaleOf: (c: number, v: number) => number;
  let colorOf: (c: number, v: number) => number;
  let alphaOf: (v: number) => number;
  if (version !== undefined) {
    const sCode = nums(scalesMeta.codebook, 256);
    const cCode = nums(sh0Meta.codebook, 256);
    scaleOf = (_c, v) => Math.exp(sCode[v]!);
    colorOf = (_c, v) => 0.5 + SH_C0 * cCode[v]!;
    alphaOf = v3 ? (v) => (v / 204) ** 2 : (v) => v / 255;
  } else {
    const sMin = nums(scalesMeta.mins, 3);
    const sMax = nums(scalesMeta.maxs, 3);
    const cMin = nums(sh0Meta.mins, 4);
    const cMax = nums(sh0Meta.maxs, 4);
    scaleOf = (c, v) => Math.exp(sMin[c]! + (sMax[c]! - sMin[c]!) * (v / 255));
    colorOf = (c, v) => 0.5 + SH_C0 * (cMin[c]! + (cMax[c]! - cMin[c]!) * (v / 255));
    alphaOf = (v) => sigmoid(cMin[3]! + (cMax[3]! - cMin[3]!) * (v / 255));
  }
  const sink = new Sink(total, budget);
  const q = [0, 0, 0, 0];
  const others = [
    [1, 2, 3],
    [0, 2, 3],
    [0, 1, 3],
    [0, 1, 2],
  ];
  for (let i = 0; i < total; i += sink.stride) {
    const o = i * 4;
    const coord = (k: number) => unlog(mins[k]! + (maxs[k]! - mins[k]!) * ((lo.rgba[o + k]! | (hi.rgba[o + k]! << 8)) / 65535));
    // Rotation (w x y z): the largest component's index is alpha − 252; the other three are stored.
    const tag = quats.rgba[o + 3]!;
    if (v3) {
      // Exponential map: the axis times the half angle, scaled to [-1, 1] per byte.
      const px = (quats.rgba[o]! - 128) / 127, py = (quats.rgba[o + 1]! - 128) / 127, pz = (quats.rgba[o + 2]! - 128) / 127;
      const r = Math.hypot(px, py, pz);
      const t = (Math.PI / 2) * r;
      const k = r > 1e-12 ? Math.sin(t) / r : Math.PI / 2;
      q[0] = Math.cos(t);
      q[1] = px * k;
      q[2] = py * k;
      q[3] = pz * k;
    } else if (tag < 252) {
      q[0] = 1;
      q[1] = q[2] = q[3] = 0;
    } else {
      const largest = tag - 252;
      let sum = 0;
      for (let k = 0; k < 3; k++) {
        const v = ((quats.rgba[o + k]! / 255) * 2 - 1) / Math.SQRT2;
        q[others[largest]![k]!] = v;
        sum += v * v;
      }
      q[largest] = Math.sqrt(Math.max(0, 1 - sum));
    }
    sink.set(
      i / sink.stride,
      coord(0),
      coord(1),
      coord(2),
      scaleOf(0, scales.rgba[o]!),
      scaleOf(1, scales.rgba[o + 1]!),
      scaleOf(2, scales.rgba[o + 2]!),
      q[0]!,
      q[1]!,
      q[2]!,
      q[3]!,
      colorOf(0, sh0.rgba[o]!),
      colorOf(1, sh0.rgba[o + 1]!),
      colorOf(2, sh0.rgba[o + 2]!),
      alphaOf(sh0.rgba[o + 3]!),
    );
  }
  return sink;
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * Which splat format a file is, from its extension and (for a .ply) its header; null when it is not a splat.
 * `head`: the file's first bytes (64 KB is plenty).
 */
export function splatFormatOf(ext: string, head: Buffer, plyIsSplat: (text: string) => boolean): SplatFormat | null {
  switch (ext) {
    case ".splat":
      return "splat";
    case ".spz":
      return "spz";
    case ".ksplat":
      return "ksplat";
    case ".sog":
      return "sog";
    case ".ply":
      return plyIsSplat(head.toString("latin1")) ? "ply" : null;
    default:
      return null;
  }
}

/** Reads a splat file, at most about `budget` splats of it (a stride over a larger file). */
export function readSplats(src: ByteSource, format: SplatFormat, budget: number): Promise<Splats> {
  switch (format) {
    case "ply":
      return readPly(src, budget);
    case "splat":
      return readDotSplat(src, budget);
    case "spz":
      return readSpz(src, budget);
    case "ksplat":
      return readKsplat(src, budget);
    case "sog":
      return readSog(src, budget);
  }
}
