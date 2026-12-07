// The tab's one view cache (ADR-0046), on the tab's realtime connection, over the browser's store (ADR-0057).

import { store } from "./local-store.js";
import { SCHEMA_EVENT, realtime } from "./realtime.js";
import { onSessionChange } from "./session.js";
import { ViewCache } from "./view-cache.js";

export const views = new ViewCache((spec, handler, since) => realtime.watch(spec, handler, since), { persist: store });

// Signing out or in closes the connection with every subscription; nothing of the last person's data is kept.
onSessionChange(() => views.forgetAll());
realtime.addEventListener(SCHEMA_EVENT, () => {
  // Stored views and the stored schema may name fields that changed: nothing stored is drawn again (ADR-0057).
  store.invalidate();
  views.schemaChanged();
});
