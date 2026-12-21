// Hover scrubbing on video thumbnails (ADR-0013): any element marked with `scrubAttrs(pic)` shows the worker's scrub
// sprite frame under the pointer, and goes back to its poster when the pointer leaves. On touch, a sideways drag on the
// thumbnail scrubs instead of opening what it belongs to. One set of listeners on the document serves every
// thumbnail (grid cells, cards, record header, inspector, note cards, inbox); nothing is attached per element.
//
// The sprite is fetched only when a person means it: after the mouse rests on a thumbnail for a moment (rows moving
// under a still pointer while scrolling fetch nothing), or when a touch drag starts scrubbing.

import { LruMap } from "../lib/lru.js";
import { scrubFraction, scrubFrame, scrubOf, scrubTile, touchIntent } from "../lib/scrub.js";

/** @typedef {import("../lib/scrub.js").ScrubSprite} ScrubSprite */

/** The attribute that marks a scrubbable thumbnail; it holds the sprite as JSON. */
const ATTR = "data-scrub";
/** How long the mouse rests on a thumbnail before its sprite is fetched, in ms. */
const DWELL_MS = 120;
/** A wait shorter than this shows nothing (docs/ui-states.md rule 9), in ms. */
const LOADING_AFTER_MS = 300;
/** Decoded sprites kept (each is up to 2400 x 1400 px). */
const MAX_SPRITES = 16;
/** A sprite that failed to load is tried again on a hover after this long, in ms. */
const RETRY_AFTER_MS = 30_000;

/**
 * How long after it was read a sprite's signed URL is used (the server's URLs stay valid five hours or more).
 * Pages that keep thumbnails longer without reading them again pass `readAt`.
 */
export const SCRUB_FRESH_MS = 4 * 3600_000;

/**
 * The attributes that make a thumbnail element scrubbable, from a thumbnail column value (`{ url, scrub? }`); none
 * when the picture has no usable sprite (an image, a video still being processed, an older file without one), or when
 * it was read (`readAt`, ms) so long ago that its signed URL may have run out.
 * @param {unknown} pic
 * @param {number} [readAt]
 * @returns {{ [ATTR]?: string }}
 */
export function scrubAttrs(pic, readAt) {
  if (readAt !== undefined && Date.now() - readAt > SCRUB_FRESH_MS) return {};
  const sprite = scrubOf(pic);
  return sprite ? { [ATTR]: JSON.stringify(sprite) } : {};
}

/** @typedef {{ img: HTMLImageElement, state: "loading" | "ready" | "failed", at: number }} SpriteEntry */
/** @type {LruMap<string, SpriteEntry>} */
const sprites = new LruMap(MAX_SPRITES);

/**
 * The sprite image for a URL, fetched on first use; `onSettled` runs once it has loaded or failed.
 * @param {string} url
 * @param {() => void} onSettled
 */
function sprite(url, onSettled) {
  let entry = sprites.get(url);
  if (entry?.state === "failed" && Date.now() - entry.at > RETRY_AFTER_MS) entry = undefined;
  if (!entry) {
    const img = new Image();
    img.decoding = "async";
    /** @type {SpriteEntry} */
    const e = { img, state: "loading", at: Date.now() };
    img.addEventListener("load", () => (e.state = "ready"), { once: true });
    img.addEventListener(
      "error",
      () => {
        e.state = "failed";
        e.at = Date.now();
      },
      { once: true },
    );
    img.src = url;
    sprites.set(url, e);
    entry = e;
  }
  if (entry.state === "loading") {
    entry.img.addEventListener("load", onSettled, { once: true });
    entry.img.addEventListener("error", onSettled, { once: true });
  }
  return entry;
}

/**
 * One running scrub: the thumbnail, its sprite, and the overlay drawn over the poster.
 * @typedef {{
 *   el: HTMLElement, sprite: ScrubSprite, overlay: HTMLElement, frame: HTMLElement, mark: HTMLElement,
 *   x: number, requested: boolean, slow: boolean, dwell: ReturnType<typeof setTimeout> | undefined,
 *   loading: ReturnType<typeof setTimeout> | undefined
 * }} Session
 */

/** @type {Session | null} */
let active = null;

/** @type {WeakMap<HTMLElement, ScrubSprite | null>} */
const parsed = new WeakMap();

