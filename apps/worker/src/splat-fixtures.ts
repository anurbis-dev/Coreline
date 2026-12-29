// Tiny Gaussian splat files for tests (ADR-0118), written by small encoders of each format from one scene: a square
// of splats in the file's z = 0 plane. In the file's frame (Y down, as 3DGS exports), the half with y < 0 (the top
// once Sight turns it upright) is green; below it, x < 0 is red and x ≥ 0 is blue.

import { gzipSync } from "node:zlib";
import * as zlib from "node:zlib";
import { spawn } from "node:child_process";
import { makeZip } from "../../server/src/files/zip-testing.ts";
import { SH_C0 } from "./splat.ts";

export interface FixtureSplat {
  x: number;
  y: number;
  z: number;
  /** Linear scales (one sigma). */
  s: [number, number, number];
  /** Rotation (w, x, y, z). */
  q: [number, number, number, number];
  /** Display colour 0–1. */
  c: [number, number, number];
  a: number;
}

const GREEN: [number, number, number] = [0.15, 0.8, 0.2];
const RED: [number, number, number] = [0.85, 0.15, 0.1];
const BLUE: [number, number, number] = [0.1, 0.25, 0.9];

/** The scene: `side` × `side` splats over [−1, 1]², coloured by region, slightly flattened and turned. */
export function scene(side = 40): FixtureSplat[] {
  const out: FixtureSplat[] = [];
  const step = 2 / (side - 1);
  const h = Math.SQRT1_2;
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const x = -1 + i * step;
      const y = -1 + j * step;
      // Flat in z, turned 90° about z: (x, y) scales swap, which the decoders must keep straight.
      out.push({ x, y, z: 0, s: [step * 0.9, step * 0.6, step * 0.1], q: [h, 0, 0, h], c: y < 0 ? GREEN : x < 0 ? RED : BLUE, a: 0.95 });
    }
  }
  return out;
}

const logit = (a: number) => Math.log(a / (1 - a));
const dc = (c: number) => (c - 0.5) / SH_C0;

/** A 3DGS PLY (binary little-endian, SH degree 1 so higher bands must be skipped). */
export function splatPlyFile(splats: FixtureSplat[], opts: { bigEndian?: boolean; count?: number } = {}): Buffer {
  const props = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2", ...Array.from({ length: 9 }, (_, i) => `f_rest_${i}`), "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
  const header = [
    "ply",
    `format ${opts.bigEndian ? "binary_big_endian" : "binary_little_endian"} 1.0`,
    "comment written by the Coreline tests",
    `element vertex ${opts.count ?? splats.length}`,
    ...props.map((p) => `property float ${p}`),
    "end_header",
    "",
  ].join("\n");
  const body = Buffer.alloc(splats.length * props.length * 4);
  let o = 0;
  const put = (v: number) => {
    if (opts.bigEndian) body.writeFloatBE(v, o);
    else body.writeFloatLE(v, o);
    o += 4;
  };
  for (const s of splats) {
    for (const v of [s.x, s.y, s.z, 0, 0, 0, dc(s.c[0]), dc(s.c[1]), dc(s.c[2]), 0.3, -0.3, 0.2, 0, 0, 0, 0.1, 0.1, 0.1, logit(s.a), Math.log(s.s[0]), Math.log(s.s[1]), Math.log(s.s[2]), ...s.q]) put(v);
  }
  return Buffer.concat([Buffer.from(header, "latin1"), body]);
}

/** An antimatter15 .splat: 32 bytes per splat. */
export function dotSplatFile(splats: FixtureSplat[]): Buffer {
  const b = Buffer.alloc(splats.length * 32);
  splats.forEach((s, i) => {
    const o = i * 32;
    b.writeFloatLE(s.x, o);
    b.writeFloatLE(s.y, o + 4);
    b.writeFloatLE(s.z, o + 8);
    b.writeFloatLE(s.s[0], o + 12);
    b.writeFloatLE(s.s[1], o + 16);
    b.writeFloatLE(s.s[2], o + 20);
    s.c.forEach((c, k) => (b[o + 24 + k] = Math.round(c * 255)));
    b[o + 27] = Math.round(s.a * 255);
    s.q.forEach((v, k) => (b[o + 28 + k] = Math.max(0, Math.min(255, Math.round(v * 128 + 128)))));
  });
  return b;
}

