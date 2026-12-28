// A small software rasteriser for 3D posters (ADR-0112): triangles with a depth buffer, light interpolated per
// vertex, an optional base-colour texture sampled per pixel (perspective-correct), and round points for point
// clouds, on a vertical gradient. No GPU, no browser, no dependency: the media worker draws a model's still with it
// after the vendored three.js loaders have read the file.

/** An RGB picture being drawn: sRGB bytes and the camera distance per pixel (smaller is nearer). */
export interface Canvas {
  width: number;
  height: number;
  rgb: Uint8ClampedArray;
  depth: Float32Array;
}

/** A colour as sRGB components in 0–255. */
export type Rgb = readonly [number, number, number];

/** A decoded texture: `width` × `height` RGBA bytes (sRGB colour, linear alpha). */
export interface Texture {
  width: number;
  height: number;
  data: Uint8Array;
}

/** A vertex on screen: pixel position (x right, y down) and its camera distance (> 0). */
export interface ScreenVertex {
  x: number;
  y: number;
  z: number;
}

/** How a triangle is coloured: a linear colour per vertex, times a texture looked up by each vertex's UV. */
export interface Paint {
  /** Linear-light colours (0–1, may exceed 1) per vertex: the material colour times the light. */
  colors: readonly [readonly number[], readonly number[], readonly number[]];
  /** Added after the texture (emission), linear. */
  add?: readonly number[];
  texture?: Texture | null;
  /** UVs per vertex, already through the texture's transform; v = 0 is the texture's first row. */
  uvs?: readonly [readonly number[], readonly number[], readonly number[]];
  /** Pixels whose texture alpha is below this are not drawn (cut-out leaves, hair cards). 0 draws all. */
  alphaCut?: number;
}

const SRGB_TO_LINEAR = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
});
const LINEAR_STEPS = 4096;
const LINEAR_TO_SRGB = Uint8Array.from({ length: LINEAR_STEPS + 1 }, (_, i) => {
  const x = i / LINEAR_STEPS;
  return Math.round((x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055) * 255);
});

/** A linear-light component (0–1, clamped) as an sRGB byte. */
export function linearToSrgb8(v: number): number {
  return LINEAR_TO_SRGB[v <= 0 ? 0 : v >= 1 ? LINEAR_STEPS : Math.round(v * LINEAR_STEPS)]!;
}

/** An sRGB byte as linear light. */
export function srgb8ToLinear(v: number): number {
  return SRGB_TO_LINEAR[v & 255]!;
}

/** A canvas filled with a vertical gradient from `top` to `bottom`, nothing drawn yet. */
export function createCanvas(width: number, height: number, top: Rgb, bottom: Rgb): Canvas {
  const rgb = new Uint8ClampedArray(width * height * 3);
  for (let y = 0; y < height; y++) {
    const t = height > 1 ? y / (height - 1) : 0;
    const r = top[0] + (bottom[0] - top[0]) * t;
    const g = top[1] + (bottom[1] - top[1]) * t;
    const b = top[2] + (bottom[2] - top[2]) * t;
    for (let x = 0, i = y * width * 3; x < width; x++, i += 3) {
      rgb[i] = r;
      rgb[i + 1] = g;
      rgb[i + 2] = b;
    }
  }
  return { width, height, rgb, depth: new Float32Array(width * height).fill(Number.POSITIVE_INFINITY) };
}

const wrap = (t: number) => t - Math.floor(t);

/**
 * Draws one triangle. Pixels whose centre is inside it and nearer than what is there are written; both windings are
 * drawn. Depth and UVs are interpolated perspective-correct (through 1 / z); the light colours across the screen.
 * Returns the number of pixels written.
 */
