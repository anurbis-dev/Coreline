// A live signal for counts and summaries (ADR-0048 `aggregates_stale`): a subscription to an empty view (no record has
// id 0) that asks to be told when a record the numbers depend on changes, of the type, of a type reached through the
// given paths, or of a type the filter goes through. It re-runs `onStale` at once, then at most once a second while
// signals keep coming (rule 5); a new `view` on it (after a reconnect or a catch-up the server gave up on) counts as a
// signal too. If the server refuses the paths, it watches the type alone.

import { watchSpec } from "./filter-panel.js";
import { realtime } from "./realtime.js";

/** Re-runs at most this often while signals keep coming. */
const STALE_MS = 1000;

/**
 * @param {() => void} onStale
 * @returns {{ set: (typeKey: string, paths: string[], filter: unknown, computed?: string[]) => void, stop: () => void }}
 */
export function createStaleWatch(onStale) {
  /** @type {(() => void) | null} */
  let unwatch = null;
  let watched = "";
  let typeOnly = false;
  let stopped = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let again = false;
  /** @type {{ typeKey: string, paths: string[], filter: unknown, computed: string[] } | null} */
  let last = null;
  const stale = () => {
    if (stopped) return;
    if (timer !== undefined) {
      again = true;
      return;
    }
    onStale();
    timer = setTimeout(function tick() {
      timer = undefined;
      if (again && !stopped) {
        again = false;
        onStale();
        timer = setTimeout(tick, STALE_MS);
      }
    }, STALE_MS);
  };
  /**
   * Watches for this type, these paths and this filter; the same request again changes nothing.
   * @param {string} typeKey
   * @param {string[]} paths
   * @param {unknown} filter
   * @param {string[]} [computed] the type's query fields (ADR-0070), watched like paths
   */
  const set = (typeKey, paths, filter, computed = []) => {
    if (stopped) return;
    last = { typeKey, paths, filter, computed };
    const spec = watchSpec(typeKey, paths, filter, typeOnly, computed);
    const key = JSON.stringify(spec);
    if (unwatch && key === watched) return;
    unwatch?.();
    watched = key;
    let first = true;
    unwatch = realtime.subscribe(spec, (msg) => {
      if (msg.t === "aggregates_stale") stale();
      else if (msg.t === "view") {
        // The first view only confirms the subscription; later ones follow a gap.
        if (!first) stale();
        first = false;
      } else if (msg.t === "error" && !typeOnly && last) {
        typeOnly = true;
        unwatch?.();
        unwatch = null;
        set(last.typeKey, last.paths, last.filter, last.computed);
      }
    });
  };
  return {
    set,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      unwatch?.();
      unwatch = null;
    },
  };
}
