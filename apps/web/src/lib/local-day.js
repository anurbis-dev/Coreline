// The reader's local date, and a watch that says when it changes (ADR-0093: formulas with today() and views judged
// with today fixed when they started follow the date). A timer is set for just after the next local midnight, at most
// an hour ahead, so a change of clock or time zone is noticed within the hour; a tab that slept through midnight (timers
// are paused or throttled in a hidden tab, and a laptop sleeps) checks again when it is shown, focused or restored.

/** The longest wait between two checks. */
export const MAX_WAIT_MS = 3600_000;
/** How long after midnight the check runs, so a timer that fires a little early still sees the new date. */
const AFTER_MIDNIGHT_MS = 1000;

/**
 * The local calendar date of a moment, "YYYY-MM-DD".
 * @param {number} at milliseconds since the epoch
 */
export function localDay(at) {
  const d = new Date(at);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * How long until the next local midnight (a day may be 23 or 25 hours long across a daylight saving change).
 * @param {number} at
 */
export function msToNextDay(at) {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - at;
}

/**
 * Calls `onChange(day)` each time the local date differs from the last one seen (not for the date at the start).
 * @param {(day: string) => void} onChange
 * @param {{ now?: () => number, doc?: EventTarget & { visibilityState?: string } | null, win?: EventTarget | null }} [options]
 *   the clock and the document and window whose events wake the check (the browser's by default)
 * @returns {() => void} stops watching
 */
export function watchLocalDay(onChange, options = {}) {
  const now = options.now ?? (() => Date.now());
  const doc = options.doc !== undefined ? options.doc : typeof document === "undefined" ? null : document;
  const win = options.win !== undefined ? options.win : typeof window === "undefined" ? null : window;
  let last = localDay(now());
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let stopped = false;
  const check = () => {
    if (stopped) return;
    clearTimeout(timer);
    const at = now();
    const day = localDay(at);
    timer = setTimeout(check, Math.min(msToNextDay(at) + AFTER_MIDNIGHT_MS, MAX_WAIT_MS));
    if (day === last) return;
    last = day;
    onChange(day);
  };
  const onVisible = () => {
    if (!doc?.visibilityState || doc.visibilityState === "visible") check();
  };
  timer = setTimeout(check, Math.min(msToNextDay(now()) + AFTER_MIDNIGHT_MS, MAX_WAIT_MS));
  doc?.addEventListener("visibilitychange", onVisible);
  win?.addEventListener("focus", check);
  win?.addEventListener("pageshow", check);
  return () => {
    stopped = true;
    clearTimeout(timer);
    doc?.removeEventListener("visibilitychange", onVisible);
    win?.removeEventListener("focus", check);
    win?.removeEventListener("pageshow", check);
  };
}
