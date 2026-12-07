// The tab's persistent store (ADR-0057). Its page-open read starts as this module loads, in parallel with the
// session request, so stored rows are ready when the server confirms who is signed in.

import { api } from "./api.js";
import { Store } from "./store.js";

export const store = new Store({
  fetchEpoch: async () => {
    const me = await api("GET", "/auth/me");
    const epoch = typeof me?.cacheEpoch === "string" && me.cacheEpoch ? me.cacheEpoch : null;
    return me?.user && epoch ? { userId: Number(me.user.id), epoch } : null;
  },
});

if (typeof location !== "undefined") store.begin(location.pathname + location.search);

// A tab being hidden or closed writes what changed now rather than at the next idle moment.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void store.flush();
  });
}
