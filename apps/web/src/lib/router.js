// History API routing (ADR-0025). Routes are path patterns with `:name` parameters.

/** @typedef {{ [name: string]: string }} RouteParams */

/**
 * How many pages of this app lie behind a history entry, kept in the entry's state so the browser's own Back and
 * Forward keep it right (a counter in memory would drift and send "back" out of the app).
 * @param {unknown} state `history.state`
 * @returns {number}
 */
export function depthOf(state) {
  const d = state && typeof state === "object" ? /** @type {{ ctDepth?: unknown }} */ (state).ctDepth : undefined;
  return typeof d === "number" && Number.isInteger(d) && d > 0 ? d : 0;
}

/**
 * Matches a path against a pattern like "/projects/:id"; returns the parameters or null.
 * @param {string} pattern
 * @param {string} path
 * @returns {RouteParams | null}
 */
export function matchPath(pattern, path) {
  const want = pattern.split("/").filter(Boolean);
  const got = path.split("/").filter(Boolean);
  if (want.length !== got.length) return null;
  /** @type {RouteParams} */
  const params = {};
  for (let i = 0; i < want.length; i++) {
    const w = /** @type {string} */ (want[i]);
    const g = /** @type {string} */ (got[i]);
    if (w.startsWith(":")) params[w.slice(1)] = decodeURIComponent(g);
    else if (w !== g) return null;
  }
  return params;
}

/**
 * A same-origin path that is safe to return to after signing in, or "/".
 * @param {string | null} next
 */
export function safeNext(next) {
  // Browsers read a backslash as a slash, so "/\host" would leave the origin.
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\") || next.startsWith("/login") || next.startsWith("/password") || next.startsWith("/two-factor")) return "/";
  return next;
}

const NAVIGATE = "ct-navigate";

// --- Scroll positions (ADR-0057) --------------------------------------------------------------------
// Each history entry has a key; pages keep their scroll position under it, in memory at once and in the entry's state
// (for a reload) at most every 300 ms. Back, Forward and a reload give it back; a new navigation starts at the top.

/** @returns {string} */
const newKey = () => Math.random().toString(36).slice(2, 10);
/** @type {Map<string, number>} */
const scrolls = new Map();
/** Whether the page shown came from Back, Forward or a reload. */
let returning = false;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let scrollTimer = undefined;

if (typeof history !== "undefined" && typeof window !== "undefined") {
  const kind = /** @type {PerformanceNavigationTiming | undefined} */ (performance.getEntriesByType?.("navigation")[0])?.type;
  returning = kind === "reload" || kind === "back_forward";
  if (!keyOf(history.state)) history.replaceState({ ...(history.state ?? {}), ctKey: newKey() }, "");
  window.addEventListener("popstate", () => {
    returning = true;
    clearTimeout(scrollTimer);
  });
}

/** @param {unknown} state */
function keyOf(state) {
  const k = state && typeof state === "object" ? /** @type {{ ctKey?: unknown }} */ (state).ctKey : undefined;
  return typeof k === "string" ? k : null;
}

/**
 * The scroll position to give back to the page just shown, or null when it was reached by a new navigation.
 * @returns {number | null}
 */
export function restoredScroll() {
  if (!returning) return null;
  const key = keyOf(history.state);
  const kept = key ? scrolls.get(key) : undefined;
  if (kept !== undefined) return kept;
  const top = /** @type {{ ctScroll?: unknown } | null} */ (history.state)?.ctScroll;
  return typeof top === "number" && top > 0 ? top : null;
}

/**
 * Keeps the page's scroll position for Back, Forward and reload.
 * @param {number} top
 */
export function keepScroll(top) {
  if (typeof history === "undefined") return;
  const key = keyOf(history.state);
  if (!key) return;
  scrolls.set(key, top);
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    if (keyOf(history.state) === key) history.replaceState({ ...history.state, ctScroll: top }, "");
  }, 300);
}

/**
 * Gives a scrolling element of a page its position back on Back, Forward and reload, and keeps it while the person
 * scrolls (ADR-0057). Rows usually arrive after the element is placed, so the page calls `restore` after each draw:
 * the position is applied once the content is tall enough for it, or once `complete` says nothing more is coming.
 * A scroll by the person before that cancels it, as does `cancel` (a new filter starts at the top).
 * @param {HTMLElement} el
 * @param {number | null} [start] the position to give back; by default the one this history entry kept
 */
export function scrollKeeper(el, start = restoredScroll()) {
  let pending = start;
  el.addEventListener(
    "scroll",
    () => {
      pending = null;
      keepScroll(el.scrollTop);
    },
    { passive: true },
  );
  return {
    /**
     * @param {boolean} complete everything the page will draw for now is drawn
     * @returns {boolean} whether the position was applied by this call
     */
    restore(complete) {
      if (pending === null) return false;
      if (!complete && el.scrollHeight < pending + el.clientHeight) return false;
      const top = pending;
      pending = null;
      el.scrollTop = top;
      return true;
    },
    cancel() {
      pending = null;
    },
  };
}

/**
 * Changes the address and asks the shell to render it.
 * @param {string} path path with query
 * @param {{ replace?: boolean }} [options]
 */
export function navigate(path, options = {}) {
  const depth = depthOf(history.state);
  clearTimeout(scrollTimer);
  returning = false;
  if (options.replace) history.replaceState({ ctDepth: depth, ctKey: newKey() }, "", path);
  else history.pushState({ ctDepth: depth + 1, ctKey: newKey() }, "", path);
  window.dispatchEvent(new Event(NAVIGATE));
}

/**
 * Changes the address in place without rendering, for state a page keeps in its query string.
 * @param {string} path path with query
 */
export function replaceAddress(path) {
  history.replaceState({ ...(history.state ?? {}), ctDepth: depthOf(history.state) }, "", path);
}

/**
 * Calls `fn` on every address change (links handled by `navigate`, back and forward).
 * @param {() => void} fn
 */
export function onNavigate(fn) {
  window.addEventListener(NAVIGATE, fn);
  window.addEventListener("popstate", fn);
}

/**
 * Returns to the previous page of this app, or goes to `fallback` when there is none (the page was opened directly).
 * @param {string} fallback
 */
export function goBack(fallback) {
  if (depthOf(history.state) > 0) history.back();
  else navigate(fallback, { replace: true });
}

/**
 * Sends same-origin link clicks through the router instead of reloading the page.
 * @param {MouseEvent} event
 */
export function interceptLinks(event) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(target instanceof HTMLAnchorElement) || target.target || target.hasAttribute("download")) return;
  const url = new URL(target.href);
  if (url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  event.preventDefault();
  navigate(url.pathname + url.search + url.hash);
}