/** The columns of an SPZ (positions, alphas, colours, scales, rotations), in version 2 or 3 rotation encoding. */
function spzColumns(splats: FixtureSplat[], version: number, frac: number): Buffer[] {
  const n = splats.length;
  const pos = Buffer.alloc(n * 9);
  const alpha = Buffer.alloc(n);
  const color = Buffer.alloc(n * 3);
  const scale = Buffer.alloc(n * 3);
  const rot = Buffer.alloc(n * (version === 2 ? 3 : 4));
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  splats.forEach((s, i) => {
    [s.x, s.y, s.z].forEach((v, k) => {
      const f = Math.round(v * (1 << frac)) & 0xffffff;
      pos[i * 9 + k * 3] = f & 255;
      pos[i * 9 + k * 3 + 1] = (f >> 8) & 255;
      pos[i * 9 + k * 3 + 2] = (f >> 16) & 255;
    });
    alpha[i] = clamp(s.a * 255);
    s.c.forEach((c, k) => (color[i * 3 + k] = clamp((dc(c) * 0.15 + 0.5) * 255)));
    s.s.forEach((v, k) => (scale[i * 3 + k] = clamp((Math.log(v) + 10) * 16)));
    // (x, y, z, w), w ≥ 0.
    let [w, x, y, z] = s.q;
    if (w < 0) [w, x, y, z] = [-w, -x, -y, -z];
    if (version === 2) {
      [x, y, z].forEach((v, k) => (rot[i * 3 + k] = clamp((v + 1) * 127.5)));
    } else {
      const comps = [x, y, z, w];
      let largest = 0;
      for (let k = 1; k < 4; k++) if (Math.abs(comps[k]!) > Math.abs(comps[largest]!)) largest = k;
      const sign = comps[largest]! < 0 ? -1 : 1;
      let packed = largest;
      for (let k = 0; k < 4; k++) {
        if (k === largest) continue;
        const v = comps[k]! * sign;
        const mag = Math.min(511, Math.round((Math.abs(v) / Math.SQRT1_2) * 511));
        packed = (packed << 10) | ((v < 0 ? 1 : 0) << 9) | mag;
      }
      rot.writeUInt32LE(packed >>> 0, i * 4);
    }
  });
  return [pos, alpha, color, scale, rot];
}

/** An SPZ file: versions 2 and 3 are gzip around header and columns; version 4 has a stream table with Zstandard. */
export function spzFile(splats: FixtureSplat[], version: 2 | 3 | 4 = 3): Buffer {
  const frac = 12;
  const cols = spzColumns(splats, version === 2 ? 2 : 3, frac);
  if (version !== 4) {
    const header = Buffer.alloc(16);
    header.writeUInt32LE(0x5053474e, 0);
    header.writeUInt32LE(version, 4);
    header.writeUInt32LE(splats.length, 8);
    header[12] = 0; // SH degree
    header[13] = frac;
    return gzipSync(Buffer.concat([header, ...cols]));
  }
  const zstd = (zlib as unknown as { zstdCompressSync: (b: Buffer) => Buffer }).zstdCompressSync;
  const packed = cols.map((c) => zstd(c));
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0x5053474e, 0);
  header.writeUInt32LE(4, 4);
  header.writeUInt32LE(splats.length, 8);
  header[13] = frac;
  header[15] = packed.length;
  header.writeUInt32LE(32, 16);
  const toc = Buffer.alloc(packed.length * 16);
  packed.forEach((p, i) => {
    toc.writeBigUInt64LE(BigInt(p.length), i * 16);
    toc.writeBigUInt64LE(BigInt(cols[i]!.length), i * 16 + 8);
  });
  return Buffer.concat([header, toc, ...packed]);
}

/** Whether this Node.js has Zstandard (SPZ version 4). */
export const hasZstd = typeof (zlib as unknown as { zstdCompressSync?: unknown }).zstdCompressSync === "function";

const toHalf = (v: number): number => {
  const f = new Float32Array([v]);
  const x = new Uint32Array(f.buffer)[0]!;
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = x & 0x7fffff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | Math.round(mant / 8192);
};

