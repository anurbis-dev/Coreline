// The tab's one view cache (ADR-0046), on the tab's realtime connection, over the browser's store (ADR-0057).

import { watchLocalDay } from "./local-day.js";
import { store } from "./local-store.js";
import { SCHEMA_EVENT, realtime } from "./realtime.js";
import { loadSchema, volatileFields } from "./schema.js";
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

// The local date changed, or the tab woke after midnight (ADR-0093): formulas with today() are read again by key and
// views judged with the old date are asked for again; no page reloads. The schema says which formulas use today().
watchLocalDay(() => {
  if (!views.entries.size) return;
  loadSchema().then(
    (schema) => views.dayChanged(new Set(schema.entityTypes.flatMap((t) => volatileFields(t.fields)))),
    () => views.dayChanged(new Set()),
  );
});
