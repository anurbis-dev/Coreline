// The project configuration screen (ADR-0051) without the DOM: which programs a scope shows and where each comes from,
// the edit form's text to and from a software entry, and the document a save sends. No i18n: problems are codes.

/**
 * @typedef {"windows" | "mac" | "linux"} Os
 * @typedef {{ label?: string, versions?: string[], args?: string[], env?: Record<string, string>,
 *   paths?: Partial<Record<Os, string[]>>, icon?: string, plugins?: string[] }} Software
 *   one `software.<key>` entry of the pipeline configuration (ADR-0018)
 * @typedef {"studio" | "changed" | "added" | "removed"} Source
 *   studio: the studio default as is; changed: the project has its own entry for a studio program; added: a program
 *   only this project uses; removed: a studio program this project does not use
 * @typedef {{ key: string, entry: Software | null, studio: Software | null, source: Source, changed: string[] }} SoftwareRow
 * @typedef {{ label: string, versions: string, args: string, env: string, windows: string, mac: string, linux: string,
 *   plugins: string[], defaultPlugins: string[] }} SoftwareForm
 */

export const OSES = /** @type {const} */ (["windows", "mac", "linux"]);
/** The fields of an entry a project can change, in the order the screen names them. */
export const SOFTWARE_FIELDS = /** @type {const} */ (["label", "versions", "plugins", "env", "args", "paths", "icon"]);
export const SOFTWARE_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * JSON with object keys sorted, so two entries compare equal whatever order their keys were written in.
 * @param {unknown} value
 * @returns {string}
 */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const o = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The fields where a project's entry differs from the studio's.
 * @param {Software} own
 * @param {Software} studio
 * @returns {string[]}
 */
export function changedFields(own, studio) {
  return SOFTWARE_FIELDS.filter((f) => stable(own[f]) !== stable(studio[f]));
}

/**
 * The programs of a scope, studio programs first in the studio's order, then the ones only the project adds.
 * @param {Record<string, Software> | undefined} studio the studio document's software (for a pinned project, the
 *   version it builds on)
 * @param {Record<string, Software | null> | undefined | null} override the project's software changes; null for the
 *   studio scope
 * @returns {SoftwareRow[]}
 */
export function softwareRows(studio, override) {
  const base = studio ?? {};
  if (override === null) return Object.entries(base).map(([key, entry]) => ({ key, entry, studio: entry, source: "studio", changed: [] }));
  const own = override ?? {};
  /** @type {SoftwareRow[]} */
  const rows = Object.entries(base).map(([key, entry]) => {
    if (!(key in own) || own[key] === undefined) return { key, entry, studio: entry, source: "studio", changed: [] };
    const mine = own[key];
    if (mine === null) return { key, entry: null, studio: entry, source: "removed", changed: [] };
    return { key, entry: mine, studio: entry, source: "changed", changed: changedFields(mine, entry) };
  });
  for (const [key, entry] of Object.entries(own)) if (entry && !(key in base)) rows.push({ key, entry, studio: null, source: "added", changed: [] });
  return rows;
}

/**
 * The software section with one entry set; `undefined` takes the key out (for a project: back to the studio default),
 * `null` removes a studio program from a project.
 * @template T
 * @param {Record<string, T> | undefined} software
 * @param {string} key
 * @param {T | undefined} value
 * @returns {Record<string, T>}
 */
export function withEntry(software, key, value) {
  const out = { ...(software ?? {}) };
  if (value === undefined) delete out[key];
  else out[key] = value;
  return out;
}

/**
 * A document with a new software section; an empty section is left out.
 * @template {{ software?: unknown }} D
 * @param {D} doc
 * @param {Record<string, unknown>} software
 * @returns {D}
 */
export function withSoftware(doc, software) {
  const { software: _old, ...rest } = doc;
  return /** @type {D} */ (Object.keys(software).length ? { ...rest, software } : rest);
}

/** @param {string} text */
const lines = (text) =>
  text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * The form's text for an entry. `defaultPlugins` is what a missing `plugins` means for this program.
 * @param {Software | null | undefined} entry
 * @param {string[]} defaultPlugins
 * @returns {SoftwareForm}
 */
export function formOf(entry, defaultPlugins) {
  const e = entry ?? {};
  return {
    label: e.label ?? "",
    versions: (e.versions ?? []).join(", "),
    args: (e.args ?? []).join("\n"),
    env: Object.entries(e.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    windows: (e.paths?.windows ?? []).join("\n"),
    mac: (e.paths?.mac ?? []).join("\n"),
    linux: (e.paths?.linux ?? []).join("\n"),
    plugins: Array.isArray(e.plugins) ? [...e.plugins] : [...defaultPlugins],
    defaultPlugins,
  };
}

/**
 * The entry a form describes; empty fields are left out. Plugins equal to the program's default are left out too, so
 * the entry keeps following the default. `keep` carries fields the form does not edit (the icon).
 * @param {SoftwareForm} form
 * @param {Software} [keep]
 * @returns {{ entry: Software, problem: null } | { entry: null, problem: { code: "badEnv" | "badVersion", value: string } }}
 */
export function entryOf(form, keep = {}) {
  /** @type {Software} */
  const entry = {};
  if (form.label.trim()) entry.label = form.label.trim();
  const versions = form.versions
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const badVersion = versions.find((v) => !/^[0-9][0-9A-Za-z.]*$/.test(v));
  if (badVersion) return { entry: null, problem: { code: "badVersion", value: badVersion } };
  if (versions.length) entry.versions = versions;
  /** @type {Record<string, string>} */
  const env = {};
  for (const line of lines(form.env)) {
    const at = line.indexOf("=");
    const name = at > 0 ? line.slice(0, at).trim() : "";
    if (!ENV_NAME.test(name)) return { entry: null, problem: { code: "badEnv", value: line } };
    env[name] = line.slice(at + 1);
  }
  if (Object.keys(env).length) entry.env = env;
  const args = lines(form.args);
  if (args.length) entry.args = args;
  /** @type {Partial<Record<Os, string[]>>} */
  const paths = {};
  for (const os of OSES) {
    const list = lines(form[os]);
    if (list.length) paths[os] = list;
  }
  if (Object.keys(paths).length) entry.paths = paths;
  if (keep.icon) entry.icon = keep.icon;
  const plugins = [...new Set(form.plugins)];
  const same = plugins.length === form.defaultPlugins.length && plugins.every((p) => form.defaultPlugins.includes(p));
  if (!same) entry.plugins = plugins;
  return { entry, problem: null };
}