/** A KSPLAT (version 0.1) with one section, at compression level 0 (floats) or 1 (bucketed u16 centres, f16). */
export function ksplatFile(splats: FixtureSplat[], mode: 0 | 1 = 1, bucketStorage = 12): Buffer {
  const n = splats.length;
  const head = Buffer.alloc(4096);
  head[0] = 0;
  head[1] = 1;
  head.writeUInt32LE(1, 4); // max sections
  head.writeUInt32LE(1, 8);
  head.writeUInt32LE(n, 12);
  head.writeUInt32LE(n, 16);
  head.writeUInt16LE(mode, 20);
  const section = Buffer.alloc(1024);
  const bucketSize = 256;
  const range = 32767;
  const fullBuckets = mode ? Math.floor(n / bucketSize) : 0;
  const partial = mode && n % bucketSize ? [n % bucketSize] : [];
  const bucketCount = mode ? fullBuckets + partial.length : 0;
  const centres: number[] = [];
  let reach = 0;
  for (let b = 0; b < bucketCount; b++) {
    const members = splats.slice(b * bucketSize, Math.min(n, (b + 1) * bucketSize));
    const c = [0, 1, 2].map((k) => members.reduce((t, s) => t + [s.x, s.y, s.z][k]!, 0) / members.length);
    for (const s of members) reach = Math.max(reach, ...[s.x, s.y, s.z].map((v, k) => Math.abs(v - c[k]!)));
    centres.push(...c);
  }
  const blockSize = 2 * (reach || 1) * 1.01;
  const perSplat = mode ? 24 : 44;
  section.writeUInt32LE(n, 0);
  section.writeUInt32LE(n, 4);
  section.writeUInt32LE(bucketSize, 8);
  section.writeUInt32LE(bucketCount, 12);
  section.writeFloatLE(blockSize, 16);
  section.writeUInt16LE(bucketStorage, 20);
  section.writeUInt32LE(range, 24);
  section.writeUInt32LE(fullBuckets, 32);
  section.writeUInt32LE(partial.length, 36);
  section.writeUInt16LE(0, 40);
  const meta = Buffer.alloc(partial.length * 4 + bucketCount * bucketStorage);
  partial.forEach((p, i) => meta.writeUInt32LE(p, i * 4));
  centres.forEach((v, i) => meta.writeFloatLE(v, partial.length * 4 + Math.floor(i / 3) * bucketStorage + (i % 3) * 4));
  const data = Buffer.alloc(n * perSplat);
  const posScale = blockSize / 2 / range;
  splats.forEach((s, i) => {
    const o = i * perSplat;
    if (mode === 0) {
      [s.x, s.y, s.z, ...s.s, ...s.q].forEach((v, k) => data.writeFloatLE(v, o + k * 4));
    } else {
      const b = Math.floor(i / bucketSize);
      [s.x, s.y, s.z].forEach((v, k) => data.writeUInt16LE(Math.round((v - centres[b * 3 + k]!) / posScale) + range, o + k * 2));
      [...s.s, ...s.q].forEach((v, k) => data.writeUInt16LE(toHalf(v), o + 6 + k * 2));
    }
    const c = o + (mode ? 20 : 40);
    s.c.forEach((v, k) => (data[c + k] = Math.round(v * 255)));
    data[c + 3] = Math.round(s.a * 255);
  });
  return Buffer.concat([head, section, meta, data]);
}

