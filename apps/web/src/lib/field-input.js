// Reading what someone typed into a field's input (ADR-0034). Pure, so it is tested without a browser.
// Text that is not a value of the field's type is "invalid", never "empty": an editor must not erase a value because
// the browser could not parse what was typed.

import { readDuration } from "./duration.js";

const NUMBER_TYPES = new Set(["number", "percent", "currency", "timecode"]);

/**
 * @typedef {{ ok: true, value: unknown } | { ok: false }} ParsedInput
 */

/**
 * @param {string} type the field type
 * @param {string} text the input's value
 * @param {{ badInput?: boolean }} [state] `badInput` from the input's validity: a number input reports "" for text it
 *   cannot parse, so only this tells it apart from an emptied input
 * @returns {ParsedInput} the value to store (empty is null), or not ok
 */
export function parseFieldText(type, text, state = {}) {
  if (state.badInput) return { ok: false };
  const trimmed = text.trim();
  if (type === "tags") {
    return {
      ok: true,
      value: trimmed
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    };
  }
  if (trimmed === "") return { ok: true, value: null };
  if (type === "duration") {
    // "1h 30m", "90m", "1:30:00"; a plain number is minutes (lib/duration.js).
    const seconds = readDuration(trimmed);
    return seconds === null ? { ok: false } : { ok: true, value: seconds };
  }
  if (NUMBER_TYPES.has(type)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
  }
  if (type === "datetime") {
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? { ok: false } : { ok: true, value: d.toISOString() };
  }
  return { ok: true, value: text };
}
