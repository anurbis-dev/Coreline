// Studio settings that screens are drawn from (GET /api/ui-settings, ADR-0045), loaded once per session. After a reload
// the stored copy is used at once and checked with the server behind it (ADR-0057 amendment); a different answer
// replaces it and `uiSettings` says so. An administrator's change from this client is applied at once; other clients
// pick it up on their next load.

import { api } from "./api.js";
import { sameValue, storedThenFresh } from "./local-store.js";
import { onSessionChange } from "./session.js";

/** The key of the project bar setting on the server (apps/server/src/settings.ts). */
export const PROJECT_NAV = 'ui.projectNav';

/** @typedef {Record<string, unknown>} UiSettings */

/** The key of the Filters panel's default sections on the server (ADR-0048). */
export const FILTER_SECTIONS = 'ui.filterSections';

/**
 * The studio's default Filters panel sections per type, or null when the server has none.
 * @param {UiSettings} settings
 * @returns {Record<string, unknown[]> | null}
 */
export function filterSectionsOf(settings) {
  const v = settings[FILTER_SECTIONS];
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return Object.fromEntries(Object.entries(v).filter(([, list]) => Array.isArray(list)));
}

/**
 * The project bar setting, or null when it is missing or not of the expected shape.
 * @param {UiSettings} settings
 * @returns {import("./project-nav.js").ProjectNav | null}
 */
export function projectNavOf(settings) {
  const nav = /** @type {{ tabs?: unknown } | null | undefined} */ (settings[PROJECT_NAV]);
  return nav && Array.isArray(nav.tabs) && nav.tabs.every((k) => typeof k === "string") ? { tabs: /** @type {string[]} */ (nav.tabs) } : null;
}

/** @type {Promise<UiSettings> | null} */
let loaded = null;
/** Whether the stored copy may be drawn: not after this client changed the settings. */
let storedUsable = true;
onSessionChange(() => (loaded = null));

/** Fires `change` when the server's settings replaced the stored ones that screens were drawn from. */
export const uiSettings = new EventTarget();

/** @returns {Promise<UiSettings>} empty when the server cannot answer: screens fall back to their defaults */
export function loadUiSettings() {
  if (loaded) return loaded;
  const { held, fresh } = storedThenFresh("ui-settings", async () => /** @type {UiSettings} */ ((await api("GET", "/ui-settings")).settings ?? {}), storedUsable);
  if (held && typeof held === "object") {
    const mine = Promise.resolve(/** @type {UiSettings} */ (held));
    loaded = mine;
    fresh.then(
      (settings) => {
        if (loaded === mine) storedUsable = true;
        if (loaded !== mine || sameValue(settings, held)) return;
        loaded = Promise.resolve(settings);
        uiSettings.dispatchEvent(new Event("change"));
      },
      () => {},
    );
    return mine;
  }
  const mine = fresh.then(
    (settings) => {
      // The server's answer is stored now: later loads may draw it.
      if (loaded === mine) storedUsable = true;
      return settings;
    },
    () => {
      if (loaded === mine) loaded = null;
      return {};
    },
  );
  loaded = mine;
  return mine;
}

/** Forgets the loaded settings, after this client changed them. */
export function forgetUiSettings() {
  loaded = null;
  storedUsable = false;
}
