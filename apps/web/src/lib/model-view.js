// 3D views on client notes (ADR-0102): Sight's 3D view context (FORMAT.md 3D ctx: the camera, hidden meshes, explode
// and pose) as a client note carries it, the address parameter the studio's review screen opens it from, and the size a
// device will try to open. The server checks a view again (clients/feedback.ts modelView); these rules match it.

/** The most hidden meshes a view may list (the server's MAX_VIEW_HIDDEN). */
export const MAX_VIEW_HIDDEN = 5000;

/** The largest model a phone opens: a parsed model takes several times its file in memory, and iOS kills a tab past ~1 GB. */
export const PHONE_MODEL_LIMIT = 100 * 1024 * 1024;
/** The largest model any other device opens (an archive member may unpack to at most 512 MiB on the server). */
export const DESKTOP_MODEL_LIMIT = 500 * 1024 * 1024;

const round6 = (/** @type {number} */ n) => Math.round(n * 1e6) / 1e6;
/** @param {unknown} x @returns {[number, number, number] | null} */
const vec3 = (x) =>
  Array.isArray(x) && x.length === 3 && x.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e9)
    ? [round6(x[0]), round6(x[1]), round6(x[2])]
    : null;

/**
 * @typedef {{ cam: { p: [number, number, number], t: [number, number, number], fov: number, turns: number }, hidden?: number[], explode?: number, anim?: { clip: number, t: number } }} ModelView
 */

/**
 * A view in the form the server stores, or null when it is not one (the server's rules: three finite coordinates, a field
 * of view of 1–179°, 0–3 quarter turns, at most MAX_VIEW_HIDDEN hidden mesh indices, explode 0–1, a pose with a clip
 * index and a time). A hidden list that is too long is dropped rather than refusing the whole view.
 * @param {any} value
 * @returns {ModelView | null}
 */
export function cleanView(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cam = value.cam;
  if (!cam || typeof cam !== "object") return null;
  const p = vec3(cam.p);
  const t = vec3(cam.t);
  const fov = cam.fov ?? 50;
  const turns = cam.turns ?? 0;
  if (!p || !t || typeof fov !== "number" || !(fov >= 1 && fov <= 179) || !Number.isInteger(turns) || turns < 0 || turns > 3) return null;
  /** @type {ModelView} */
  const out = { cam: { p, t, fov: round6(fov), turns } };
  const hidden = value.hidden;
  if (Array.isArray(hidden) && hidden.length <= MAX_VIEW_HIDDEN && hidden.every((i) => Number.isInteger(i) && i >= 0 && i < 1e7)) {
    out.hidden = [...new Set(/** @type {number[]} */ (hidden))].sort((a, b) => a - b);
  }
  if (typeof value.explode === "number" && value.explode >= 0 && value.explode <= 1) out.explode = round6(value.explode);
  const a = value.anim;
  if (a && typeof a === "object" && Number.isInteger(a.clip) && a.clip >= 0 && a.clip <= 10000 && typeof a.t === "number" && a.t >= 0 && a.t <= 1e7) {
    out.anim = { clip: a.clip, t: round6(a.t) };
  }
  return out;
}

/** @param {string} text */
function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** @param {string} text */
function fromBase64Url(text) {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/**
 * The review screen's `view` parameter for a view: the view's JSON, base64url (no characters an address must escape).
 * @param {ModelView} view
 */
export function viewToParam(view) {
  return toBase64Url(JSON.stringify(view));
}

/**
 * The view a review address asks for (`?view=`), checked as the server checks one; null when there is none or it is not
 * a view.
 * @param {string} search
 * @returns {ModelView | null}
 */
export function viewParam(search) {
  const raw = new URLSearchParams(search).get("view");
  if (!raw || raw.length > 200000 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    return cleanView(JSON.parse(fromBase64Url(raw)));
  } catch {
    return null;
  }
}

/**
 * Whether this device is a phone or a tablet for the model size limit: its main pointer is a finger (no mouse or pen
 * that hovers). Width alone would call a narrow desktop window a phone.
 * @param {{ matchMedia?: (q: string) => { matches: boolean } }} [win]
 */
export function isTouchDevice(win = globalThis) {
  try {
    return !!win.matchMedia?.("(pointer: coarse)").matches && !win.matchMedia?.("(any-pointer: fine)").matches;
  } catch {
    return false;
  }
}

/**
 * The largest model this device opens, and whether the limit is a phone's.
 * @param {{ matchMedia?: (q: string) => { matches: boolean } }} [win]
 */
export function modelLimit(win = globalThis) {
  const phone = isTouchDevice(win);
  return { bytes: phone ? PHONE_MODEL_LIMIT : DESKTOP_MODEL_LIMIT, phone };
}

/**
 * Drawings made at a 3D view (their ctx carries the camera) that show on the view on screen: the same camera (Sight's
 * camMatch), the same hidden meshes when both are known, and the same pose (Sight's animMatch).
 * @param {any[]} items the annotator's live drawings
 * @param {ModelView | null} now the view on screen
 */
export function drawingsAtView(items, now) {
  const RC = /** @type {any} */ (globalThis).SightReviewCore;
  if (!now?.cam || !RC?.camMatch) return [];
  return items.filter((it) => {
    const c = it?.data?.ctx;
    if (!c?.cam || !RC.camMatch(c.cam, now.cam)) return false;
    if (Array.isArray(c.hidden) && Array.isArray(now.hidden) && (c.hidden.length !== now.hidden.length || c.hidden.some((/** @type {number} */ x, /** @type {number} */ i) => x !== now.hidden?.[i]))) return false;
    return RC.animMatch ? RC.animMatch(c.anim ?? null, now.anim ?? null) : true;
  });
}

/**
 * The view a drawing was made at, from its ctx (the camera it is on, with its meshes, explode and pose), or null.
 * @param {any} item
 */
export function viewOfDrawing(item) {
  const c = item?.data?.ctx;
  return c?.cam ? cleanView({ cam: c.cam, hidden: c.hidden, explode: c.explode, anim: c.anim }) : null;
}
