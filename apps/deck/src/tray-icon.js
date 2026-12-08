// Tray icons drawn in code, one per status: the Coreline mark (a "C" on a rounded square, resources/source.svg) in
// the status color. No image files to ship or keep in step, and the same pixels on every OS.

/** @typedef {import("./launcher.js").Status} Status */

/** Background color per status, as [r, g, b]. */
export const STATUS_COLORS = /** @type {Record<Status, [number, number, number]>} */ ({
  online: [0x2f, 0x6f, 0xde],
  // Online's blue, lighter: on the way to online, not a problem yet.
  connecting: [0x7f, 0xa3, 0xe0],
  offline: [0xc2, 0x7c, 0x0e],
  signedOut: [0x6b, 0x72, 0x80],
});

const SAMPLES = 4;

/**
 * Whether a point of the 32-unit design grid is on the mark's square (rounded by 7 units).
 * @param {number} x
 * @param {number} y
 */
function inSquare(x, y) {
  const r = 7;
  const cx = Math.min(Math.max(x, r), 32 - r);
  const cy = Math.min(Math.max(y, r), 32 - r);
  return x >= 0 && y >= 0 && x <= 32 && y <= 32 && (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

// The "C": a ring around the center with an opening to the right, round ends.
const RING = { cx: 16, cy: 16, r: 7.3, half: 1.6, open: 0.72 };
/** @type {Array<[number, number]>} */
const ENDS = [
  [RING.cx + RING.r * Math.cos(RING.open), RING.cy - RING.r * Math.sin(RING.open)],
  [RING.cx + RING.r * Math.cos(RING.open), RING.cy + RING.r * Math.sin(RING.open)],
];

/**
 * @param {number} x
 * @param {number} y
 */
function inC(x, y) {
  const dx = x - RING.cx;
  const dy = y - RING.cy;
  const d = Math.hypot(dx, dy);
  if (Math.abs(d - RING.r) <= RING.half && Math.abs(Math.atan2(dy, dx)) >= RING.open) return true;
  return ENDS.some(([ex, ey]) => (x - ex) ** 2 + (y - ey) ** 2 <= RING.half ** 2);
}

/**
 * The icon as raw premultiplied BGRA pixels (what Electron's nativeImage.createFromBitmap takes), anti-aliased by
 * supersampling.
 * @param {number} size in pixels
 * @param {Status} status
 * @returns {Buffer}
 */
export function trayBitmap(size, status) {
  const [r, g, b] = STATUS_COLORS[status];
  const out = Buffer.alloc(size * size * 4);
  const scale = 32 / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let square = 0;
      let mark = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = (px + (sx + 0.5) / SAMPLES) * scale;
          const y = (py + (sy + 0.5) / SAMPLES) * scale;
          if (!inSquare(x, y)) continue;
          square++;
          if (inC(x, y)) mark++;
        }
      }
      const n = SAMPLES * SAMPLES;
      const alpha = square / n;
      // Within the square: white where the C is, the status color elsewhere.
      const white = square ? mark / square : 0;
      const i = (py * size + px) * 4;
      // Premultiplied by alpha, as Skia's N32 bitmaps behind nativeImage are.
      out[i] = Math.round((b + (255 - b) * white) * alpha);
      out[i + 1] = Math.round((g + (255 - g) * white) * alpha);
      out[i + 2] = Math.round((r + (255 - r) * white) * alpha);
      out[i + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}