/** Encodes RGBA bytes as a lossless WebP with ffmpeg (libwebp). */
export async function encodeWebp(rgba: Buffer, width: number, height: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${width}x${height}`, "-i", "pipe:0", "-frames:v", "1", "-c:v", "libwebp", "-lossless", "1", "-f", "webp", "pipe:1"]);
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err))));
    child.stdin.end(rgba);
  });
}

const unlogInverse = (v: number) => Math.sign(v) * Math.log(Math.abs(v) + 1);

/**
 * A SOG archive (PlayCanvas): meta.json and WebP pictures. Version 2; 1 with min / max instead of codebooks; 3 with
 * exponential-map rotations and (byte / 204)² opacity.
 */
export async function sogFile(splats: FixtureSplat[], version: 1 | 2 | 3 = 2, opts: { decoy?: boolean } = {}): Promise<Buffer> {
  const n = splats.length;
  const width = Math.ceil(Math.sqrt(n));
  const height = Math.ceil(n / width);
  const pic = () => Buffer.alloc(width * height * 4);
  const lo = pic(), hi = pic(), quats = pic(), scales = pic(), sh0 = pic();
  const logs = splats.map((s) => [s.x, s.y, s.z].map(unlogInverse));
  const mins = [0, 1, 2].map((k) => Math.min(...logs.map((l) => l[k]!)));
  const maxs = [0, 1, 2].map((k) => Math.max(...logs.map((l) => l[k]!)));
  // Codebooks (v2): evenly spaced; v1: per-channel min / max.
  const sCode = Array.from({ length: 256 }, (_, i) => -8 + (i / 255) * 8);
  const cCode = Array.from({ length: 256 }, (_, i) => -2.5 + (i / 255) * 5);
  const nearest = (code: number[], v: number) => code.reduce((best, c, i) => (Math.abs(c - v) < Math.abs(code[best]! - v) ? i : best), 0);
  const sMin = [-8, -8, -8], sMax = [0, 0, 0];
  const cMin = [-2.5, -2.5, -2.5, -6], cMax = [2.5, 2.5, 2.5, 6];
  const q8 = (v: number, a: number, b: number) => Math.max(0, Math.min(255, Math.round(((v - a) / (b - a)) * 255)));
  splats.forEach((s, i) => {
    const o = i * 4;
    for (let k = 0; k < 3; k++) {
      const q = Math.round(((logs[i]![k]! - mins[k]!) / (maxs[k]! - mins[k]! || 1)) * 65535);
      lo[o + k] = q & 255;
      hi[o + k] = q >> 8;
    }
    lo[o + 3] = hi[o + 3] = 255;
    if (version === 3) {
      // Exponential map of the w ≥ 0 rotation: axis · angle / (π / 2), each to a byte.
      let [w, x, y, z] = s.q;
      if (w < 0) [w, x, y, z] = [-w, -x, -y, -z];
      const sv = Math.hypot(x, y, z);
      const k = sv > 1e-12 ? Math.atan2(sv, w) / sv / (Math.PI / 2) : 0;
      [x, y, z].forEach((v, c) => (quats[o + c] = Math.max(0, Math.min(255, Math.round(v * k * 127 + 128)))));
      quats[o + 3] = 255;
    }
    const comps = [...s.q];
    let largest = 0;
    for (let k = 1; k < 4; k++) if (Math.abs(comps[k]!) > Math.abs(comps[largest]!)) largest = k;
    const sign = comps[largest]! < 0 ? -1 : 1;
    let at = 0;
    for (let k = 0; k < 4 && version !== 3; k++) {
      if (k === largest) continue;
      quats[o + at++] = Math.max(0, Math.min(255, Math.round(((comps[k]! * sign * Math.SQRT2 + 1) / 2) * 255)));
    }
    if (version !== 3) quats[o + 3] = 252 + largest;
    for (let k = 0; k < 3; k++) {
      scales[o + k] = version !== 1 ? nearest(sCode, Math.log(s.s[k]!)) : q8(Math.log(s.s[k]!), sMin[k]!, sMax[k]!);
      sh0[o + k] = version !== 1 ? nearest(cCode, dc(s.c[k]!)) : q8(dc(s.c[k]!), cMin[k]!, cMax[k]!);
    }
    scales[o + 3] = 255;
    sh0[o + 3] = version === 3 ? Math.min(255, Math.round(Math.sqrt(s.a) * 204)) : version === 2 ? Math.round(s.a * 255) : q8(logit(s.a), cMin[3]!, cMax[3]!);
  });
  const meta =
    version !== 1
      ? {
          version,
          count: n,
          means: { mins, maxs, files: ["means_l.webp", "means_u.webp"] },
          scales: { codebook: sCode, files: ["scales.webp"] },
          quats: { files: ["quats.webp"] },
          sh0: { codebook: cCode, files: ["sh0.webp"] },
        }
      : {
          means: { shape: [n, 3], dtype: "float32", mins, maxs, files: ["means_l.webp", "means_u.webp"] },
          scales: { shape: [n, 3], dtype: "float32", mins: sMin, maxs: sMax, files: ["scales.webp"] },
          quats: { shape: [n, 4], dtype: "uint8", encoding: "quaternion_packed", files: ["quats.webp"] },
          sh0: { shape: [n, 1, 4], dtype: "float32", mins: cMin, maxs: cMax, files: ["sh0.webp"] },
        };
  return makeZip([
    // A stale copy in a subfolder, stored first: the reader must take the root meta.json.
    ...(opts.decoy ? [{ name: "backup/meta.json", data: JSON.stringify({ ...meta, count: 1 }) }, { name: "__MACOSX/meta.json", data: "x" }] : []),
    { name: "meta.json", data: JSON.stringify(meta) },
    { name: "means_l.webp", data: await encodeWebp(lo, width, height) },
    { name: "means_u.webp", data: await encodeWebp(hi, width, height) },
    { name: "quats.webp", data: await encodeWebp(quats, width, height) },
    { name: "scales.webp", data: await encodeWebp(scales, width, height) },
    { name: "sh0.webp", data: await encodeWebp(sh0, width, height) },
  ]);
}