/** @param {HTMLElement} el */
function spriteOf(el) {
  if (!parsed.has(el)) {
    let value = null;
    try {
      value = scrubOf({ scrub: JSON.parse(el.getAttribute(ATTR) ?? "") });
    } catch {
      value = null;
    }
    parsed.set(el, value);
  }
  return parsed.get(el) ?? null;
}

/**
 * Starts scrubbing a thumbnail; the sprite is fetched now or after the mouse has rested on it.
 * @param {HTMLElement} el
 * @param {ScrubSprite} s
 * @param {boolean} now
 * @returns {Session}
 */
function begin(el, s, now) {
  const frame = document.createElement("span");
  frame.className = "ct-scrub__frame";
  const mark = document.createElement("span");
  mark.className = "ct-scrub__mark";
  const fill = document.createElement("i");
  mark.append(fill);
  const overlay = document.createElement("span");
  overlay.className = "ct-scrub";
  overlay.setAttribute("aria-hidden", "true");
  overlay.append(frame, mark);
  el.append(overlay);
  /** @type {Session} */
  const session = { el, sprite: s, overlay, frame, mark, x: 0, requested: false, slow: false, dwell: undefined, loading: undefined };
  active = session;
  if (now) request(session);
  else session.dwell = setTimeout(() => request(session), DWELL_MS);
  return session;
}

/** @param {Session} session */
function request(session) {
  if (session.requested || active !== session) return;
  session.requested = true;
  const entry = sprite(session.sprite.url, () => active === session && draw(session));
  if (entry.state === "loading")
    session.loading = setTimeout(() => {
      session.slow = true;
      if (active === session) draw(session);
    }, LOADING_AFTER_MS);
  draw(session);
}

/** Back to the poster. */
function end() {
  if (!active) return;
  clearTimeout(active.dwell);
  clearTimeout(active.loading);
  active.overlay.remove();
  active = null;
}

/**
 * Draws the frame under the pointer, the loading mark while the sprite comes (after a short wait), or nothing.
 * @param {Session} session
 */
function draw(session) {
  const { el, sprite: s, overlay, frame, mark } = session;
  const entry = session.requested ? sprites.get(session.sprite.url) : undefined;
  const state = entry?.state ?? "idle";
  const ready = state === "ready";
  // The frame and the position mark only with the sprite; "Loading" after the short wait; nothing when it failed
  // (the poster is still true, and hover scrubbing is an extra).
  overlay.classList.toggle("ct-scrub--ready", ready);
  overlay.classList.toggle("ct-scrub--loading", state === "loading" && session.slow);
  if (!ready || !entry) return;
  const box = el.getBoundingClientRect();
  const poster = /** @type {HTMLImageElement | null} */ (el.querySelector("img"));
  const area = poster && poster.isConnected && poster.getClientRects().length ? poster.getBoundingClientRect() : box;
  const fit = poster ? getComputedStyle(poster).objectFit || "contain" : "contain";
  // The position across the whole thumbnail picks the frame (the mark spans it too); the tile is drawn over the poster.
  const index = scrubFrame(session.x, box.width, s.frames);
  const t = scrubTile({ boxWidth: area.width, boxHeight: area.height, sprite: s, frame: index, fit });
  const offsetLeft = area.left - box.left - el.clientLeft;
  const offsetTop = area.top - box.top - el.clientTop;
  Object.assign(frame.style, {
    left: `${offsetLeft + t.left}px`,
    top: `${offsetTop + t.top}px`,
    width: `${t.width}px`,
    height: `${t.height}px`,
    backgroundImage: `url("${entry.img.src.replace(/"/g, "%22")}")`,
    backgroundSize: `${t.backgroundWidth}px ${t.backgroundHeight}px`,
    backgroundPosition: `${t.backgroundX}px ${t.backgroundY}px`,
  });
  /** @type {HTMLElement} */ (mark.firstElementChild).style.width = `${scrubFraction(index, s.frames) * 100}%`;
}

/**
 * @param {EventTarget | null} target
 * @returns {HTMLElement | null}
 */
function scrubbable(target) {
  return target instanceof Element ? /** @type {HTMLElement | null} */ (target.closest(`[${ATTR}]`)) : null;
}