export function drawTriangle(c: Canvas, a: ScreenVertex, b: ScreenVertex, d: ScreenVertex, paint: Paint): number {
  const area = (b.x - a.x) * (d.y - a.y) - (d.x - a.x) * (b.y - a.y);
  if (!(Math.abs(area) > 1e-12) || !(a.z > 0 && b.z > 0 && d.z > 0)) return 0;
  const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, d.x)));
  const maxX = Math.min(c.width - 1, Math.ceil(Math.max(a.x, b.x, d.x)));
  const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, d.y)));
  const maxY = Math.min(c.height - 1, Math.ceil(Math.max(a.y, b.y, d.y)));
  if (minX > maxX || minY > maxY) return 0;
  const inv = 1 / area;
  const [ca, cb, cd] = paint.colors;
  const add = paint.add ?? [0, 0, 0];
  const tex = paint.texture && paint.uvs ? paint.texture : null;
  const uvs = paint.uvs;
  const cut = paint.alphaCut ?? 0;
  const iza = 1 / a.z;
  const izb = 1 / b.z;
  const izd = 1 / d.z;
  let written = 0;
  for (let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5;
      // Barycentric weights from the edge functions; the sign of the area makes both windings positive inside.
      const w0 = ((b.x - px) * (d.y - py) - (d.x - px) * (b.y - py)) * inv;
      const w1 = ((d.x - px) * (a.y - py) - (a.x - px) * (d.y - py)) * inv;
      const w2 = 1 - w0 - w1;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const iz = w0 * iza + w1 * izb + w2 * izd;
      const z = 1 / iz;
      const p = y * c.width + x;
      if (!(z < c.depth[p]!)) continue;
      let r = w0 * ca[0]! + w1 * cb[0]! + w2 * cd[0]!;
      let g = w0 * ca[1]! + w1 * cb[1]! + w2 * cd[1]!;
      let bl = w0 * ca[2]! + w1 * cb[2]! + w2 * cd[2]!;
      if (tex && uvs) {
        const u = (w0 * iza * uvs[0][0]! + w1 * izb * uvs[1][0]! + w2 * izd * uvs[2][0]!) * z;
        const v = (w0 * iza * uvs[0][1]! + w1 * izb * uvs[1][1]! + w2 * izd * uvs[2][1]!) * z;
        const tx = Math.min(tex.width - 1, Math.floor(wrap(u) * tex.width));
        const ty = Math.min(tex.height - 1, Math.floor(wrap(v) * tex.height));
        const t = (ty * tex.width + tx) * 4;
        if (cut > 0 && tex.data[t + 3]! < cut * 255) continue;
        r *= SRGB_TO_LINEAR[tex.data[t]!]!;
        g *= SRGB_TO_LINEAR[tex.data[t + 1]!]!;
        bl *= SRGB_TO_LINEAR[tex.data[t + 2]!]!;
      }
      c.depth[p] = z;
      const i = p * 3;
      c.rgb[i] = linearToSrgb8(r + add[0]!);
      c.rgb[i + 1] = linearToSrgb8(g + add[1]!);
      c.rgb[i + 2] = linearToSrgb8(bl + add[2]!);
      written++;
    }
  }
  return written;
}

/** Draws a round point (a disc of `radius` pixels) at one depth. Returns the number of pixels written. */
export function drawPoint(c: Canvas, x: number, y: number, z: number, radius: number, color: Rgb): number {
  const r = Math.max(0.5, radius);
  const minX = Math.max(0, Math.floor(x - r));
  const maxX = Math.min(c.width - 1, Math.ceil(x + r));
  const minY = Math.max(0, Math.floor(y - r));
  const maxY = Math.min(c.height - 1, Math.ceil(y + r));
  let written = 0;
  for (let py = minY; py <= maxY; py++) {
    for (let px = minX; px <= maxX; px++) {
      const dx = px + 0.5 - x;
      const dy = py + 0.5 - y;
      if (dx * dx + dy * dy > r * r) continue;
      const p = py * c.width + px;
      if (!(z < c.depth[p]!)) continue;
      c.depth[p] = z;
      c.rgb[p * 3] = color[0];
      c.rgb[p * 3 + 1] = color[1];
      c.rgb[p * 3 + 2] = color[2];
      written++;
    }
  }
  return written;
}

/** How many pixels hold something drawn (a finite depth). */
export function coverage(c: Canvas): number {
  let n = 0;
  for (let i = 0; i < c.depth.length; i++) if (c.depth[i] !== Number.POSITIVE_INFINITY) n++;
  return n;
}
