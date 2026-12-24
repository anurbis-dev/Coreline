// Default values of fields in the admin panel (ADR-0030): the form's state and `settings.default`, both ways.
// The server checks and normalizes the default; this only turns inputs into the JSON it expects.

import { durationText, readDuration } from "./duration.js";

/**
 * How the admin panel asks for a default: "text", "number", "duration" (typed as "1h 30m", a plain number is
 * minutes, lib/duration.js), "checkbox" (none / on / off), "choice" (one key),
 * "multi" (several keys), "tags", "date" (none / today), "datetime" (none / now), "link" (none / me / a record);
 * null for types that take no default (file, image).
 * @typedef {"text" | "number" | "duration" | "checkbox" | "choice" | "multi" | "tags" | "date" | "datetime" | "link"} DefaultKind
 */

/**
 * The form's state: `mode` "none", "value" (a typed value in `value`), "today", "now", "me", "record" (`target` and
 * `id`), or "keep" (a stored default the form has no input for, such as a fixed date set from the CLI; kept as is).
 * @typedef {{ mode: "none" | "value" | "today" | "now" | "me" | "record" | "keep", value?: unknown, target?: string, id?: string }} DefaultForm
 */

/**
 * @param {string} type
 * @returns {DefaultKind | null}
 */
export function defaultKind(type) {
  switch (type) {
    case "text":
    case "longtext":
    case "url":
    case "email":
    case "color":
      return "text";
    case "number":
    case "percent":
    case "currency":
    case "timecode":
      return "number";
    case "duration":
      return "duration";
    case "checkbox":
      return "checkbox";
    case "enum":
    case "status":
      return "choice";
    case "multi_enum":
      return "multi";
    case "tags":
      return "tags";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    case "entity":
    case "multi_entity":
      return "link";
    default:
      return null;
  }
}

/** @param {unknown} v */
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** @param {unknown} v @returns {v is { type: string, id: number }} */
const isRef = (v) => isObject(v) && typeof (/** @type {any} */ (v).type) === "string" && Number.isInteger(/** @type {any} */ (v).id);

/**
 * The form's state for a stored default.
 * @param {string} type field type
 * @param {unknown} stored `settings.default`, undefined when none
 * @returns {DefaultForm}
 */
export function defaultToForm(type, stored) {
  const kind = defaultKind(type);
  if (stored === undefined || stored === null || kind === null) return { mode: "none" };
  for (const mode of /** @type {const} */ (["today", "now", "me"])) {
    if (isObject(stored) && /** @type {any} */ (stored)[mode] === true) return { mode };
  }
  switch (kind) {
    case "tags":
      return Array.isArray(stored) ? { mode: "value", value: stored.join(", ") } : { mode: "keep", value: stored };
    case "link": {
      const ref = Array.isArray(stored) && stored.length === 1 ? stored[0] : stored;
      return isRef(ref) ? { mode: "record", target: ref.type, id: String(ref.id) } : { mode: "keep", value: stored };
    }
    case "date":
    case "datetime":
      return { mode: "keep", value: stored };
    case "duration":
      return typeof stored === "number" ? { mode: "value", value: durationText(stored) } : { mode: "keep", value: stored };
    default:
      return { mode: "value", value: stored };
  }
}

/**
 * Whether the dialog's inputs can show a stored default. When they cannot (a hidden choice or status, a link to a
 * type the field no longer offers, several links), the dialog shows it as "keep", so saving other changes leaves it
 * as it is.
 * @param {string} type field type
 * @param {unknown} stored
 * @param {{ key: string, hidden?: boolean }[]} choices the field's choices or statuses
 * @param {string[]} targets the link targets offered
 */
export function defaultShown(type, stored, choices, targets) {
  const form = defaultToForm(type, stored);
  if (form.mode === "keep") return false;
  if (form.mode !== "value" && form.mode !== "record") return true;
  const offered = new Set(defaultChoices(choices).map((c) => c.key));
  switch (defaultKind(type)) {
    case "choice":
      return offered.has(String(form.value));
    case "multi":
      return Array.isArray(form.value) && form.value.every((k) => offered.has(k));
    case "link":
      return targets.includes(form.target ?? "");
    default:
      return true;
  }
}

/**
 * `settings.default` from the form: null for no default, or the key of a message for input that cannot be one.
 * @param {string} type field type
 * @param {DefaultForm} form
 * @returns {{ ok: true, value: unknown } | { ok: false, error: string }}
 */
export function formToDefault(type, form) {
  const kind = defaultKind(type);
  if (kind === null || form.mode === "none") return { ok: true, value: null };
  if (form.mode === "keep") return { ok: true, value: form.value ?? null };
  if (form.mode === "today" || form.mode === "now" || form.mode === "me") return { ok: true, value: { [form.mode]: true } };
  if (form.mode === "record") {
    const id = Number(form.id);
    if (!form.target || !Number.isInteger(id) || id <= 0) return { ok: false, error: "admin.defaultRecordInvalid" };
    const ref = { type: form.target, id };
    return { ok: true, value: type === "multi_entity" ? [ref] : ref };
  }
  const v = form.value;
  switch (kind) {
    case "text":
    case "choice":
      return { ok: true, value: typeof v === "string" && v !== "" ? v : null };
    case "number": {
      if (v === null || v === undefined || v === "") return { ok: true, value: null };
      const n = Number(v);
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: "admin.defaultNumberInvalid" };
    }
    case "duration": {
      if (v === null || v === undefined || String(v).trim() === "") return { ok: true, value: null };
      const seconds = readDuration(String(v));
      return seconds === null ? { ok: false, error: "admin.defaultDurationInvalid" } : { ok: true, value: seconds };
    }
    case "checkbox":
      return { ok: true, value: v === true || v === "true" };
    case "multi":
      return { ok: true, value: Array.isArray(v) && v.length ? v : null };
    case "tags": {
      const tags = String(v ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      return { ok: true, value: tags.length ? tags : null };
    }
    default:
      return { ok: true, value: null };
  }
}

/**
 * JSON with sorted object keys, so equal defaults compare equal.
 * @param {unknown} v
 * @returns {string}
 */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObject(v)) {
    const o = /** @type {Record<string, unknown>} */ (v);
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * Whether two defaults are the same (undefined and null both mean none).
 * @param {unknown} a
 * @param {unknown} b
 */
export function sameDefault(a, b) {
  return canonical(a) === canonical(b);
}

/**
 * The choices a default may be: the visible ones (the server refuses hidden choices).
 * @template {{ key: string, hidden?: boolean }} C
 * @param {C[]} choices
 * @returns {C[]}
 */
export function defaultChoices(choices) {
  return choices.filter((c) => c.key && !c.hidden);
}
