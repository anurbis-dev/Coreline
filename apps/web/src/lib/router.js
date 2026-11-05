// History API routing (ADR-0025). Routes are path patterns with `:name` parameters.

/** @typedef {{ [name: string]: string }} RouteParams */

/** Pages this tab has moved forward through inside the app. */
let depth = 0;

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
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\") || next.startsWith("/login")) return "/";
  return next;
}

const NAVIGATE = "ct-navigate";

/**
 * Changes the address and asks the shell to render it.
 * @param {string} path path with query
 * @param {{ replace?: boolean }} [options]
 */
export function navigate(path, options = {}) {
  if (options.replace) history.replaceState(null, "", path);
  else {
    history.pushState(null, "", path);
    depth++;
  }
  window.dispatchEvent(new Event(NAVIGATE));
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
  if (depth > 0) {
    depth--;
    history.back();
  } else navigate(fallback, { replace: true });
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
