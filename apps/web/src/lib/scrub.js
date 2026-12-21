// Hover scrubbing on video thumbnails (ADR-0013): which frame of the worker's scrub sprite a pointer position shows,
// and where that tile is drawn over the poster. Pure functions; the DOM side is ui/scrub.js.

/**
 * A video's scrub sprite as the thumbnail column returns it: `frames` tiles of `tileWidth` x `tileHeight`, `columns`
 * per row, evenly spread over the clip.
 * @typedef {{ url: string, frames: number, columns: number, rows: number, tileWidth: number, tileHeight: number }} ScrubSprite
 */

/**
 * The sprite of a thumbnail column value, when it is usable.
 * @param {unknown} pic
 * @returns {ScrubSprite | null}
 */
export function scrubOf(pic) {
  const s = /** @type {{ scrub?: Record<string, unknown> } | null | undefined} */ (pic)?.scrub;
  if (!s || typeof s.url !== "string" || !s.url) return null;
  const n = (/** @type {string} */ k) => (Number.isInteger(s[k]) && /** @type {number} */ (s[k]) > 0 ? /** @type {number} */ (s[k]) : 0);
  const sprite = { url: s.url, frames: n("frames"), columns: n("columns"), rows: n("rows"), tileWidth: n("tileWidth"), tileHeight: n("tileHeight") };
  if (!sprite.frames || !sprite.columns || !sprite.rows || !sprite.tileWidth || !sprite.tileHeight) return null;
  return sprite.columns * sprite.rows >= sprite.frames ? sprite : null;
}

/**
 * The frame shown for a pointer at `x` across a box `width` wide: floor(x / width * frames), kept inside the clip.
 * @param {number} x pointer offset from the box's left edge, in px
 * @param {number} width
 * @param {number} frames
 */
export function scrubFrame(x, width, frames) {
  if (!(width > 0) || !(frames > 0) || !Number.isFinite(x)) return 0;
  return Math.min(frames - 1, Math.max(0, Math.floor((x / width) * frames)));
}

/**
 * Where the scrub position sits along the box, 0 to 1: the middle of the frame shown, so the mark lines up with it.
 * @param {number} frame
 * @param {number} frames
 */
export function scrubFraction(frame, frames) {
  return frames > 0 ? (Math.min(frames - 1, Math.max(0, frame)) + 0.5) / frames : 0;
}

/**
 * How one sprite tile is drawn over a picture box, matching the poster's `object-fit` (contain or cover): the drawn
 * area (left, top, width, height, relative to the box and clipped to it) and the sprite's background size and position
 * inside that area. Neighbouring tiles never show: the area never extends past the tile.
 * @param {{ boxWidth: number, boxHeight: number, sprite: ScrubSprite, frame: number, fit?: string }} o
 * @returns {{ left: number, top: number, width: number, height: number, backgroundWidth: number, backgroundHeight: number, backgroundX: number, backgroundY: number }}
 */
export function scrubTile({ boxWidth, boxHeight, sprite, frame, fit = "contain" }) {
  const { tileWidth: tw, tileHeight: th, columns } = sprite;
  const scale = fit === "cover" ? Math.max(boxWidth / tw, boxHeight / th) : fit === "fill" ? NaN : Math.min(boxWidth / tw, boxHeight / th);
  const sx = Number.isNaN(scale) ? boxWidth / tw : scale;
  const sy = Number.isNaN(scale) ? boxHeight / th : scale;
  // The tile as drawn, centred in the box (object-position: center), then clipped to the box.
  const drawnW = tw * sx;
  const drawnH = th * sy;
  const drawnLeft = (boxWidth - drawnW) / 2;
  const drawnTop = (boxHeight - drawnH) / 2;
  const left = Math.max(0, drawnLeft);
  const top = Math.max(0, drawnTop);
  const width = Math.min(boxWidth, drawnLeft + drawnW) - left;
  const height = Math.min(boxHeight, drawnTop + drawnH) - top;
  const f = Math.min(sprite.frames - 1, Math.max(0, Math.floor(frame)));
  const col = f % columns;
  const row = Math.floor(f / columns);
  return {
    left,
    top,
    width,
    height,
    backgroundWidth: sprite.columns * tw * sx,
    backgroundHeight: sprite.rows * th * sy,
    backgroundX: drawnLeft - left - col * tw * sx,
    backgroundY: drawnTop - top - row * th * sy,
  };
}

/** How far a touch moves sideways before it scrubs, in px. */
export const SCRUB_SLOP = 8;

/**
 * What a touch drag on a thumbnail is so far: undecided, a scrub (mostly sideways), or a scroll (mostly up or down,
 * left to the browser).
 * @param {number} dx
 * @param {number} dy
 * @returns {"pending" | "scrub" | "scroll"}
 */
export function touchIntent(dx, dy) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < SCRUB_SLOP && ay < SCRUB_SLOP) return "pending";
  return ax > ay ? "scrub" : "scroll";
}
