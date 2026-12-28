// The project configuration screen (ADR-0051) without the DOM: which entries (programs, roots, keys, templates) a scope
// shows and where each comes from, the edit forms' text to and from an entry, the document a save sends, sample values
// for template previews, and what differs between two studio versions, the tokens a template can insert and the
// templates a change touches (ADR-0108). No i18n: problems are codes.

import { PATH_FIELD_TYPES } from "/shared/paths/config.ts";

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
/** Root, key, and template fields, in the order the screen names them (ADR-0016). */
export const ROOT_FIELDS = OSES;
export const KEY_FIELDS = /** @type {const} */ (["type", "pad", "pattern", "choices", "default", "placeholder"]);
export const TEMPLATE_FIELDS = /** @type {const} */ (["path", "root", "kind", "publishType", "description"]);
/** Sections compared between studio versions, in screen order; `publish` is compared as a whole. */
export const DIFF_SECTIONS = /** @type {const} */ (["roots", "keys", "templates", "software"]);
export const SOFTWARE_KEY = /^[a-z][a-z0-9_]{0,39}$/;
/** Names of roots and templates; keys follow SOFTWARE_KEY's shorter rule. */
export const ENTRY_NAME = /^[a-z][a-z0-9_]{0,59}$/;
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
 * @param {Record<string, unknown>} own
 * @param {Record<string, unknown>} studio
 * @param {readonly string[]} [fields] the entry's fields; a software entry's by default
 * @returns {string[]}
 */
export function changedFields(own, studio, fields = SOFTWARE_FIELDS) {
  return fields.filter((f) => stable(own[f]) !== stable(studio[f]));
}

/**
 * @template T
 * @typedef {{ key: string, entry: T | null, studio: T | null, source: Source, changed: string[] }} Row
 */

/**
 * The entries of one section of a scope, studio entries first in the studio's order, then the ones only the project
 * adds. Overrides replace whole entries (ADR-0016), so `changed` names the fields that differ.
 * @template {object} T
 * @param {Record<string, T> | undefined} studio the studio document's section (for a pinned project, the version it
 *   builds on)
 * @param {Record<string, T | null> | undefined | null} override the project's changes to it; null for the studio scope
 * @param {readonly string[]} fields
 * @returns {Row<T>[]}
 */
export function sectionRows(studio, override, fields) {
  const base = studio ?? {};
  if (override === null) return Object.entries(base).map(([key, entry]) => ({ key, entry, studio: entry, source: /** @type {Source} */ ("studio"), changed: [] }));
  const own = override ?? {};
  /** @type {Row<T>[]} */
  const rows = Object.entries(base).map(([key, entry]) => {
    if (!(key in own) || own[key] === undefined) return { key, entry, studio: entry, source: /** @type {Source} */ ("studio"), changed: [] };
    const mine = own[key];
    if (mine === null) return { key, entry: null, studio: entry, source: /** @type {Source} */ ("removed"), changed: [] };
    return { key, entry: mine, studio: entry, source: /** @type {Source} */ ("changed"), changed: changedFields(/** @type {any} */ (mine), /** @type {any} */ (entry), fields) };
  });
  for (const [key, entry] of Object.entries(own)) if (entry && !(key in base)) rows.push({ key, entry, studio: null, source: "added", changed: [] });
  return rows;
}

/**
 * The programs of a scope (see `sectionRows`).
 * @param {Record<string, Software> | undefined} studio
 * @param {Record<string, Software | null> | undefined | null} override
 * @returns {SoftwareRow[]}
 */
export function softwareRows(studio, override) {
  return sectionRows(studio, override, SOFTWARE_FIELDS);
}

/**
 * The publish settings of a scope as one row: a project inherits them (`undefined`), replaces them, or removes them
 * (`null`).
 * @param {{ entityType: string } | undefined} studio
 * @param {{ entityType: string } | null | undefined} override
 * @param {boolean} inProject
 * @returns {Row<{ entityType: string }> | null} null when neither scope has publish settings
 */
