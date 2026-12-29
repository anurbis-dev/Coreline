// Draws Gaussian splats on the CPU for posters (ADR-0118): each splat is projected to a 2D Gaussian (EWA splatting,
// as 3DGS and Spark do: the 3D covariance through the perspective Jacobian, plus a 0.3 px² low-pass), the splats are
// sorted by depth and blended front to back with their opacity until a pixel is opaque. Colour is the splat's base
// colour (SH degree 0), blended in display space as 3DGS trains it. No GPU, no browser, no dependency.

import type { Splats } from "./splat.ts";
import type { Canvas } from "./raster.ts";

/** The camera, as the 3D renderer's `frame` gives it: position, basis (right, up, forward), tan of half the vertical FOV. */
export interface SplatCamera {
  pos: readonly number[];
  r: readonly number[];
  u: readonly number[];
  f: readonly number[];
  tan: number;
  aspect: number;
  near: number;
}

/**
 * Sight places a splat with a half turn about X (`SPLAT_QUATERNION`): 3DGS exports are Y down, Z forward. A point
 * (x, y, z) of the file is (x, −y, −z) in the scene.
 */
export const FLIP = [1, -1, -1] as const;

/** Splats fainter than this do not count towards the framing bounds (haze, floaters). */
const FRAME_MIN_ALPHA = 0.1;
/** The framing bounds are these percentiles of the centres per axis: a few far splats do not shrink the subject. */
export const FRAME_PERCENTILE = 0.005;
/** At most this many centres are looked at for the framing bounds. */
const FRAME_SAMPLE = 200_000;

/**
 * The centres to frame (x, y, z triples, in the scene's frame): the opaque splats' centres inside the per-axis
 * percentile box, from a sample. Falls back to all centres when too few are opaque.
 */
export function framePoints(s: Splats): Float64Array {
  const step = Math.max(1, Math.floor(s.count / FRAME_SAMPLE));
  const pick = (minAlpha: number) => {
    const idx: number[] = [];
    for (let i = 0; i < s.count; i += step) {
      if (!(s.alpha[i]! >= minAlpha)) continue;
      const x = s.pos[i * 3]!, y = s.pos[i * 3 + 1]!, z = s.pos[i * 3 + 2]!;
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) idx.push(i);
    }
    return idx;
  };
  let idx = pick(FRAME_MIN_ALPHA);
  if (idx.length < 8) idx = pick(-Infinity);
  const lo = [0, 0, 0];
  const hi = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const v = Float64Array.from(idx, (i) => s.pos[i * 3 + k]! * FLIP[k]!).sort();
    const at = (p: number) => v[Math.min(v.length - 1, Math.max(0, Math.round(p * (v.length - 1))))]!;
    lo[k] = idx.length >= 50 ? at(FRAME_PERCENTILE) : at(0);
    hi[k] = idx.length >= 50 ? at(1 - FRAME_PERCENTILE) : at(1);
  }
  const out = new Float64Array(idx.length * 3);
  let o = 0;
  for (const i of idx) {
    const x = s.pos[i * 3]! * FLIP[0], y = s.pos[i * 3 + 1]! * FLIP[1], z = s.pos[i * 3 + 2]! * FLIP[2];
    if (x < lo[0]! || x > hi[0]! || y < lo[1]! || y > hi[1]! || z < lo[2]! || z > hi[2]!) continue;
    out[o++] = x;
    out[o++] = y;
    out[o++] = z;
  }
  return out.subarray(0, o);
}

/** The low-pass added to every projected Gaussian, in px² (3DGS's 0.3): a splat is never thinner than a pixel. */
const LOW_PASS = 0.3;
/** A pixel is done once less than this much light passes (front-to-back blending). */
const OPAQUE = 1 / 255;
/** A splat larger than this share of the frame's longer side (its 3-sigma radius) is skipped: a floater at the lens. */
const MAX_RADIUS_SHARE = 0.5;
const DEPTH_BUCKETS = 65536;

/**
 * Draws the splats onto the canvas, over its background. `grow` scales every splat (a strided read draws fewer,
 * larger splats so the surface stays closed). Returns how many splats were drawn and how many pixels are mostly
 * covered.
 */
