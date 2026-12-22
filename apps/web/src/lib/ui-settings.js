// Studio settings that screens are drawn from (GET /api/ui-settings, ADR-0045), loaded once per session. After a reload
// the stored copy is used at once and checked with the server behind it (ADR-0057 amendment); a different answer
// replaces it and `uiSettings` says so. An administrator's change from this client is applied at once; other clients
// pick it up on their next load.

import { api } from "./api.js";
import { sameValue, storedThenFresh } from "./local-store.js";
import { onSessionChange } from "./session.js";
import { holidaySet } from "/shared/calendar.ts";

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

/** The key of the task model on the server (ADR-0058). */
export const TASKS_MODEL = 'tasks.model';

/**
 * @typedef {{ type: string, link: string | null, step: string | null, name: string | null, status: string | null,
 *   start: string | null, end: string | null, dependencies: string | null, pauses?: string | null,
 *   dependencyTerms?: string | null, milestone?: string | null,
 *   templates: { type: string, itemType: string } | null }} TasksModel which types and fields are the task model
 *   (ADR-0058); a key the reader may not see, or that no longer fits the schema, is null
 */

/**
 * The task model as this reader gets it, or null when the studio has none or the reader may not see tasks.
 * @param {UiSettings} settings
 * @returns {TasksModel | null}
 */
export function tasksModelOf(settings) {
  const m = /** @type {Record<string, unknown> | null | undefined} */ (settings[TASKS_MODEL]);
  if (!m || typeof m !== "object" || typeof m.type !== "string") return null;
  const key = (/** @type {string} */ k) => (typeof m[k] === "string" ? /** @type {string} */ (m[k]) : null);
  const tpl = /** @type {{ type?: unknown, itemType?: unknown } | null} */ (m.templates);
  return {
    type: m.type,
    link: key("link"),
    step: key("step"),
    name: key("name"),
    status: key("status"),
    start: key("start"),
    end: key("end"),
    dependencies: key("dependencies"),
    pauses: key("pauses"),
    dependencyTerms: key("dependencyTerms"),
    milestone: key("milestone"),
    templates: tpl && typeof tpl.type === "string" && typeof tpl.itemType === "string" ? { type: tpl.type, itemType: tpl.itemType } : null,
  };
}

/** The key of the workload model on the server (ADR-0064). */
export const WORKLOAD_MODEL = 'workload.model';

/**
 * @typedef {{ person: string, group: string | null, tasks: { assignees: string, bid: string, closed?: string[] },
 *   bookings: { type: string, person: string, project: string | null, kind: string | null, leave: string[], from: string,
 *   to: string, percent: string | null } | null, hoursPerDay: number }} WorkloadModel
 */

/**
 * The workload model as this reader gets it, or null when the studio has none or the reader may not use it.
 * @param {UiSettings} settings
 * @returns {WorkloadModel | null}
 */
export function workloadModelOf(settings) {
  const m = /** @type {any} */ (settings[WORKLOAD_MODEL]);
  if (!m || typeof m !== "object" || typeof m.person !== "string" || !m.tasks || typeof m.tasks.assignees !== "string") return null;
  return /** @type {WorkloadModel} */ (m);
}

/** The key of the studio holidays on the server (ADR-0071 amendment "holidays"). */
export const HOLIDAYS = 'calendar.holidays';

/** @type {{ list: unknown, set: import("/shared/calendar.ts").HolidaySet } | null} */
let lastHolidays = null;

/**
 * The studio's holidays, precomputed for the shared calendar; the same set while the settings are the same.
 * @param {UiSettings} settings
 * @returns {import("/shared/calendar.ts").HolidaySet}
 */
export function holidaysOf(settings) {
  const list = settings[HOLIDAYS];
  const last = lastHolidays;
  if (last && last.list === list) return last.set;
  const set = holidaySet(list);
  lastHolidays = { list, set };
  return set;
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
