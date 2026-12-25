// The dashboard grid (ADR-0074), the pure part: 12 columns, integer places { x, y, w, h }. Widgets without a place
// are put in the first free spot; a moved or resized widget pushes the ones it covers down, and everything packs
// upwards, so the grid never has overlaps or holes above a widget. On a phone the widgets stack in reading order.

/** @typedef {{ x: number, y: number, w: number, h: number }} Place */

export const COLUMNS = 12;
/** As the server allows: 20 widgets of the greatest height fit far below it. */
export const MAX_Y = 999;
export const MAX_H = 12;

/**
 * The size a widget of a display gets when it has no place yet: wide displays take two thirds of the width.
 * @param {string} display
 * @returns {{ w: number, h: number }}
 */
export function defaultSize(display) {
  switch (display) {
    case "progress":
    case "strip":
      return { w: 8, h: 3 };
    case "web":
      return { w: 6, h: 5 };
    case "list":
    case "activity":
      return { w: 4, h: 4 };
    case "breakdown":
    case "kpi":
    case "note":
      return { w: 4, h: 2 };
    default:
      return { w: 4, h: 3 };
  }
}

/**
 * Whether a place is inside the grid.
 * @param {unknown} g
 * @returns {g is Place}
 */
export function isPlace(g) {
  if (!g || typeof g !== "object") return false;
  const p = /** @type {Record<string, unknown>} */ (g);
  const int = (/** @type {unknown} */ v, /** @type {number} */ min, /** @type {number} */ max) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
  return int(p.x, 0, COLUMNS - 1) && int(p.w, 1, COLUMNS) && /** @type {number} */ (p.x) + /** @type {number} */ (p.w) <= COLUMNS && int(p.y, 0, MAX_Y) && int(p.h, 1, MAX_H);
}

/**
 * @param {Place} a
 * @param {Place} b
 */
export function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * A place made to fit the grid: sizes and positions clamped, never empty.
 * @param {Place} p
 * @returns {Place}
 */
export function clampPlace(p) {
  const w = Math.min(COLUMNS, Math.max(1, Math.round(p.w)));
  const h = Math.min(MAX_H, Math.max(1, Math.round(p.h)));
  const x = Math.min(COLUMNS - w, Math.max(0, Math.round(p.x)));
  const y = Math.min(MAX_Y, Math.max(0, Math.round(p.y)));
  return { x, y, w, h };
}

/**
 * Packs places upwards in reading order: each moves up as far as it can without covering one already packed. A key in
 * `pinned` stays where it is (the widget being dragged), and the others pack around it.
 * @param {Map<string, Place>} places
 * @param {string | null} [pinned]
 * @returns {Map<string, Place>}
 */
export function compact(places, pinned = null) {
  /** @type {Map<string, Place>} */
  const out = new Map();
  const fixed = pinned && places.get(pinned);
  if (pinned && fixed) out.set(pinned, fixed);
  const order = [...places.entries()].filter(([k]) => k !== pinned).sort(([, a], [, b]) => a.y - b.y || a.x - b.x);
  for (const [key, p] of order) {
    let y = p.y;
    // Down past anything it covers, then up while the space above is free.
    while ([...out.values()].some((o) => overlaps(o, { ...p, y }))) y++;
    while (y > 0 && ![...out.values()].some((o) => overlaps(o, { ...p, y: y - 1 }))) y--;
    out.set(key, { ...p, y });
  }
  // Keep the caller's order of keys.
  return new Map([...places.keys()].map((k) => [k, /** @type {Place} */ (out.get(k))]));
}

/**
 * The first free spot for a widget of a size, scanning rows from the top, left to right.
 * @param {Iterable<Place>} taken
 * @param {{ w: number, h: number }} size
 * @returns {Place}
 */
export function freeSpot(taken, size) {
  const list = [...taken];
  const w = Math.min(COLUMNS, size.w);
  for (let y = 0; y <= MAX_Y; y++)
    for (let x = 0; x + w <= COLUMNS; x++) {
      const p = { x, y, w, h: size.h };
      if (!list.some((o) => overlaps(o, p))) return p;
    }
  return { x: 0, y: MAX_Y, w, h: size.h };
}

/**
 * Every widget's place: its own when it has a valid one (overlaps resolved by packing), else the first free spot.
 * @param {{ key: string, display: string, grid?: unknown }[]} widgets
 * @returns {Map<string, Place>}
 */
export function layoutOf(widgets) {
  /** @type {Map<string, Place>} */
  const placed = new Map();
  for (const w of widgets) if (isPlace(w.grid)) placed.set(w.key, { ...w.grid });
  const packed = compact(placed);
  for (const w of widgets) if (!packed.has(w.key)) packed.set(w.key, freeSpot(packed.values(), defaultSize(w.display)));
  return new Map(widgets.map((w) => [w.key, /** @type {Place} */ (packed.get(w.key))]));
}

/**
 * Puts one widget at a new place (moved or resized): the widgets it covers are pushed down, then everything packs
 * upwards around it.
 * @param {Map<string, Place>} places
 * @param {string} key
 * @param {Place} place
 * @returns {Map<string, Place>}
 */
export function moveTo(places, key, place) {
  const next = new Map(places);
  next.set(key, clampPlace(place));
  return compact(next, key);
}

/**
 * The move a key press makes in edit mode: arrows move a widget by a column or a row, with Shift they resize it.
 * @param {Place} p
 * @param {string} key
 * @param {boolean} shift
 * @returns {Place | null} null for a key that does nothing
 */
export function keyMove(p, key, shift) {
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
  if (!d) return null;
  const [dx, dy] = /** @type {[number, number]} */ (d);
  return clampPlace(shift ? { ...p, w: p.w + dx, h: p.h + dy } : { ...p, x: p.x + dx, y: p.y + dy });
}

/**
 * The grid cell a pointer offset lands on, from the grid's measured column and row size (gap included).
 * @param {{ x: number, y: number }} start the widget's place when the drag began
 * @param {{ dx: number, dy: number }} delta the pointer's move in pixels
 * @param {{ col: number, row: number }} cell a column's and a row's size in pixels, each with one gap
 */
export function dragCells(start, delta, cell) {
  return { x: start.x + Math.round(delta.dx / cell.col), y: start.y + Math.round(delta.dy / cell.row) };
}

/**
 * Widgets in reading order (by row, then column): the order of the one column on a phone, and of the keyboard.
 * @template {{ key: string }} W
 * @param {W[]} widgets
 * @param {Map<string, Place>} places
 * @returns {W[]}
 */
export function readingOrder(widgets, places) {
  return [...widgets].sort((a, b) => {
    const p = places.get(a.key);
    const q = places.get(b.key);
    return (p?.y ?? 0) - (q?.y ?? 0) || (p?.x ?? 0) - (q?.x ?? 0);
  });
}

/**
 * The widgets with their places written in, as they are saved.
 * @template {{ key: string }} W
 * @param {W[]} widgets
 * @param {Map<string, Place>} places
 * @returns {(W & { grid: Place })[]}
 */
export function withPlaces(widgets, places) {
  return readingOrder(widgets, places).map((w) => ({ ...w, grid: /** @type {Place} */ (places.get(w.key)) }));
}
