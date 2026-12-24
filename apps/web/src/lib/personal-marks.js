// The signed-in person's favourites and recent records (ADR-0090): the stored copy at once, the server's answer behind
// it, then changes from the person's own realtime channel applied by key, so every tab and device stays in step.

import { t } from "../i18n/index.js";
import { api } from "./api.js";
import { store, storedThenFresh } from "./local-store.js";
import { applyMark, cleanMarks, isFavourite, markKey } from "./marks.js";
import { PERSONAL_EVENT, STATE_EVENT, realtime } from "./realtime.js";
import { onSessionChange } from "./session.js";
import { showError } from "../ui/toast.js";

/**
 * @typedef {import("./marks.js").Mark} Mark
 * @typedef {import("./marks.js").Marks} Marks
 * @typedef {"idle" | "loading" | "ready" | "failed"} MarksState `ready` also while a stored copy is checked
 */

/** Fired on `marksEvents` whenever the lists or their state changed. */
export const MARKS_EVENT = "marks";
export const marksEvents = new EventTarget();

/** @type {Marks | null} */
let marks = null;
/** @type {MarksState} */
let state = "idle";
/** @type {Promise<Marks | null> | null} */
let loading = null;
/** Stars being saved, by key: their buttons show the work and are not pressed twice. */
const saving = new Set();
/** The record opened last, recorded after a moment so flicking through rows records nothing. */
let openTimer = /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined);
/** How long a record stays open before it counts as opened. */
export const OPEN_DELAY_MS = 1500;

const changed = () => marksEvents.dispatchEvent(new Event(MARKS_EVENT));

/** @param {Marks} next */
function keep(next) {
  marks = next;
  store.putDoc("marks", next, store.generation);
  changed();
}

/** The lists as known now (null before the first answer), and whether they are loading, ready or failed. */
export function currentMarks() {
  return { marks, state };
}

/** @returns {Promise<Marks>} */
async function fetchMarks() {
  const [f, r] = await Promise.all([api("GET", "/me/favourites"), api("GET", "/me/recents")]);
  return /** @type {Marks} */ (cleanMarks({ favourites: f.favourites, recents: r.recents }));
}

/**
 * Loads the lists once per session: a stored copy is drawn at once and replaced by the server's answer.
 * @param {boolean} [again] ask the server even when loaded (after a reconnect, when changes may have been missed)
 * @returns {Promise<Marks | null>}
 */
export function loadMarks(again = false) {
  if (loading && !again) return loading;
  const { held, fresh } = storedThenFresh("marks", fetchMarks, !again);
  const stored = again ? null : cleanMarks(held);
  const mine = fresh.then(
    (value) => {
      if (loading !== mine) return marks;
      marks = value;
      state = "ready";
      changed();
      return value;
    },
    () => {
      if (loading !== mine) return marks;
      // A stored copy stays on screen; with nothing to show, the lists say they could not be loaded.
      if (!marks) state = "failed";
      changed();
      return marks;
    },
  );
  // Set before anyone hears of the change: a listener that asks for the lists again gets this load.
  loading = mine;
  if (stored && !marks) {
    marks = stored;
    state = "ready";
    changed();
  } else if (!marks) {
    state = "loading";
    changed();
  }
  return mine;
}

/** @param {string} type @param {number} id */
export function starred(type, id) {
  return isFavourite(marks, type, id);
}

/** @param {string} type @param {number} id */
export function starSaving(type, id) {
  return saving.has(markKey(type, id));
}

/**
 * Stars or unstars a record. The star changes at once and goes back, with a message, when the server refuses.
 * @param {{ type: string, id: number, display?: string | null, project?: number | null }} rec
 * @returns {Promise<boolean>} whether the record is starred afterwards
 */
export async function toggleFavourite(rec) {
  const key = markKey(rec.type, rec.id);
  if (saving.has(key)) return starred(rec.type, rec.id);
  if (!marks) await loadMarks();
  const before = marks;
  const on = !starred(rec.type, rec.id);
  saving.add(key);
  if (before) {
    keep(
      applyMark(
        before,
        on
          ? { t: "personal", kind: "favourites", op: "upsert", item: { type: rec.type, id: rec.id, display: rec.display ?? null, project: rec.project ?? null, at: new Date().toISOString() } }
          : { t: "personal", kind: "favourites", op: "remove", type: rec.type, id: rec.id },
      ),
    );
  } else changed();
  try {
    await api(on ? "PUT" : "DELETE", `/me/favourites/${encodeURIComponent(rec.type)}/${rec.id}`);
    return on;
  } catch (e) {
    if (marks) keep(applyMark(marks, on ? { t: "personal", kind: "favourites", op: "remove", type: rec.type, id: rec.id } : { t: "personal", kind: "favourites", op: "upsert", item: before?.favourites.find((m) => markKey(m.type, m.id) === key) ?? { type: rec.type, id: rec.id, display: rec.display ?? null, project: rec.project ?? null, at: "" } }));
    showError(e instanceof Error && e.message ? `${t(on ? "marks.starFailed" : "marks.unstarFailed")} ${e.message}` : t(on ? "marks.starFailed" : "marks.unstarFailed"));
    return !on;
  } finally {
    saving.delete(key);
    changed();
  }
}

/**
 * Records that a record (or a project) was opened, once it stays open for a moment; opening another one first cancels
 * it. Background work: a failure is not worth the person's attention, the list simply does not change.
 * @param {string} type
 * @param {number} id
 */
export function recordOpen(type, id) {
  clearTimeout(openTimer);
  openTimer = setTimeout(() => {
    const top = marks?.recents[0];
    // Already the last one opened, a moment ago: nothing to move.
    if (top && top.type === type && top.id === id && Date.now() - Date.parse(top.at) < 60_000) return;
    api("PUT", `/me/recents/${encodeURIComponent(type)}/${id}`).catch(() => {});
  }, OPEN_DELAY_MS);
}

/** The project this tab recorded as entered last, so moving between its pages records nothing more. @type {number | null} */
let lastProject = null;

/**
 * Records that the person entered a project (its pages, not its record), at once and once per stay.
 * @param {number} id
 */
export function recordProjectVisit(id) {
  if (lastProject === id) return;
  lastProject = id;
  api("PUT", `/me/recents/project/${id}`).catch(() => {
    if (lastProject === id) lastProject = null;
  });
}

/** Cancels a pending `recordOpen` (the record was closed before it counted). */
export function cancelOpen() {
  clearTimeout(openTimer);
}

realtime.addEventListener(PERSONAL_EVENT, (e) => {
  const msg = /** @type {CustomEvent} */ (e).detail;
  if (!marks || (msg?.op !== "upsert" && msg?.op !== "remove")) return;
  keep(applyMark(marks, msg));
});

// Changes made while the socket was down were not heard: read the lists again when it is back.
let seenLive = false;
let dropped = false;
realtime.addEventListener(STATE_EVENT, () => {
  if (realtime.state === "live") {
    if (dropped && loading) void loadMarks(true);
    seenLive = true;
    dropped = false;
  } else if (seenLive) dropped = true;
});

onSessionChange(() => {
  marks = null;
  state = "idle";
  loading = null;
  saving.clear();
  clearTimeout(openTimer);
  lastProject = null;
  seenLive = false;
  dropped = false;
});
