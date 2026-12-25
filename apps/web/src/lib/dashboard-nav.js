// Pins and landing dashboards for the bars (ADR-0103 slice 3): read once per place and kept for the session, forgotten
// when this client changes a slot. Slots are not pushed live (as default views, ADR-0065): another person's change
// shows after a reload. A failed read is not kept, so the next draw asks again.

import { api } from "./api.js";

/**
 * @typedef {{ id: number, name: string, project: number | null }} NavPin
 * @typedef {{ dashboard: number, name: string, role: string | null, project: number | null }} Landing
 * @typedef {{ pins: NavPin[], landing: Landing | null, canManage: boolean }} DashboardNav
 */

/** @type {Map<string, Promise<DashboardNav>>} */
const cache = new Map();

/** Listeners told when the slots change here, so the bars draw again. @type {Set<() => void>} */
const listeners = new Set();

/**
 * A place's pins and landing dashboard for this reader: a project's, or (null) the top bar's.
 * @param {number | null} project
 * @returns {Promise<DashboardNav>}
 */
export function loadNav(project) {
  const key = project === null ? "studio" : `p${project}`;
  let p = cache.get(key);
  if (!p) {
    p = /** @type {Promise<DashboardNav>} */ (api("GET", `/dashboards/nav${project === null ? "" : `?project=${project}`}`));
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

/** After this client changed a pin, a default or a dashboard's name or sharing: read again, and the bars redraw. */
export function forgetNav() {
  cache.clear();
  for (const fn of listeners) fn();
}

/**
 * Calls `fn` when the slots change here. Returns the unsubscribe.
 * @param {() => void} fn
 */
export function onNavChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
