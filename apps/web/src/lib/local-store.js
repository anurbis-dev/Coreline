// The tab's persistent store (ADR-0057). Its page-open read starts as this module loads, in parallel with the
// session request, so stored rows are ready when the server confirms who is signed in.

import { api } from "./api.js";
import { sameValue, Store, storedThenFresh as storedThenFreshIn } from "./store.js";

/**
 * The schema versions `GET /api/auth/me` names (ADR-0060), or null from an older server.
 * @param {any} me
 * @returns {import("./store.js").Versions | null}
 */
export function versionsOf(me) {
  const typeVersions = me?.typeVersions;
  if (!typeVersions || typeof typeVersions !== "object") return null;
  return { typeVersions, metaVersion: typeof me.metaVersion === "number" ? me.metaVersion : null };
}

export const store = new Store({
  fetchEpoch: async () => {
    const me = await api("GET", "/auth/me");
    const epoch = typeof me?.cacheEpoch === "string" && me.cacheEpoch ? me.cacheEpoch : null;
    return me?.user && epoch ? { userId: Number(me.user.id), epoch, versions: versionsOf(me) } : null;
  },
});

if (typeof location !== "undefined") store.begin(location.pathname + location.search);

// A tab being hidden or closed writes what changed now rather than at the next idle moment.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void store.flush();
  });
}

/**
 * `storedThenFresh` (store.js) on the tab's store: a small answer from the store at once, checked with the server.
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} request
 * @param {boolean} [useHeld]
 */
export function storedThenFresh(key, request, useHeld = true) {
  return storedThenFreshIn(store, key, request, useHeld);
}

export { sameValue };