export function publishRow(studio, override, inProject) {
  if (!inProject || override === undefined) return studio ? { key: "publish", entry: studio, studio, source: "studio", changed: [] } : null;
  if (override === null) return studio ? { key: "publish", entry: null, studio, source: "removed", changed: [] } : null;
  if (!studio) return { key: "publish", entry: override, studio: null, source: "added", changed: [] };
  return { key: "publish", entry: override, studio, source: "changed", changed: changedFields(override, studio, ["entityType"]) };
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
 * A document with one section replaced. An empty section is left out unless `keepEmpty` (the studio document always
 * has roots, keys, and templates); `undefined` takes the section out (a project's publish settings back to the studio's).
 * @template {object} D
 * @param {D} doc
 * @param {string} section
 * @param {unknown} value
 * @param {boolean} [keepEmpty]
 * @returns {D}
 */
export function withSection(doc, section, value, keepEmpty = false) {
  const rest = /** @type {Record<string, unknown>} */ ({ ...doc });
  delete rest[section];
  const empty = value === undefined || (value !== null && typeof value === "object" && !keepEmpty && Object.keys(value).length === 0);
  return /** @type {D} */ (empty ? rest : { ...rest, [section]: value });
}

/**
 * A document with a new software section; an empty section is left out.
 * @template {object} D
 * @param {D} doc
 * @param {Record<string, unknown>} software
 * @returns {D}
 */
export function withSoftware(doc, software) {
  return withSection(doc, "software", software);
}

/**
 * A project override pinned to a studio version, or following the latest one (`null`).
 * @template {{ base?: number | null }} D
 * @param {D} override
 * @param {number | null} version
 * @returns {D}
 */
export function withBase(override, version) {
  return withSection(override, "base", version === null ? undefined : version);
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

/**
 * @typedef {{ section: string, added: string[], removed: string[], changed: string[] }} SectionDiff
 */

/**
 * What changes from one configuration to another, per section: entries added, removed, and changed (by content, not
 * key order). Sections without differences are left out; `publish` is one entry named "publish".
 * @param {Record<string, any> | null | undefined} from
 * @param {Record<string, any> | null | undefined} to
 * @returns {SectionDiff[]}
 */
export function configDiff(from, to) {
  /** @type {SectionDiff[]} */
  const out = [];
  /** @param {string} section @param {Record<string, unknown>} a @param {Record<string, unknown>} b */
  const compare = (section, a, b) => {
    const added = Object.keys(b).filter((k) => !(k in a));
    const removed = Object.keys(a).filter((k) => !(k in b));
    const changed = Object.keys(b).filter((k) => k in a && stable(a[k]) !== stable(b[k]));
    if (added.length || removed.length || changed.length) out.push({ section, added, removed, changed });
  };
  for (const s of DIFF_SECTIONS) compare(s, from?.[s] ?? {}, to?.[s] ?? {});
  const pub = (/** @type {any} */ c) => (c?.publish ? { publish: c.publish } : {});
  compare("publish", pub(from), pub(to));
  return out;
}

const TOKEN_RE = /\{([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?)(?::(?:upper|lower))?\}/g;

/**
 * Values that make every template of a configuration buildable, for previews: a record's fields read as
 * "type_field" (ids as 1), whole-number keys as 1, text keys as their default, first choice, or own name. Frame keys
 * stay empty, so they show their placeholder. `real` values (for example a project's own fields) win.
 * @param {{ keys?: Record<string, { type: string, default?: string, choices?: readonly string[] }>,
 *   templates?: Record<string, { path: string }> }} config
 * @param {Record<string, string | number | null>} [real]
 * @returns {Record<string, string | number>}
 */
export function sampleValues(config, real = {}) {
  /** @type {Record<string, string | number>} */
  const out = {};
  for (const def of Object.values(config.templates ?? {})) {
    for (const m of String(def?.path ?? "").matchAll(TOKEN_RE)) {
      const token = /** @type {string} */ (m[1]);
      if (token in out) continue;
      const dot = token.indexOf(".");
      if (dot > 0) {
        const field = token.slice(dot + 1);
        out[token] = field === "id" ? 1 : `${token.slice(0, dot)}_${field}`;
        continue;
      }
      const key = config.keys?.[token];
      if (key?.type === "int") out[token] = 1;
      else if (key?.type === "str") out[token] = key.default ?? key.choices?.[0] ?? token;
    }
  }
  for (const [k, v] of Object.entries(real)) if (v !== null && v !== undefined && v !== "") out[k] = v;
  return out;
}

/**
 * Values for previewing templates on one record: the sample values, with the project's own fields and then the
 * record's resolved values (`POST /api/paths/resolve`, its context and free keys) on top. Empty values do not
 * replace a sample, so a template still shows where the record has a gap.
 * @param {Parameters<typeof sampleValues>[0]} config
 * @param {Record<string, string | number | null>} real
 * @param {Record<string, string | number | null> | null} record
 * @returns {Record<string, string | number>}
 */
export function previewValues(config, real, record) {
  const out = sampleValues(config, real);
  for (const [k, v] of Object.entries(record ?? {})) if (v !== null && v !== undefined && v !== "") out[k] = v;
  return out;
}

/**
 * Entity types an administrator can pick a record of for a template preview: those of a project that search can find
 * (a display field), and the project itself; from the schema, never a fixed list (rule 1). Types switched off for the
 * project are left out. Sorted by label.
 * @param {{ entityTypes: Array<{ key: string, label: string, projectScoped: boolean, searchable: boolean,
 *   displayField: string | null, enabled?: boolean }> }} schema
 * @param {string} projectType the project entity type's key
 * @returns {{ key: string, label: string }[]}
 */
export function previewTypes(schema, projectType) {
  return schema.entityTypes
    .filter((t) => (t.projectScoped || t.key === projectType) && t.searchable && t.displayField && t.enabled !== false)
    .map((t) => ({ key: t.key, label: t.label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Problems a change brings: the ones in `after` that were not in `before`, so an editor is not blamed for problems the
 * configuration already had. Problems are the shared validator's (`configProblems`), compared by their English text.
 * @template {string | { message: string }} P
 * @param {P[]} before
 * @param {P[]} after
 * @returns {P[]}
 */
export function newProblems(before, after) {
  const id = (/** @type {P} */ p) => (typeof p === "string" ? p : p.message);
  const had = new Set(before.map(id));
  return after.filter((p) => !had.has(id(p)));
}

/** Parameters of a validator problem that name an operating system, shown with the system's name. */
/** @type {Record<Os, string>} */
const OS_KEYS = { windows: "config.osWindows", mac: "config.osMac", linux: "config.osLinux" };
const OS_PARAMS = ["os", "system"];

/**
 * The translation of a validator problem (packages/shared/src/paths/problems.ts): the key `configProblem.<code>` and
 * its parameters; a parameter naming a known system gets its key in `osKeys` (`config.osWindows`, ...).
 * @param {{ code: string, params: Record<string, string> }} p
 * @returns {{ key: string, params: Record<string, string>, osKeys: Record<string, string> }}
 */
export function problemKey(p) {
  /** @type {Record<string, string>} */
  const osKeys = {};
  for (const name of OS_PARAMS) {
    const v = p.params[name];
    if (v && v in OS_KEYS) osKeys[name] = OS_KEYS[/** @type {Os} */ (v)];
  }
  return { key: `configProblem.${p.code}`, params: p.params, osKeys };
}

/**
 * @typedef {{ windows?: string, mac?: string, linux?: string }} Root
 * @typedef {{ type: string, pad?: number, pattern?: string, choices?: string[], default?: string, placeholder?: string }} Key
 * @typedef {{ path: string, root: string, kind?: string, publishType?: string, description?: string }} Template
 * @typedef {{ type: string, pad: string, pattern: string, choices: string, default: string, placeholder: string }} KeyForm
 */

/**
 * A root from its form: one path per system, empty ones left out.
 * @param {Record<"windows" | "mac" | "linux", string>} form
 * @returns {Root}
 */
export function rootOf(form) {
  /** @type {Root} */
  const out = {};
  for (const os of OSES) if (form[os]?.trim()) out[os] = form[os].trim();
  return out;
}

/**
 * The form's text for a key.
 * @param {Key | null | undefined} key
 * @returns {KeyForm}
 */
export function keyFormOf(key) {
  return {
    type: key?.type ?? "str",
    pad: key?.pad === undefined ? "" : String(key.pad),
    pattern: key?.pattern ?? "",
    choices: (key?.choices ?? []).join(", "),
    default: key?.default ?? "",
    placeholder: key?.placeholder ?? "",
  };
}

/**
 * A key from its form, with only the fields its type uses (ADR-0016): int has pad; str has pattern, choices, and
 * default; frame has pad and placeholder.
 * @param {KeyForm} form
 * @returns {{ entry: Key, problem: null } | { entry: null, problem: { code: "badPad", value: string } }}
 */
export function keyOf(form) {
  /** @type {Key} */
  const entry = { type: form.type };
  if (form.type === "int" || form.type === "frame") {
    const pad = form.pad.trim();
    if (pad) {
      const n = Number(pad);
      if (!Number.isInteger(n) || n < 1 || n > 10) return { entry: null, problem: { code: "badPad", value: pad } };
      entry.pad = n;
    }
  }
  if (form.type === "str") {
    if (form.pattern.trim()) entry.pattern = form.pattern.trim();
    const choices = form.choices
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    if (choices.length) entry.choices = [...new Set(choices)];
    if (form.default.trim()) entry.default = form.default.trim();
  }
  if (form.type === "frame" && (form.placeholder === "hash" || form.placeholder === "printf")) entry.placeholder = form.placeholder;
  return { entry, problem: null };
}

/**
 * A template from its form; empty optional fields are left out. A "file" kind is written only when the entry had it,
 * since file is the default.
 * @param {{ path: string, root: string, kind: string, publishType: string, description: string }} form
 * @param {Template | null} [before]
 * @returns {Template}
 */
export function templateOf(form, before = null) {
  /** @type {Template} */
  const out = { path: form.path.trim(), root: form.root };
  if (form.kind === "folder" || (form.kind === "file" && before?.kind === "file")) out.kind = form.kind;
  if (form.publishType.trim()) out.publishType = form.publishType.trim();
  if (form.description.trim()) out.description = form.description.trim();
  return out;
}

// ------------------------------------------------------------------------------------------ editor help (ADR-0108)

/**
 * The web schema in the shared validator's shape (`{ [type]: { key, fields: [{ key, type }] } }`), so dialogs check
 * template fields and the publish type while typing, as the server does on save.
 * @param {{ entityTypes: Array<{ key: string, fields: Array<{ key: string, type: string }> }> }} schema
 * @returns {Record<string, { key: string, fields: Array<{ key: string, type: string }> }>}
 */
export function pathSchema(schema) {
  /** @type {Record<string, { key: string, fields: Array<{ key: string, type: string }> }>} */
  const out = {};
  for (const et of schema.entityTypes) out[et.key] = { key: et.key, fields: et.fields.map((f) => ({ key: f.key, type: f.type })) };
  return out;
}

const REF_RE = /^@([a-z][a-z0-9_]{0,59})(?=\/|$)/;

/**
 * The template a template's path builds on with `@other/...`, or null.
 * @param {string | undefined} path
 */
export function referenceOf(path) {
  return REF_RE.exec(String(path ?? ""))?.[1] ?? null;
}

/**
 * Templates that build on `key` through `@` references, directly or through others (not `key` itself).
 * @param {Record<string, { path: string } | null | undefined>} templates
 * @param {string} key
 * @returns {string[]}
 */
export function dependentTemplates(templates, key) {
  const out = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, def] of Object.entries(templates)) {
      if (name === key || out.has(name) || !def) continue;
      const ref = referenceOf(def.path);
      if (ref === key || (ref && out.has(ref))) {
        out.add(name);
        grew = true;
      }
    }
  }
  return [...out].sort();
}

/**
 * What a template can insert while it is edited (ADR-0108): free keys, the fields of each entity type that can be in a
 * path (from the schema, rule 1; `id` always; computed fields and types or fields switched off for the project left
 * out), and `@` references to templates of the same root that would not loop back to the edited one.
 * @param {{ keys?: Record<string, { type: string } | null>, templates?: Record<string, { path: string, root: string } | null> }} config
 * @param {{ entityTypes: Array<{ key: string, label: string, enabled?: boolean,
 *   fields: Array<{ key: string, label: string, type: string, computed?: boolean, enabled?: boolean }> }> }} schema
 * @param {{ editing?: string | null, root?: string }} [options] the edited template's key (null for a new one) and root
 * @returns {{ keys: { token: string, name: string, type: string }[],
 *   types: { key: string, label: string, fields: { token: string, label: string, type: string }[] }[],
 *   templates: { token: string, name: string }[] }}
 */
export function templateTokens(config, schema, { editing = null, root } = {}) {
  const keys = Object.entries(config.keys ?? {})
    .filter(([, def]) => def)
    .map(([name, def]) => ({ token: `{${name}}`, name, type: /** @type {{ type: string }} */ (def).type }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const types = schema.entityTypes
    .filter((et) => et.enabled !== false)
    .map((et) => ({
      key: et.key,
      label: et.label,
      fields: [
        { token: `{${et.key}.id}`, label: "", type: "id" },
        ...et.fields
          .filter((f) => PATH_FIELD_TYPES.has(f.type) && !f.computed && f.enabled !== false && f.key !== "id")
          .map((f) => ({ token: `{${et.key}.${f.key}}`, label: f.label, type: f.type }))
          .sort((a, b) => a.label.localeCompare(b.label)),
      ],
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const all = config.templates ?? {};
  const loops = new Set(editing ? [editing, ...dependentTemplates(all, editing)] : []);
  const templates = Object.entries(all)
    .filter(([name, def]) => def && !loops.has(name) && (root === undefined || def.root === root))
    .map(([name]) => ({ token: `@${name}/`, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { keys, types, templates };
}

/**
 * A path with a token inserted: a `{token}` at the cursor (replacing the selection); an `@other/` reference at the
 * start, replacing the reference already there. Returns the new text and where the cursor goes.
 * @param {string} path
 * @param {number} start
 * @param {number} end
 * @param {string} token
 * @returns {{ value: string, caret: number }}
 */
export function insertToken(path, start, end, token) {
  if (token.startsWith("@")) {
    const ref = REF_RE.exec(path);
    const rest = ref ? path.slice(ref[0].length).replace(/^\//, "") : path.replace(/^\//, "");
    return { value: token + rest, caret: token.length };
  }
  const a = Math.max(0, Math.min(start, path.length));
  const b = Math.max(a, Math.min(end, path.length));
  return { value: path.slice(0, a) + token + path.slice(b), caret: a + token.length };
}

const PATH_TOKEN_RE = /\{([a-z][a-z0-9_]*)(?::(?:upper|lower))?\}/g;

/**
 * The templates a change touches (ADR-0108): a template with every template built on it; a root's templates; the
 * templates whose path, with references inlined, uses a key. Read from the configuration before the change.
 * @param {{ templates?: Record<string, { path: string, root: string } | null> }} config
 * @param {{ template: string } | { root: string } | { key: string }} change
 * @returns {string[]}
 */
export function touchedTemplates(config, change) {
  const all = config.templates ?? {};
  if ("template" in change) return [change.template, ...dependentTemplates(all, change.template)];
  if ("root" in change)
    return Object.entries(all)
      .filter(([, def]) => def?.root === change.root)
      .map(([name]) => name)
      .sort();
  /** @type {(name: string, seen: string[]) => boolean} */
  const usesKey = (name, seen) => {
    const def = all[name];
    if (!def || seen.includes(name)) return false;
    for (const m of String(def.path).matchAll(PATH_TOKEN_RE)) if (m[1] === change.key) return true;
    const ref = referenceOf(def.path);
    return ref ? usesKey(ref, [...seen, name]) : false;
  };
  return Object.keys(all)
    .filter((name) => usesKey(name, []))
    .sort();
}

/**
 * How many publishes were made with the touched templates, from the publish counts per template (group counts).
 * @param {Record<string, number> | null} counts null when unknown
 * @param {string[]} templates
 * @returns {{ count: number, templates: string[] }} the total and the templates that have publishes
 */
export function publishUse(counts, templates) {
  if (!counts) return { count: 0, templates: [] };
  const used = templates.filter((name) => (counts[name] ?? 0) > 0);
  return { count: used.reduce((n, name) => n + (counts[name] ?? 0), 0), templates: used };
}

/**
 * Whether a template edit changes paths (its path or root); a new description or publish type does not.
 * @param {{ path: string, root: string } | null | undefined} before
 * @param {{ path: string, root: string } | null | undefined} after null or undefined: removed
 */
export function changesPaths(before, after) {
  if (!before) return false;
  return !after || before.path !== after.path || before.root !== after.root;
}
