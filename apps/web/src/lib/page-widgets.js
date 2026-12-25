// The widgets of ADR-0103 slice 4, the web client's pure part: whether a web page may be framed and what to say when
// not, the record fields a web page's address needs, which file a strip's tile opens in review, the fields a record's
// fields widget shows, and the activity widget's filter as the editor holds it.

import { embedTokens, fillEmbedUrl, hostAllowed, isFieldToken } from "/shared/embed.ts";
import { ACTIVITY_SHOW } from "/shared/widgets.ts";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ type: string, id: number }} RecordRef
 * @typedef {{ type: string, id: number, fields?: Record<string, unknown> }} FilledRecord
 * @typedef {{ kind: "frame", url: string, host: string }
 *   | { kind: "missing", token: string }
 *   | { kind: "host", url: string, host: string }
 *   | { kind: "self", url: string }} WebFrame
 *   What a web page widget shows: the frame; a token the page has no value for; a host not on the allow-list (the
 *   address is still offered as a link); Coreline's own address, which is never framed (a sandbox with scripts and the
 *   same origin would not hold it).
 */

/**
 * What a web page widget shows for its address template on this page.
 * @param {string} template
 * @param {{ record?: FilledRecord | null, project?: number | null, selection?: FilledRecord | null }} values
 * @param {readonly string[]} hosts the studio's allow-list (`ui.embedHosts`)
 * @param {string} origin this page's origin (`location.origin`)
 * @returns {WebFrame}
 */
export function webFrame(template, values, hosts, origin) {
  const filled = fillEmbedUrl(template, values);
  if (!filled.ok) return { kind: "missing", token: `{${filled.missing.scope}.${filled.missing.key}}` };
  const u = new URL(filled.url);
  if (u.origin === origin) return { kind: "self", url: filled.url };
  if (!hostAllowed(filled.url, hosts)) return { kind: "host", url: filled.url, host: u.host };
  return { kind: "frame", url: filled.url, host: u.host };
}

/**
 * The field keys a template reads from the page's record and from the selected record (`{record.code}`), which the
 * page reads before it fills the address.
 * @param {string} template
 * @returns {{ record: string[], selection: string[] }}
 */
export function webFieldKeys(template) {
  const tokens = embedTokens(template).filter(isFieldToken);
  return { record: tokens.filter((t) => t.scope === "record").map((t) => t.key), selection: tokens.filter((t) => t.scope === "selection").map((t) => t.key) };
}

/**
 * The file field a strip's tile opens in the review screen: the one whose file the thumbnail shows, else the first
 * file or image field with a file; null when the record has none (the tile opens the record's page).
 * @param {{ fields: { key: string, type: string }[] }} type
 * @param {{ fields: Record<string, unknown> }} record
 * @param {number | null | undefined} file the thumbnail's file id
 * @returns {string | null}
 */
export function reviewField(type, record, file) {
  const files = type.fields.filter((f) => (f.type === "file" || f.type === "image") && record.fields[f.key] && typeof record.fields[f.key] === "object");
  const idOf = (/** @type {Field | { key: string }} */ f) => /** @type {{ id?: unknown }} */ (record.fields[f.key]).id;
  return (files.find((f) => file !== null && file !== undefined && idOf(f) === file) ?? files[0])?.key ?? null;
}

/**
 * The review screen of a record's file field.
 * @param {RecordRef} ref
 * @param {string} field
 */
export function reviewPath(ref, field) {
  return `/review/${encodeURIComponent(ref.type)}/${ref.id}/${encodeURIComponent(field)}`;
}

/**
 * The fields a record's fields widget shows, in its order: those of the type this reader has (the server already left
 * out hidden ones), switched on.
 * @param {{ fields: Field[] }} type
 * @param {unknown} keys the widget's `options.fields`
 * @returns {Field[]}
 */
export function shownFields(type, keys) {
  if (!Array.isArray(keys)) return [];
  return keys.map((k) => type.fields.find((f) => f.key === k)).filter(/** @returns {f is Field} */ (f) => f !== undefined && f.enabled !== false);
}

/**
 * The fields a record's fields widget may offer: the type's own fields that are switched on, the id and other
 * built-in bookkeeping fields last.
 * @param {{ fields: Field[] }} type
 * @returns {Field[]}
 */
export function fieldChoices(type) {
  const on = type.fields.filter((f) => f.enabled !== false);
  return [...on.filter((f) => !f.builtin), ...on.filter((f) => f.builtin)];
}

/** Kinds of events an activity widget shows, in order. */
export const ACTIVITY_KINDS = ACTIVITY_SHOW;

/**
 * The kinds an activity widget shows as the editor holds them: every kind when `show` is not set.
 * @param {unknown} show the stored `body.show`
 * @returns {string[]}
 */
export function kindsOf(show) {
  if (typeof show !== "string" || !show) return [...ACTIVITY_KINDS];
  const set = new Set(show.split(","));
  return ACTIVITY_KINDS.filter((k) => set.has(k));
}

/**
 * The stored `show` for kinds chosen: none when every kind (or none, which would show nothing) is chosen.
 * @param {string[]} kinds
 * @returns {string | undefined}
 */
export function showOf(kinds) {
  const list = ACTIVITY_KINDS.filter((k) => kinds.includes(k));
  return list.length === 0 || list.length === ACTIVITY_KINDS.length ? undefined : list.join(",");
}

/**
 * The types whose changes refresh an activity widget: its own types when it is narrowed to some, else every project
 * type the reader may see (as the overview's feed). The server cut the widget's types to those the reader may see.
 * @param {{ body: Record<string, unknown> }} w
 * @param {string[]} all
 * @returns {string[]}
 */
export function activityTypes(w, all) {
  return Array.isArray(w.body.types) && w.body.types.length ? /** @type {string[]} */ (w.body.types.filter((t) => typeof t === "string")) : all;
}
