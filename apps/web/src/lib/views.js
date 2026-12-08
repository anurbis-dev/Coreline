// The tab's one view cache (ADR-0046), on the tab's realtime connection, over the browser's store (ADR-0057).

import { store } from "./local-store.js";
import { SCHEMA_EVENT, realtime } from "./realtime.js";
import { onSessionChange } from "./session.js";
import { ViewCache } from "./view-cache.js";

export const views = new ViewCache((spec, handler, since) => realtime.watch(spec, handler, since), { persist: store });

// Signing out or in closes the connection with every subscription; nothing of the last person's data is kept.
onSessionChange(() => views.forgetAll());
realtime.addEventListener(SCHEMA_EVENT, (e) => {
  const { types, versions } = /** @type {CustomEvent<{ types: string[] | null, versions: import("./store.js").Versions | null }>} */ (e).detail ?? { types: null, versions: null };
  if (types && versions) {
    // Only views that read a touched type are old (ADR-0060); the server reloads those that are open.
    store.dropTypes(types, versions);
    views.schemaChanged(types);
    return;
  }
  // An older server does not say: stored views and the stored schema may name fields that changed (ADR-0057).
  store.invalidate();
  views.schemaChanged();
});