/** Adds the listeners; called once when the app starts. */
export function installScrub() {
  let lastX = NaN;
  let lastY = NaN;

  // Mouse and pen: the pointer's position across the thumbnail picks the frame.
  document.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType === "touch") return;
      // Rows that move under a still pointer (scrolling) send moves without a change of position: not a hover.
      const moved = e.clientX !== lastX || e.clientY !== lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      const el = scrubbable(e.target);
      if (active && active.el !== el) end();
      if (!el || !moved || e.buttons) return;
      const s = spriteOf(el);
      if (!s) return;
      const session = active ?? begin(el, s, false);
      session.x = e.clientX - el.getBoundingClientRect().left;
      draw(session);
    },
    { passive: true },
  );
  document.addEventListener(
    "pointerout",
    (e) => {
      if (e.pointerType === "touch" || !active) return;
      const to = /** @type {Node | null} */ (e.relatedTarget);
      if (!to || !active.el.contains(to)) end();
    },
    { passive: true },
  );
  // Scrolling moves the thumbnail away from the pointer; a press starts something else.
  document.addEventListener("scroll", () => touch === null && end(), { capture: true, passive: true });
  document.addEventListener("pointerdown", (e) => e.pointerType !== "touch" && end(), { capture: true, passive: true });
  window.addEventListener("blur", () => end());

  // Touch: a sideways drag on the thumbnail scrubs; up or down is left to the browser (CSS touch-action: pan-y).
  /** @type {{ id: number, el: HTMLElement, sprite: ScrubSprite, x: number, y: number, scrubbing: boolean } | null} */
  let touch = null;
  /** The thumbnail just scrubbed by touch: the click that may follow on it is not a tap. */
  /** @type {{ el: HTMLElement, until: number } | null} */
  let swallow = null;
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType !== "touch" || !e.isPrimary) return;
      // A new touch: whatever click the last scrub might have produced is gone (browsers often send none).
      swallow = null;
      const el = scrubbable(e.target);
      const s = el ? spriteOf(el) : null;
      // Only where sideways moves are left to the page (pan-y): in rows that scroll sideways the browser pans.
      const sideways = el ? getComputedStyle(el).touchAction.startsWith("pan-y") : false;
      touch = el && s && sideways ? { id: e.pointerId, el, sprite: s, x: e.clientX, y: e.clientY, scrubbing: false } : null;
    },
    { passive: true },
  );
  document.addEventListener("pointermove", (e) => {
    if (!touch || e.pointerId !== touch.id) return;
    if (!touch.scrubbing) {
      const intent = touchIntent(e.clientX - touch.x, e.clientY - touch.y);
      if (intent === "pending") return;
      if (intent === "scroll") {
        touch = null;
        return;
      }
      touch.scrubbing = true;
      end();
      begin(touch.el, touch.sprite, true);
      try {
        touch.el.setPointerCapture(e.pointerId);
      } catch {
        // The element may have been redrawn; the moves still reach the document.
      }
    }
    const session = active;
    if (session && session.el === touch.el) {
      session.x = e.clientX - touch.el.getBoundingClientRect().left;
      draw(session);
    }
  });
  const touchEnd = (/** @type {PointerEvent} */ e) => {
    if (!touch || e.pointerId !== touch.id) return;
    // A scrub is not a tap: the click that follows does not open the record or the file picker.
    if (touch.scrubbing && e.type === "pointerup") swallow = { el: touch.el, until: performance.now() + 600 };
    if (touch.scrubbing) end();
    touch = null;
  };
  document.addEventListener("pointerup", touchEnd, { passive: true });
  document.addEventListener("pointercancel", touchEnd, { passive: true });
  window.addEventListener(
    "click",
    (e) => {
      const s = swallow;
      if (!s) return;
      swallow = null;
      // The thumbnail may have been drawn again meanwhile: then any thumbnail the click lands on counts.
      const on = s.el.isConnected ? e.target instanceof Node && s.el.contains(e.target) : scrubbable(e.target) !== null;
      if (performance.now() > s.until || !on) return;
      e.preventDefault();
      e.stopPropagation();
    },
    { capture: true },
  );
  // A long press while scrubbing does not open the context menu.
  window.addEventListener("contextmenu", (e) => touch?.scrubbing && e.preventDefault(), { capture: true });
}
