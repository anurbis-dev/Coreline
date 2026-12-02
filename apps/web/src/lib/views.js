// The tab's one view cache (ADR-0046), on the tab's realtime connection.

import { SCHEMA_EVENT, realtime } from "./realtime.js";
import { onSessionChange } from "./session.js";
import { ViewCache } from "./view-cache.js";

export const views = new ViewCache((spec, handler) => realtime.watch(spec, handler));

// Signing out or in closes the connection with every subscription; nothing of the last person's data is kept.
onSessionChange(() => views.forgetAll());
realtime.addEventListener(SCHEMA_EVENT, () => views.schemaChanged());
