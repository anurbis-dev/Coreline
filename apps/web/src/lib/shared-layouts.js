// The record page and create form layouts a reader gets on a type (ADR-0069), read from the server and kept for a
// short while, so the inspector beside a grid does not ask again for every record it shows. A layout is not pushed
// live: a change shows the next time the page asks after the cache has run out, or at once after this client set it.

import { api } from "./api.js";
import { store } from "./local-store.js";
import { onSessionChange } from "./session.js";

/** @typedef {import("./record-layout.js").SharedLayouts} SharedLayouts */

const KEEP_MS = 30_000;

/** @type {Map<string, { at: number, value: Promise<SharedLayouts> }>} */
const cache = new Map();

/**
 * @param {string} type
 * @param {number | null} project
 */
const keyOf = (type, project) => `${type}@${project ?? ""}`;

/**
 * The shared layouts of a type in a project (null: outside projects). A failed read is not kept.
 * @param {string} type
 * @param {number | null} project
 * @param {() => number} [now]
 * @param {(path: string) => Promise<SharedLayouts>} [read]
 * @returns {Promise<SharedLayouts>}
 */
export function sharedLayouts(type, project, now = Date.now, read = (path) => api("GET", path)) {
  const key = keyOf(type, project);
  const hit = cache.get(key);
  if (hit && now() - hit.at < KEEP_MS) return hit.value;
  const value = read(`/record-layout?type=${encodeURIComponent(type)}${project === null ? "" : `&project=${project}`}`);
  cache.set(key, { at: now(), value });
  value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key);
  });
  return value;
}

/** Forgets what was read, after this client changed a layout. */
export function forgetSharedLayouts() {
  cache.clear();
}

// Read for one person: another person signing in on this tab must not get them (rule 3).
onSessionChange(forgetSharedLayouts);
store.onClear(forgetSharedLayouts);