export function drawSplats(s: Splats, cam: SplatCamera, c: Canvas, grow = 1): { drawn: number; covered: number } {
  const W = c.width;
  const H = c.height;
  const fx = W / (2 * cam.tan * cam.aspect);
  const fy = H / (2 * cam.tan);
  const maxRadius = Math.max(W, H) * MAX_RADIUS_SHARE;
  // The camera in the file's frame (the flip folded in), so no splat needs turning.
  const P = [cam.pos[0]! * FLIP[0], cam.pos[1]! * FLIP[1], cam.pos[2]! * FLIP[2]];
  const R = [cam.r[0]! * FLIP[0], cam.r[1]! * FLIP[1], cam.r[2]! * FLIP[2]];
  const U = [cam.u[0]! * FLIP[0], cam.u[1]! * FLIP[1], cam.u[2]! * FLIP[2]];
  const F = [cam.f[0]! * FLIP[0], cam.f[1]! * FLIP[1], cam.f[2]! * FLIP[2]];

  // Project every splat: screen centre, conic (inverse 2D covariance), bounding radius, depth.
  const n = s.count;
  const sx = new Float32Array(n);
  const sy = new Float32Array(n);
  const ca = new Float32Array(n);
  const cb = new Float32Array(n);
  const cc = new Float32Array(n);
  /** Per splat: the quadratic form's limit, 2 ln(alpha / OPAQUE). */
  const rad = new Float32Array(n);
  const depth = new Float32Array(n);
  const keep = new Uint32Array(n);
  let kept = 0;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const alpha = s.alpha[i]!;
    if (!(alpha >= OPAQUE)) continue;
    const px = s.pos[i * 3]! - P[0]!, py = s.pos[i * 3 + 1]! - P[1]!, pz = s.pos[i * 3 + 2]! - P[2]!;
    const tz = px * F[0]! + py * F[1]! + pz * F[2]!;
    if (!(tz > cam.near)) continue;
    const tx = px * R[0]! + py * R[1]! + pz * R[2]!;
    const ty = px * U[0]! + py * U[1]! + pz * U[2]!;
    const x = W / 2 + (fx * tx) / tz;
    const y = H / 2 - (fy * ty) / tz;
    // Rotation (normalized) times scale: M = R(q) · diag(s); the 3D covariance is M Mᵀ.
    let qw = s.rot[i * 4]!, qx = s.rot[i * 4 + 1]!, qy = s.rot[i * 4 + 2]!, qz = s.rot[i * 4 + 3]!;
    const ql = Math.hypot(qw, qx, qy, qz);
    if (ql > 0 && Number.isFinite(ql)) {
      qw /= ql;
      qx /= ql;
      qy /= ql;
      qz /= ql;
    } else {
      qw = 1;
      qx = qy = qz = 0;
    }
    const s0 = s.scale[i * 3]! * grow, s1 = s.scale[i * 3 + 1]! * grow, s2 = s.scale[i * 3 + 2]! * grow;
    if (!Number.isFinite(s0 + s1 + s2)) continue;
    const m00 = (1 - 2 * (qy * qy + qz * qz)) * s0, m01 = 2 * (qx * qy - qw * qz) * s1, m02 = 2 * (qx * qz + qw * qy) * s2;
    const m10 = 2 * (qx * qy + qw * qz) * s0, m11 = (1 - 2 * (qx * qx + qz * qz)) * s1, m12 = 2 * (qy * qz - qw * qx) * s2;
    const m20 = 2 * (qx * qz - qw * qy) * s0, m21 = 2 * (qy * qz + qw * qx) * s1, m22 = (1 - 2 * (qx * qx + qy * qy)) * s2;
    // T = J · V · M, where V turns into camera space (rows R, U, F) and J is the projection's Jacobian at the
    // centre (pixels; screen y grows down). The 2D covariance is T Tᵀ.
    const vm = (row: readonly number[], k: 0 | 1 | 2) =>
      k === 0 ? row[0]! * m00 + row[1]! * m10 + row[2]! * m20 : k === 1 ? row[0]! * m01 + row[1]! * m11 + row[2]! * m21 : row[0]! * m02 + row[1]! * m12 + row[2]! * m22;
    const iz = 1 / tz;
    const j00 = fx * iz, j02 = -fx * tx * iz * iz;
    const j11 = -fy * iz, j12 = fy * ty * iz * iz;
    let a = 0, b = 0, d = 0;
    for (let k = 0 as 0 | 1 | 2; k < 3; k = (k + 1) as 0 | 1 | 2) {
      const r = vm(R, k), u = vm(U, k), f = vm(F, k);
      const t0 = j00 * r + j02 * f;
      const t1 = j11 * u + j12 * f;
      a += t0 * t0;
      b += t0 * t1;
      d += t1 * t1;
    }
    a += LOW_PASS;
    d += LOW_PASS;
    const det = a * d - b * b;
    if (!(det > 0)) continue;
    const mid = (a + d) / 2;
    const lambda = mid + Math.sqrt(Math.max(0.1, mid * mid - det));
    // Out to where the splat's alpha falls under OPAQUE: the quadratic form reaches 2 ln(alpha / OPAQUE).
    const reach = 2 * Math.log(Math.min(0.99, alpha) / OPAQUE);
    if (!(reach > 0)) continue;
    const radius = Math.sqrt(reach * lambda);
    if (!(radius <= maxRadius)) continue;
    if (x + radius < 0 || x - radius > W || y + radius < 0 || y - radius > H) continue;
    sx[i] = x;
    sy[i] = y;
    ca[i] = d / det;
    cb[i] = -b / det;
    cc[i] = a / det;
    rad[i] = reach;
    depth[i] = tz;
    keep[kept++] = i;
    if (tz < zMin) zMin = tz;
    if (tz > zMax) zMax = tz;
  }

  // Front to back: a counting sort on the depth (log-spaced, so near detail keeps its order in deep scenes).
  const order = new Uint32Array(kept);
  if (kept) {
    const l0 = Math.log(zMin);
    const span = Math.log(zMax) - l0 || 1;
    const key = new Uint16Array(kept);
    const counts = new Uint32Array(DEPTH_BUCKETS + 1);
    for (let k = 0; k < kept; k++) {
      const v = Math.min(DEPTH_BUCKETS - 1, Math.floor(((Math.log(depth[keep[k]!]!) - l0) / span) * DEPTH_BUCKETS));
      key[k] = v;
      counts[v + 1]!++;
    }
    for (let v = 0; v < DEPTH_BUCKETS; v++) counts[v + 1]! += counts[v]!;
    for (let k = 0; k < kept; k++) order[counts[key[k]!]!++] = keep[k]!;
  }

  // Blend: colour accumulates with the light that still passes (T), until the pixel is opaque.
  const acc = new Float32Array(W * H * 3);
  const T = new Float32Array(W * H).fill(1);
  for (let k = 0; k < kept; k++) {
    const i = order[k]!;
    const x = sx[i]!, y = sy[i]!, reach = rad[i]!;
    const A = ca[i]!, B = cb[i]!, C = cc[i]!;
    const alpha = Math.min(0.99, s.alpha[i]!);
    const r = s.rgb[i * 3]!, g = s.rgb[i * 3 + 1]!, bl = s.rgb[i * 3 + 2]!;
    // The ellipse A dx² + 2B dx dy + C dy² ≤ reach: its rows span dy² ≤ reach · A / det(conic).
    const conicDet = A * C - B * B;
    if (!(conicDet > 0)) continue;
    const halfH = Math.sqrt((reach * A) / conicDet);
    const y0 = Math.max(0, Math.ceil(y - halfH - 0.5)), y1 = Math.min(H - 1, Math.floor(y + halfH - 0.5));
    for (let py = y0; py <= y1; py++) {
      const dy = py + 0.5 - y;
      // This row's span: A dx² + 2B dy dx + (C dy² − reach) ≤ 0.
      const disc = B * B * dy * dy - A * (C * dy * dy - reach);
      if (disc < 0) continue;
      const root = Math.sqrt(disc);
      const x0 = Math.max(0, Math.ceil(x + (-B * dy - root) / A - 0.5));
      const x1 = Math.min(W - 1, Math.floor(x + (-B * dy + root) / A - 0.5));
      const row = py * W;
      for (let px = x0; px <= x1; px++) {
        const p = row + px;
        const t = T[p]!;
        if (t < OPAQUE) continue;
        const dx = px + 0.5 - x;
        const a = alpha * Math.exp(-0.5 * (A * dx * dx + C * dy * dy) - B * dx * dy);
        if (a < OPAQUE) continue;
        const w = a * t;
        acc[p * 3]! += w * r;
        acc[p * 3 + 1]! += w * g;
        acc[p * 3 + 2]! += w * bl;
        T[p] = t * (1 - a);
      }
    }
  }

  // Over the background already on the canvas.
  let covered = 0;
  for (let p = 0; p < W * H; p++) {
    const t = T[p]!;
    if (t < 0.5) {
      covered++;
      c.depth[p] = 1;
    }
    for (let k = 0; k < 3; k++) {
      const v = acc[p * 3 + k]! + t * (c.rgb[p * 3 + k]! / 255);
      c.rgb[p * 3 + k] = Math.round(Math.min(1, Math.max(0, v)) * 255);
    }
  }
  return { drawn: kept, covered };
}
