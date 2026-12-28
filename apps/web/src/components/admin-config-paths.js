// Admin panel, project configuration (ADR-0016, ADR-0051): storage roots, keys and path templates, publish settings,
// and a project's pinning to a studio version. Each section lists the entries of the shown scope with where they come
// from; dialogs check the edited configuration with the shared validator and preview paths with the shared template
// engine while the administrator types. Saves send the whole document with its version; only the edited entry changes.

import { configProblems, mergeConfig } from "/shared/paths/config.ts";
import { compileTemplate, formatTemplate } from "/shared/paths/template.ts";
import { t } from "../i18n/index.js";
import { api, ApiError } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { formatDateTime } from "../lib/format.js";
import { confirmAction, errorText, formRow, FormError, openForm } from "../lib/form.js";
import {
  changesPaths,
  configDiff,
  ENTRY_NAME,
  insertToken,
  pathSchema,
  publishUse,
  templateTokens,
  touchedTemplates,
  KEY_FIELDS,
  keyFormOf,
  keyOf,
  newProblems,
  problemKey,
  OSES,
  previewTypes,
  previewValues,
  publishRow,
  ROOT_FIELDS,
  rootOf,
  sampleValues,
  sectionRows,
  SOFTWARE_KEY,
  TEMPLATE_FIELDS,
  templateOf,
  withBase,
  withEntry,
  withSection,
} from "../lib/project-config.js";
import { loadSchema } from "../lib/schema.js";
import { button } from "./admin-schema.js";

/**
 * @typedef {import("../lib/project-config.js").Source} Source
 * @typedef {import("../lib/project-config.js").Root} Root
 * @typedef {import("../lib/project-config.js").Key} Key
 * @typedef {import("../lib/project-config.js").Template} Template
 * @typedef {import("../lib/project-config.js").SectionDiff} SectionDiff
 * @typedef {{ version: number, createdBy: number | null, createdByName: string | null, createdAt: string }} StudioVersion
 * @typedef {{ roots: Record<string, Root>, keys: Record<string, Key>, templates: Record<string, Template>,
 *   publish?: { entityType: string }, software?: Record<string, any> }} Config
 * @typedef {{
 *   project: number | null,
 *   name: string,
 *   version: number | null,
 *   doc: Record<string, any>,
 *   studio: Record<string, any>,
 *   studioVersion: number | null,
 *   latest: { version: number | null, config: Record<string, any> },
 *   pinned: boolean,
 *   effective: Config,
 *   real: Record<string, string | number | null>,
 *   history: StudioVersion[],
 *   schema: import("../lib/schema.js").Schema | null,
 *   pathSchema: Record<string, { key: string, fields: Array<{ key: string, type: string }> }> | undefined,
 *   publishCounts: Record<string, number> | null,
 * }} Scope
 *   One scope as shown: for the studio, `doc` is the studio document and `studio`/`effective` are the same; for a
 *   project, `doc` is its override, `studio` the studio version it builds on, and `effective` the two merged.
 *   `schema` (the project's, or the studio's) gives the tokens a template can insert and lets dialogs check fields
 *   while typing; `publishCounts` are the publishes per template (ADR-0108). Both are null when they cannot be read.
 */

/** @typedef {(done: Promise<boolean>) => void} After */

/** Sections the studio document always has, even when empty. */
const REQUIRED = new Set(["roots", "keys", "templates"]);

/** @type {Record<Source, string>} */
export const SOURCE_LABELS = { studio: "config.sourceStudio", changed: "config.sourceChanged", added: "config.sourceAdded", removed: "config.sourceRemoved" };

/** @type {Record<"windows" | "mac" | "linux", string>} */
const OS_NAMES = { windows: "config.osWindows", mac: "config.osMac", linux: "config.osLinux" };

/** @type {Record<string, string>} */
const FIELD_LABELS = {
  windows: "config.osWindows",
  mac: "config.osMac",
  linux: "config.osLinux",
  type: "config.keyType",
  pad: "config.keyPad",
  pattern: "config.keyPattern",
  choices: "config.keyChoices",
  default: "config.keyDefault",
  placeholder: "config.keyPlaceholder",
  path: "config.templatePath",
  root: "config.templateRoot",
  kind: "config.templateKind",
  publishType: "config.templatePublishType",
  description: "config.templateDescription",
  entityType: "config.publishType",
};

/** @type {Record<string, string>} */
const SECTION_LABELS = { roots: "config.roots", keys: "config.keys", templates: "config.templates", software: "config.software", publish: "config.publish" };

/**
 * Reads one scope again: the studio document, or a project's override with the studio version it builds on, the
 * latest studio version (for pinning), and the project's own field values (for previews).
 * @param {number | null} project
 * @param {string} name
 * @returns {Promise<Scope>}
 */
export async function loadScope(project, name) {
  /** @type {{ version: number | null, config: Record<string, any> }} */
  const latest = await api("GET", "/pipeline");
  // Help, not a gate: a schema or counts that cannot be read leave the screen working without them.
  const schema = loadSchema(project).catch(() => null);
  if (project === null) {
    const [s, counts] = await Promise.all([schema, publishCounts(latest.config, null)]);
    return { project, name, version: latest.version, doc: latest.config, studio: latest.config, studioVersion: latest.version, latest, pinned: false, effective: /** @type {Config} */ (latest.config), real: {}, history: [], ...helpOf(s, counts) };
  }
  /** @type {[{ version: number | null, override: Record<string, any> }, { versions: { studio: number | null }, pinned: boolean, config: Config }, { versions: StudioVersion[] }, { values?: Record<string, string | number | null> } | null]} */
  const [own, effective, history, resolved] = await Promise.all([
    api("GET", `/pipeline/projects/${project}`),
    api("GET", `/pipeline/projects/${project}/effective`),
    api("GET", "/pipeline/history"),
    // The project's own fields make previews concrete; a configuration that cannot resolve yet just uses samples.
    api("POST", "/paths/resolve", { type: "project", id: project, templates: [] }).catch(() => null),
  ]);
  const studioVersion = effective.versions.studio;
  const studio = studioVersion === null ? {} : studioVersion === latest.version ? latest.config : (await api("GET", `/pipeline?version=${studioVersion}`)).config;
  const [s, counts] = await Promise.all([schema, publishCounts(effective.config, project)]);
  return {
    project,
    name,
    version: own.version,
    doc: own.override,
    studio,
    studioVersion,
    latest,
    pinned: effective.pinned,
    effective: effective.config,
    real: resolved?.values ?? {},
    history: history.versions,
    ...helpOf(s, counts),
  };
}

/**
 * @param {import("../lib/schema.js").Schema | null} schema
 * @param {Record<string, number> | null} counts
 */
function helpOf(schema, counts) {
  return { schema, pathSchema: schema ? pathSchema(schema) : undefined, publishCounts: counts };
}

/**
 * Publishes per template, from group counts on the configuration's publish type (ADR-0108): a project's, or every
 * project's for the studio. Null when there is no publish type or the counts cannot be read.
 * @param {Record<string, any>} config
 * @param {number | null} project
 * @returns {Promise<Record<string, number> | null>}
 */
async function publishCounts(config, project) {
  const type = config?.publish?.entityType;
  if (typeof type !== "string") return null;
  try {
    /** @type {{ groups: Array<{ value: unknown, count: number }> }} */
    const r = await api("POST", "/group-counts", {
      type,
      field: "template",
      ...(project === null ? {} : { filter: { field: "project", op: "is", value: { type: PROJECT_TYPE, id: project } } }),
    });
    /** @type {Record<string, number>} */
    const out = {};
    for (const g of r.groups) if (typeof g.value === "string" && g.value) out[g.value] = g.count;
    return out;
  } catch {
    return null;
  }
}

/**
 * The warning a change gives when publishes were made with the templates it touches (ADR-0108), or null.
 * @param {Scope} scope
 * @param {string[]} templates the touched templates
 * @returns {string | null}
 */
function useWarning(scope, templates) {
  const use = publishUse(scope.publishCounts, templates);
  if (!use.count) return null;
  return t(scope.project === null ? "config.publishUseStudio" : "config.publishUseProject", { count: use.count, templates: use.templates.join(", ") });
}

/** @param {string | null} text */
function warningNode(text) {
  return text ? h("p", { class: "ct-config__warning", role: "note" }, text) : null;
}

/**
 * The document a scope would save with one section changed, and the configuration it would give.
 * @param {Scope} scope
 * @param {string} section
 * @param {unknown} value the whole new section (`undefined` drops it)
 * @returns {{ doc: Record<string, any>, config: Config }}
 */
function candidate(scope, section, value) {
  const doc = withSection(scope.doc, section, value, scope.project === null && REQUIRED.has(section));
  if (scope.project === null) return { doc, config: /** @type {Config} */ (doc) };
  return { doc, config: /** @type {Config} */ (mergeConfig(/** @type {any} */ ({ roots: {}, keys: {}, templates: {}, ...scope.studio }), doc)) };
}

/**
 * The section with one entry set: an entry, `null` (a project stops using a studio entry), or `undefined` (removed
 * from the studio; for a project, back to the studio default).
 * @param {Scope} scope
 * @param {string} section
 * @param {string} key
 * @param {unknown} value
 */
function sectionWith(scope, section, key, value) {
  return withEntry(scope.doc[section], key, scope.project === null && value === null ? undefined : value);
}

/**
 * Saves a whole document of the scope with its version. A stale version comes back as the 409 conflict and invalid
 * configurations with the validator's problems, both shown in the dialog.
 * @param {Scope} scope
 * @param {Record<string, any>} doc
 */
export async function saveDoc(scope, doc) {
  try {
    if (scope.project === null) await api("PUT", "/pipeline", { config: doc, expectedVersion: scope.version });
    else await api("PUT", `/pipeline/projects/${scope.project}`, { override: doc, expectedVersion: scope.version });
  } catch (e) {
    const issues = e instanceof ApiError ? e.details?.issues : null;
    const problems = e instanceof ApiError ? e.details?.problems : null;
    if (Array.isArray(issues) && issues.length) throw new FormError(`${errorText(e)} ${issues.map(problemText).join(" ")}`);
    if (Array.isArray(problems) && problems.length) throw new FormError(`${errorText(e)} ${problems.join("; ")}`);
    // Saved elsewhere meanwhile (another admin, the CLI): the list behind the dialog redraws from the realtime message,
    // so the way out is to close and edit the current version, not to retry this stale one.
    if (e instanceof ApiError && e.status === 409 && typeof e.details?.version === "number") throw new FormError(t("config.conflict", { version: e.details.version }));
    throw e;
  }
}

/**
 * Saves one entry of one section (see `sectionWith`).
 * @param {Scope} scope
 * @param {string} section
 * @param {string} key
 * @param {unknown} value
 */
export function saveEntry(scope, section, key, value) {
  return saveDoc(scope, candidate(scope, section, sectionWith(scope, section, key, value)).doc);
}

/**
 * The badge saying where a project's entry comes from; nothing in the studio scope.
 * @param {Scope} scope
 * @param {Source} source
 */
export function sourceBadge(scope, source) {
  return scope.project === null ? null : h("span", { class: source === "studio" ? "ct-badge" : "ct-badge ct-badge--on" }, t(SOURCE_LABELS[source]));
}

/**
 * The fields a project's entry changed, as a sentence.
 * @param {string[]} changed
 */
function changedText(changed) {
  return changed.length ? t("config.changedFields", { fields: changed.map((f) => (FIELD_LABELS[f] ? t(FIELD_LABELS[f]) : f)).join(", ") }) : t("config.sameAsStudio");
}

/**
 * Reset and remove buttons of one entry, as for programs: a project resets a changed or removed entry to the studio
 * default; removing a studio entry in a project writes `null`, an entry only the project has is just dropped.
 * @param {Scope} scope
 * @param {string} section
 * @param {{ key: string, entry: unknown, studio: unknown, source: Source }} row
 * @param {string} label
 * @param {After} after
 */
function resetRemove(scope, section, row, label, after) {
  const inProject = scope.project !== null;
  const touched = touchedTemplates(scope.effective, section === "roots" ? { root: row.key } : section === "keys" ? { key: row.key } : { template: row.key });
  const warn = (/** @type {string} */ text, /** @type {boolean} */ paths) => {
    const w = paths ? useWarning(scope, touched) : null;
    return w ? `${text} ${w}` : text;
  };
  const resetPaths = section === "templates" ? changesPaths(/** @type {any} */ (row.entry), /** @type {any} */ (row.studio)) : true;
  return [
    row.source === "changed" || row.source === "removed"
      ? button(t("config.reset"), () =>
          after(confirmAction(t("config.resetTitle", { name: label }), warn(t("config.resetEntryText"), row.source === "changed" && resetPaths), t("config.reset"), () => saveEntry(scope, section, row.key, undefined))),
        )
      : null,
    row.entry
      ? button(
          t("form.remove"),
          () =>
            after(
              confirmAction(t("config.removeTitle", { name: label }), warn(inProject ? t("config.removeEntryProject") : t("config.removeEntryStudio"), true), t("form.remove"), () =>
                saveEntry(scope, section, row.key, inProject && row.studio ? null : undefined),
              ),
            ),
          "ct-button--quiet",
        )
      : null,
  ];
}

/**
 * One list item: name, key, badges, detail lines, and actions.
 * @param {{ name: string, code?: string | null, badges?: (Node | null)[], details: (Node | string | null)[], actions: (Node | null)[] }} parts
 */
function item({ name, code, badges = [], details, actions }) {
  return h(
    "li",
    { class: "ct-list__item ct-admin__item" },
    h(
      "div",
      { class: "ct-admin__main" },
      h("span", { class: "ct-admin__name" }, name),
      code ? h("code", { class: "ct-muted" }, code) : null,
      badges,
      details.filter((d) => d !== null && d !== "").map((d) => h("span", { class: "ct-admin__choices ct-muted ct-config__detail" }, d)),
    ),
    h("div", { class: "ct-admin__actions" }, actions),
  );
}

/**
 * A section's heading with its add button, the empty text, and the list.
 * @param {string} title
 * @param {Node | null} add
 * @param {Node[]} items
 * @param {string} empty
 * @param {(Node | null)[]} [extra] lines between the heading and the list
 */
function section(title, add, items, empty, extra = []) {
  return h(
    "section",
    { class: "ct-config__section" },
    h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, title), add),
    extra,
    items.length ? h("ul", { class: "ct-list" }, items) : h("p", { class: "ct-muted" }, empty),
  );
}

/**
 * A text input for a dialog built from custom fields, so it can be watched while typing.
 * @param {string} id
 * @param {string} value
 * @param {{ placeholder?: string, code?: boolean, list?: string }} [options]
 */
function textInput(id, value, { placeholder, code, list } = {}) {
  const el = h("input", { class: code ? "ct-input ct-input--code" : "ct-input", id: `ct-form-${id}`, autocomplete: "off", spellcheck: code ? "false" : null, placeholder, list });
  el.value = value;
  return el;
}

/**
 * @param {string} id
 * @param {string} value
 * @param {{ value: string, label: string }[]} options
 */
function selectInput(id, value, options) {
  return h(
    "select",
    { class: "ct-input", id: `ct-form-${id}` },
    options.map((o) => h("option", { value: o.value, selected: o.value === value }, o.label)),
  );
}

/**
 * A dialog that checks the edit while the administrator types: `check` returns the problems the change brings and an
 * optional preview, shown under the fields; a submit with problems is refused before calling the server.
 * @param {{ title: string, submitLabel: string, fields: import("../lib/form.js").FormField[],
 *   check: (values: Record<string, any>) => { problems: string[], preview?: Node | null, warning?: string | null },
 *   submit: (values: Record<string, any>) => Promise<unknown> }} options
 */
function liveForm({ title, submitLabel, fields, check, submit }) {
  const report = h("div", { class: "ct-config__check", "aria-live": "polite" });
  const read = () => {
    /** @type {Record<string, any>} */
    const values = {};
    for (const f of fields) if (f.type === "custom") values[f.key] = f.read();
    return values;
  };
  const update = () => {
    const r = check(read());
    render(
      report,
      r.problems.length ? h("ul", { class: "ct-config__problems ct-form__error" }, r.problems.map((p) => h("li", {}, p))) : h("p", { class: "ct-muted" }, t("config.noProblems")),
      warningNode(r.warning ?? null),
      r.preview ?? null,
    );
    return r.problems;
  };
  for (const f of fields) if (f.type === "custom") for (const ev of ["input", "change"]) f.element.addEventListener(ev, update);
  update();
  return openForm({
    title,
    submitLabel,
    fields: [...fields, { key: "_check", label: t("config.check"), type: "custom", element: report, read: () => null }],
    submit: async (values) => {
      if (update().length) throw new FormError(t("config.fixProblems"));
      await submit(values);
    },
  });
}

/**
 * Every problem of a configuration, as the shared validator reports it, with the scope's schema when it was read, so
 * unknown types and fields show while typing (ADR-0108). The server checks again on save.
 * @param {Scope} scope
 * @param {Config} config
 */
function problemsOf(scope, config) {
  return configProblems(/** @type {any} */ (config), /** @type {any} */ (scope.pathSchema));
}

/**
 * A validator problem in the reader's language (the shared validator's codes, ADR-0051).
 * @param {{ code: string, params: Record<string, string> }} p
 */
function problemText(p) {
  const { key, params, osKeys } = problemKey(p);
  /** @type {Record<string, string>} */
  const shown = { ...params };
  for (const [name, osKey] of Object.entries(osKeys)) shown[name] = t(osKey);
  return t(key, shown);
}

/**
 * The name field of an add dialog, refused when it breaks the naming rule or is taken.
 * @param {string} value
 * @param {RegExp} rule
 * @param {Set<string>} used
 * @returns {string[]}
 */
function nameProblems(value, rule, used) {
  if (!value) return [t("config.nameNeeded")];
  if (!rule.test(value)) return [t("config.badKey")];
  if (used.has(value)) return [t("config.keyTaken", { key: value })];
  return [];
}

// ---------------------------------------------------------------------------------------------------------- roots

/**
 * @param {Scope} scope
 * @param {After} after
 */
export function rootsSection(scope, after) {
  const rows = sectionRows(/** @type {Record<string, Root> | undefined} */ (scope.studio.roots), scope.project === null ? null : scope.doc.roots, ROOT_FIELDS);
  const used = new Set(rows.map((r) => r.key));
  return section(
    t("config.roots"),
    button(t("config.addRoot"), () => after(editRoot(scope, null, used))),
    rows.map((row) => {
      const shown = row.entry ?? row.studio ?? {};
      return item({
        name: row.key,
        badges: [sourceBadge(scope, row.source)],
        details: [
          row.entry ? OSES.filter((os) => shown[os]).map((os) => t("config.osPath", { os: t(OS_NAMES[os]), path: /** @type {string} */ (shown[os]) })).join(" · ") : t("config.notUsedHere"),
          row.source === "changed" ? changedText(row.changed) : null,
        ],
        actions: [row.entry ? button(t("admin.edit"), () => after(editRoot(scope, row, used))) : null, ...resetRemove(scope, "roots", row, row.key, after)],
      });
    }),
    scope.project === null ? t("config.noRootsStudio") : t("config.noRootsProject"),
    [h("p", { class: "ct-muted" }, t("config.rootsIntro"))],
  );
}

/**
 * @param {Scope} scope
 * @param {import("../lib/project-config.js").Row<Root> | null} row
 * @param {Set<string>} used
 */
function editRoot(scope, row, used) {
  const name = textInput("rootName", "", { placeholder: "projects", code: true });
  const studio = scope.project !== null ? row?.studio : null;
  /** @param {"windows" | "mac" | "linux"} os @param {string} placeholder */
  const pathInput = (os, placeholder) => textInput(`root-${os}`, row?.entry?.[os] ?? "", { code: true, placeholder });
  const paths = { windows: pathInput("windows", "P:\\projects"), mac: pathInput("mac", "/Volumes/projects"), linux: pathInput("linux", "/mnt/projects") };
  const keyOf = () => (row ? row.key : name.value.trim());
  const entryFrom = () => rootOf({ windows: paths.windows.value, mac: paths.mac.value, linux: paths.linux.value });
  /** @type {import("../lib/form.js").FormField[]} */
  const fields = [
    ...(row ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "rootName", label: t("config.name"), type: "custom", element: name, read: () => name.value, hint: t("config.nameHint") })]),
    ...OSES.map((os) => /** @type {import("../lib/form.js").FormField} */ ({ key: `root-${os}`, label: t(OS_NAMES[os]), type: "custom", element: paths[os], read: () => paths[os].value, hint: studio ? t("config.studioValue", { value: studio[os] ?? t("config.empty") }) : t("config.rootPathHint") })),
  ];
  const before = problemsOf(scope, scope.effective);
  return liveForm({
    title: row ? t("config.editTitle", { name: row.key }) : t("config.addRoot"),
    submitLabel: row ? t("form.save") : t("admin.add"),
    fields,
    check: () => {
      const key = keyOf();
      const naming = row ? [] : nameProblems(key, ENTRY_NAME, used);
      if (naming.length) return { problems: naming };
      const entry = entryFrom();
      const changed = row?.entry && JSON.stringify(rootOf(/** @type {any} */ (row.entry))) !== JSON.stringify(entry);
      return {
        problems: newProblems(before, problemsOf(scope, candidate(scope, "roots", sectionWith(scope, "roots", key, entry)).config)).map(problemText),
        warning: changed ? useWarning(scope, touchedTemplates(scope.effective, { root: key })) : null,
      };
    },
    submit: () => saveEntry(scope, "roots", keyOf(), entryFrom()),
  });
}

// ----------------------------------------------------------------------------------------------------------- keys

/** @type {Record<string, string>} */
const KEY_TYPES = { str: "config.keyTypeStr", int: "config.keyTypeInt", frame: "config.keyTypeFrame" };

/**
 * @param {Key} key
 */
function keyDetails(key) {
  /** @type {string[]} */
  const out = [t(KEY_TYPES[key.type] ?? key.type)];
  if (key.pad !== undefined) out.push(t("config.keyPadValue", { pad: key.pad }));
  if (key.choices?.length) out.push(t("config.keyChoicesValue", { choices: key.choices.join(", ") }));
  if (key.pattern) out.push(t("config.keyPatternValue", { pattern: key.pattern }));
  if (key.default) out.push(t("config.keyDefaultValue", { value: key.default }));
  if (key.placeholder) out.push(t(key.placeholder === "printf" ? "config.placeholderPrintf" : "config.placeholderHash"));
  return out.join(" · ");
}

/**
 * @param {Scope} scope
 * @param {After} after
 */
export function keysSection(scope, after) {
  const rows = sectionRows(/** @type {Record<string, Key> | undefined} */ (scope.studio.keys), scope.project === null ? null : scope.doc.keys, KEY_FIELDS);
  const used = new Set(rows.map((r) => r.key));
  return section(
    t("config.keys"),
    button(t("config.addKey"), () => after(editKey(scope, null, used))),
    rows.map((row) =>
      item({
        name: `{${row.key}}`,
        badges: [sourceBadge(scope, row.source)],
        details: [row.entry ? keyDetails(row.entry) : t("config.notUsedHere"), row.source === "changed" ? changedText(row.changed) : null],
        actions: [row.entry ? button(t("admin.edit"), () => after(editKey(scope, row, used))) : null, ...resetRemove(scope, "keys", row, row.key, after)],
      }),
    ),
    t("config.noKeys"),
    [h("p", { class: "ct-muted" }, t("config.keysIntro"))],
  );
}

/**
 * @param {Scope} scope
 * @param {import("../lib/project-config.js").Row<Key> | null} row
 * @param {Set<string>} used
 */
function editKey(scope, row, used) {
  const form = keyFormOf(row?.entry);
  const name = textInput("keyName", "", { placeholder: "variant", code: true });
  const type = selectInput("keyType", form.type, Object.entries(KEY_TYPES).map(([value, label]) => ({ value, label: t(label) })));
  const pad = textInput("keyPad", form.pad, { placeholder: "3" });
  const pattern = textInput("keyPattern", form.pattern, { code: true, placeholder: "^[a-z]+$" });
  const choices = textInput("keyChoices", form.choices, { placeholder: "blend, ma" });
  const fallback = textInput("keyDefault", form.default);
  const placeholder = selectInput("keyPlaceholder", form.placeholder, [
    { value: "", label: t("config.placeholderDefault") },
    { value: "hash", label: t("config.placeholderHash") },
    { value: "printf", label: t("config.placeholderPrintf") },
  ]);
  // Options of the chosen type only: int has padding; str a pattern, choices, and a default; frame padding and a placeholder.
  /** @param {string} label @param {HTMLElement} control @param {string} hint @param {string[]} types */
  const option = (label, control, hint, types) => {
    const el = formRow(label, control, { id: control.id, hint });
    el.dataset.types = types.join(" ");
    return el;
  };
  const options = h(
    "div",
    { class: "ct-form__rows" },
    option(t("config.keyPad"), pad, t("config.keyPadHint"), ["int", "frame"]),
    option(t("config.keyPattern"), pattern, t("config.keyPatternHint"), ["str"]),
    option(t("config.keyChoices"), choices, t("config.keyChoicesHint"), ["str"]),
    option(t("config.keyDefault"), fallback, t("config.keyDefaultHint"), ["str"]),
    option(t("config.keyPlaceholder"), placeholder, t("config.keyPlaceholderHint"), ["frame"]),
  );
  const syncType = () => {
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (options.querySelectorAll("[data-types]"))) el.hidden = !(el.dataset.types ?? "").split(" ").includes(type.value);
  };
  type.addEventListener("change", syncType);
  syncType();
  const keyName = () => (row ? row.key : name.value.trim());
  const entryFrom = () => keyOf({ type: type.value, pad: pad.value, pattern: pattern.value, choices: choices.value, default: fallback.value, placeholder: placeholder.value });
  const studio = scope.project !== null && row?.studio ? row.studio : null;
  /** @type {import("../lib/form.js").FormField[]} */
  const fields = [
    ...(row ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "keyName", label: t("config.name"), type: "custom", element: name, read: () => name.value, hint: t("config.keyNameHint") })]),
    { key: "keyType", label: t("config.keyType"), type: "custom", element: type, read: () => type.value, ...(studio ? { hint: t("config.studioValue", { value: keyDetails(studio) }) } : {}) },
    { key: "options", label: t("config.keyOptions"), type: "custom", section: true, element: options, read: () => null },
  ];
  const before = problemsOf(scope, scope.effective);
  return liveForm({
    title: row ? t("config.editTitle", { name: `{${row.key}}` }) : t("config.addKey"),
    submitLabel: row ? t("form.save") : t("admin.add"),
    fields,
    check: () => {
      const key = keyName();
      const naming = row ? [] : nameProblems(key, SOFTWARE_KEY, used);
      if (naming.length) return { problems: naming };
      const r = entryFrom();
      if (r.problem) return { problems: [t("config.badPad", { value: r.problem.value })] };
      const changed = row?.entry && JSON.stringify(keyOf(keyFormOf(row.entry)).entry) !== JSON.stringify(r.entry);
      return {
        problems: newProblems(before, problemsOf(scope, candidate(scope, "keys", sectionWith(scope, "keys", key, r.entry)).config)).map(problemText),
        warning: changed ? useWarning(scope, touchedTemplates(scope.effective, { key })) : null,
      };
    },
    submit: async () => {
      const r = entryFrom();
      if (r.problem) throw new FormError(t("config.badPad", { value: r.problem.value }));
      await saveEntry(scope, "keys", keyName(), r.entry);
    },
  });
}

// ------------------------------------------------------------------------------------------------------ templates

/**
 * A template's path built from sample values, relative and on each system its root has a path for.
 * @param {Config} config
 * @param {string} key
 * @param {Record<string, string | number>} values
 * @returns {{ relative: string, absolute: string[] } | { error: string }}
 */
function preview(config, key, values) {
  try {
    const tpl = compileTemplate(/** @type {any} */ (config), key);
    const relative = formatTemplate(/** @type {any} */ (config), tpl, values);
    const root = config.roots[tpl.root] ?? {};
    const absolute = OSES.filter((os) => root[os]).map((os) => {
      const sep = os === "windows" ? "\\" : "/";
      return t("config.osPath", { os: t(OS_NAMES[os]), path: `${String(root[os]).replace(/[\\/]+$/, "")}${sep}${relative.split("/").join(sep)}` });
    });
    return { relative, absolute };
  } catch (e) {
    return { error: /** @type {Error} */ (e).message };
  }
}

/**
 * @param {ReturnType<typeof preview>} p
 * @param {string | null} [record] the record the values come from; samples when null
 */
function previewNode(p, record = null) {
  if ("error" in p) return h("p", { class: "ct-form__error ct-config__path" }, t(record ? "config.previewRecordError" : "config.previewError", { error: p.error, record: record ?? "" }));
  return h(
    "div",
    { class: "ct-config__preview" },
    h("p", { class: "ct-muted" }, record ? t("config.previewRecordTitle", { record }) : t("config.previewTitle")),
    h("code", { class: "ct-config__path" }, p.relative),
    p.absolute.map((a) => h("code", { class: "ct-config__path ct-muted" }, a)),
  );
}

/**
 * @param {Scope} scope
 * @param {After} after
 */
export function templatesSection(scope, after) {
  const rows = sectionRows(/** @type {Record<string, Template> | undefined} */ (scope.studio.templates), scope.project === null ? null : scope.doc.templates, TEMPLATE_FIELDS);
  const used = new Set(rows.map((r) => r.key));
  const values = sampleValues(scope.effective, scope.real);
  return section(
    t("config.templates"),
    button(t("config.addTemplate"), () => after(editTemplate(scope, null, used))),
    rows.map((row) => {
      const shown = row.entry ?? row.studio;
      const p = row.entry ? preview(scope.effective, row.key, values) : null;
      return item({
        name: row.key,
        badges: [
          h("span", { class: "ct-badge" }, t(shown?.kind === "folder" ? "config.kindFolder" : "config.kindFile")),
          shown?.publishType ? h("span", { class: "ct-badge" }, t("config.publishBadge", { type: shown.publishType })) : null,
          sourceBadge(scope, row.source),
        ],
        details: [
          shown ? h("code", { class: "ct-config__path" }, `${shown.root}: ${shown.path}`) : null,
          row.entry ? null : t("config.notUsedHere"),
          p ? ("error" in p ? h("span", { class: "ct-form__error ct-config__path" }, t("config.previewError", { error: p.error })) : h("code", { class: "ct-config__path" }, `→ ${p.relative}`)) : null,
          shown?.description ?? null,
          row.source === "changed" ? changedText(row.changed) : null,
        ],
        actions: [row.entry ? button(t("admin.edit"), () => after(editTemplate(scope, row, used))) : null, ...resetRemove(scope, "templates", row, row.key, after)],
      });
    }),
    t("config.noTemplates"),
    [
      h("p", { class: "ct-muted" }, t("config.templatesIntro")),
      h("p", { class: "ct-muted" }, scope.project === null ? t("config.previewSamples") : t("config.previewProject", { name: scope.name })),
    ],
  );
}

/**
 * @param {Scope} scope
 * @param {import("../lib/project-config.js").Row<Template> | null} row
 * @param {Set<string>} used
 */
function editTemplate(scope, row, used) {
  const e = row?.entry;
  const name = textInput("templateName", "", { placeholder: "shot_comp", code: true });
  const roots = Object.keys(scope.effective.roots);
  const root = selectInput("templateRoot", e?.root ?? roots[0] ?? "", roots.map((r) => ({ value: r, label: r })));
  const kind = selectInput("templateKind", e?.kind ?? "file", [
    { value: "file", label: t("config.kindFile") },
    { value: "folder", label: t("config.kindFolder") },
  ]);
  const path = textInput("templatePath", e?.path ?? "", { code: true, placeholder: "@shot_root/comp/{shot.code}_v{version}.{ext}" });
  const publishType = textInput("templatePublishType", e?.publishType ?? "", { placeholder: "render" });
  const description = textInput("templateDescription", e?.description ?? "");
  const studio = scope.project !== null ? row?.studio : null;
  /** @param {keyof Template} f */
  const hint = (f, /** @type {string} */ fallback) => (studio ? t("config.studioValue", { value: String(studio[f] ?? "") || t("config.empty") }) : fallback);
  const keyName = () => (row ? row.key : name.value.trim());
  const entryFrom = () => templateOf({ path: path.value, root: root.value, kind: kind.value, publishType: publishType.value, description: description.value }, e ?? null);
  /** @type {import("../lib/form.js").FormField[]} */
  const fields = [
    ...(row ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "templateName", label: t("config.name"), type: "custom", element: name, read: () => name.value, hint: t("config.nameHint") })]),
    { key: "templatePath", label: t("config.templatePath"), type: "custom", element: path, read: () => path.value, hint: hint("path", t("config.templatePathHint")) },
    { key: "templateRoot", label: t("config.templateRoot"), type: "custom", element: root, read: () => root.value, hint: hint("root", t("config.templateRootHint")) },
    { key: "templateKind", label: t("config.templateKind"), type: "custom", element: kind, read: () => kind.value, hint: hint("kind", t("config.templateKindHint")) },
    { key: "templatePublishType", label: t("config.templatePublishType"), type: "custom", element: publishType, read: () => publishType.value, hint: hint("publishType", t("config.templatePublishTypeHint")) },
    { key: "templateDescription", label: t("config.templateDescription"), type: "custom", element: description, read: () => description.value, ...(studio ? { hint: hint("description", "") } : {}) },
  ];
  const insert = tokenPicker(scope, path, root, row?.key ?? null);
  fields.splice(row ? 1 : 2, 0, { key: "_insert", label: t("config.insert"), type: "custom", element: insert, read: () => null, hint: t("config.insertHint") });
  const record = recordPicker(scope);
  fields.push({ key: "_previewRecord", label: t("config.previewOn"), type: "custom", element: record.element, read: () => null, hint: t(scope.project === null ? "config.previewRecordProjectOnly" : "config.previewRecordHint") });
  const before = problemsOf(scope, scope.effective);
  return liveForm({
    title: row ? t("config.editTitle", { name: row.key }) : t("config.addTemplate"),
    submitLabel: row ? t("form.save") : t("admin.add"),
    fields,
    check: () => {
      const key = keyName();
      const naming = row ? [] : nameProblems(key, ENTRY_NAME, used);
      if (naming.length) return { problems: naming };
      const { config } = candidate(scope, "templates", sectionWith(scope, "templates", key, entryFrom()));
      const problems = newProblems(before, problemsOf(scope, config)).map(problemText);
      const chosen = record.chosen();
      const warning = row && changesPaths(e, entryFrom()) ? useWarning(scope, touchedTemplates(scope.effective, { template: key })) : null;
      return { problems, warning, preview: problems.length ? null : previewNode(preview(config, key, previewValues(config, scope.real, chosen?.values ?? null)), chosen?.label ?? null) };
    },
    submit: () => saveEntry(scope, "templates", keyName(), entryFrom()),
  });
}

/** @type {Record<string, string>} */
const FIELD_TYPE_LABELS = { text: "config.tokenText", number: "config.tokenNumber", enum: "config.tokenEnum", status: "config.tokenStatus", date: "config.tokenDate", id: "config.tokenId" };

/**
 * The "Insert" control of the template dialog (ADR-0108): one list of the configuration's keys, each entity type's
 * fields that can be in a path (from the schema), and `@` references to templates of the chosen root. Picking one puts
 * it into the path at the cursor (a reference at the start) and runs the checks again. A native select with groups,
 * so it works the same with a mouse, a keyboard, and on a phone.
 * @param {Scope} scope
 * @param {HTMLInputElement} path
 * @param {HTMLSelectElement} root
 * @param {string | null} editing
 */
function tokenPicker(scope, path, root, editing) {
  const select = /** @type {HTMLSelectElement} */ (h("select", { class: "ct-input", id: "ct-form-_insert" }));
  // The cursor is lost when the select takes focus, so it is kept as the path is edited.
  let caret = { start: path.value.length, end: path.value.length };
  const keep = () => (caret = { start: path.selectionStart ?? path.value.length, end: path.selectionEnd ?? path.value.length });
  for (const ev of ["keyup", "mouseup", "select", "input", "blur"]) path.addEventListener(ev, keep);
  const fill = () => {
    const tokens = templateTokens(scope.effective, scope.schema ?? { entityTypes: [] }, { editing, root: root.value });
    /** @param {string} label @param {{ token: string, label: string }[]} items */
    const group = (label, items) => (items.length ? h("optgroup", { label }, items.map((i) => h("option", { value: i.token }, i.label))) : null);
    render(
      select,
      h("option", { value: "" }, t("config.insertChoose")),
      group(
        t("config.insertKeys"),
        tokens.keys.map((k) => ({ token: k.token, label: `${k.token} · ${KEY_TYPES[k.type] ? t(/** @type {string} */ (KEY_TYPES[k.type])) : k.type}` })),
      ),
      tokens.types.map((et) =>
        group(
          t("config.insertFieldsOf", { type: et.label }),
          et.fields.map((f) => ({ token: f.token, label: `${f.label || t("config.tokenIdLabel")} · ${f.token} · ${(FIELD_TYPE_LABELS[f.type] ? t(/** @type {string} */ (FIELD_TYPE_LABELS[f.type])) : f.type)}` })),
        ),
      ),
      group(
        t("config.insertTemplates"),
        tokens.templates.map((x) => ({ token: x.token, label: x.token })),
      ),
    );
    if (!scope.schema) select.append(h("option", { value: "", disabled: true }, t("config.insertNoSchema")));
  };
  fill();
  root.addEventListener("change", fill);
  // Keep the select's own events from the dialog's watcher: only the path's change re-runs the checks.
  select.addEventListener("input", (e) => e.stopPropagation());
  select.addEventListener("change", (e) => {
    e.stopPropagation();
    const token = select.value;
    if (!token) return;
    const r = insertToken(path.value, caret.start, caret.end, token);
    path.value = r.value;
    select.value = "";
    path.focus();
    path.setSelectionRange(r.caret, r.caret);
    keep();
    path.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return select;
}

/** The project entity type's stable key (a built-in type, ADR-0031). */
const PROJECT_TYPE = "project";

/**
 * Picks any record of the scope's project for the template preview: an entity type from the schema, then a record
 * found by search. Its values come from `POST /api/paths/resolve` (the record's context and fields), and the edited,
 * unsaved template is built from them here. A change is announced with a bubbling "change" event, which the dialog
 * watches. In the studio scope there is no project to pick from, so the picker is off.
 * @param {Scope} scope
 * @returns {{ element: HTMLElement, chosen: () => { label: string, values: Record<string, string | number | null> } | null }}
 */
function recordPicker(scope) {
  /** @type {{ label: string, values: Record<string, string | number | null> } | null} */
  let chosen = null;
  const element = h("div", { class: "ct-config__record" });
  const project = scope.project;
  if (project === null) return { element, chosen: () => null };
  const type = h("select", { class: "ct-input", id: "ct-form-previewType", "aria-label": t("config.previewType") }, h("option", { value: "" }, t("config.previewSamplesOption")));
  const search = h("input", { class: "ct-input", id: "ct-form-previewSearch", type: "search", autocomplete: "off", placeholder: t("config.previewSearch"), "aria-label": t("config.previewSearch"), disabled: true });
  const results = h("div", { class: "ct-config__record-results", role: "group", "aria-label": t("config.previewResults") });
  const status = h("p", { class: "ct-muted", "aria-live": "polite" });
  element.append(type, search, results, status);
  const announce = () => element.dispatchEvent(new Event("change", { bubbles: true }));
  void loadSchema(project).then((schema) => {
    for (const o of previewTypes(schema, PROJECT_TYPE)) type.append(h("option", { value: o.key }, o.label));
  });
  let ticket = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const clear = () => {
    chosen = null;
    status.textContent = "";
    render(results);
    announce();
  };
  // Typing and picking must not rebuild the preview: only a chosen record does (stopPropagation keeps the events
  // from the dialog's watcher).
  for (const ev of ["input", "change"]) {
    type.addEventListener(ev, (e) => e.stopPropagation());
    search.addEventListener(ev, (e) => e.stopPropagation());
  }
  type.addEventListener("change", () => {
    search.disabled = !type.value;
    search.value = "";
    clear();
    if (type.value) search.focus();
  });
  /** @param {{ id: number, display: string }} r */
  const pick = async (r) => {
    const mine = ++ticket;
    status.textContent = t("config.previewLoading");
    try {
      /** @type {{ values: Record<string, string | number | null> }} */
      const resolved = await api("POST", "/paths/resolve", { type: type.value, id: r.id, project, templates: [] });
      if (mine !== ticket) return;
      chosen = { label: r.display || `#${r.id}`, values: resolved.values ?? {} };
      status.textContent = t("config.previewChosen", { record: chosen.label });
      render(results);
      announce();
    } catch (e) {
      if (mine !== ticket) return;
      chosen = null;
      status.textContent = errorText(e);
      announce();
    }
  };
  search.addEventListener("input", () => {
    clearTimeout(timer);
    const q = search.value.trim();
    const mine = ++ticket;
    if (!q) return void render(results);
    timer = setTimeout(async () => {
      try {
        /** @type {{ results: Array<{ type: string, records: Array<{ id: number, display: string }> }> }} */
        const found = await api("GET", `/search?q=${encodeURIComponent(q)}&project=${project}&types=${encodeURIComponent(type.value)}&limit=10`);
        if (mine !== ticket) return;
        const records = found.results.find((g) => g.type === type.value)?.records ?? [];
        render(
          results,
          records.length
            ? records.map((r) => h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => void pick(r) }, r.display || `#${r.id}`))
            : h("p", { class: "ct-muted" }, t("config.previewNoRecords")),
        );
      } catch (e) {
        if (mine === ticket) render(results, h("p", { class: "ct-form__error" }, errorText(e)));
      }
    }, 200);
  });
  return { element, chosen: () => chosen };
}

// -------------------------------------------------------------------------------------------------------- publish

/**
 * @param {Scope} scope
 * @param {After} after
 */
export function publishSection(scope, after) {
  const inProject = scope.project !== null;
  const row = publishRow(scope.studio.publish, inProject ? scope.doc.publish : undefined, inProject);
  /** @param {{ entityType: string } | null} value */
  const save = (value) => saveDoc(scope, candidate(scope, "publish", value).doc);
  const label = t("config.publish");
  const actions = !row
    ? [button(t("config.setPublish"), () => after(editPublish(scope, null, save)))]
    : [
        row.entry ? button(t("admin.edit"), () => after(editPublish(scope, row.entry, save))) : null,
        row.source === "changed" || row.source === "removed"
          ? button(t("config.reset"), () => after(confirmAction(t("config.resetTitle", { name: label }), t("config.resetEntryText"), t("config.reset"), () => saveDoc(scope, candidate(scope, "publish", undefined).doc))))
          : null,
        row.entry
          ? button(
              t("form.remove"),
              () =>
                after(
                  confirmAction(t("config.removeTitle", { name: label }), t("config.removePublishText"), t("form.remove"), () =>
                    // A project stops using the studio's settings with null; its own settings are just dropped.
                    saveDoc(scope, candidate(scope, "publish", inProject && row.studio ? null : undefined).doc),
                  ),
                ),
              "ct-button--quiet",
            )
          : null,
      ];
  return h(
    "section",
    { class: "ct-config__section" },
    h("div", { class: "ct-admin__bar" }, h("h3", { class: "ct-admin__subtitle" }, label)),
    h("p", { class: "ct-muted" }, t("config.publishIntro")),
    h(
      "ul",
      { class: "ct-list" },
      item({
        name: row?.entry ? t("config.publishTo", { type: row.entry.entityType }) : row ? t("config.notUsedHere") : t("config.noPublish"),
        badges: row ? [sourceBadge(scope, row.source)] : [],
        details: [row?.source === "changed" ? changedText(row.changed) : null],
        actions,
      }),
    ),
  );
}

/**
 * @param {Scope} scope
 * @param {{ entityType: string } | null} entry
 * @param {(value: { entityType: string }) => Promise<void>} save
 */
async function editPublish(scope, entry, save) {
  const schema = await loadSchema();
  const types = schema.entityTypes.filter((et) => et.enabled !== false);
  const current = entry?.entityType ?? "";
  return openForm({
    title: t("config.publish"),
    submitLabel: t("form.save"),
    fields: [
      {
        key: "entityType",
        label: t("config.publishType"),
        type: "select",
        value: current,
        hint: t("config.publishTypeHint"),
        options: [
          ...(current && !types.some((et) => et.key === current) ? [{ value: current, label: current }] : []),
          ...types.map((et) => ({ value: et.key, label: `${et.label} (${et.key})` })),
        ],
      },
    ],
    submit: (v) => save({ entityType: v.entityType }),
  });
}

// -------------------------------------------------------------------------------------------------------- pinning

/**
 * @param {Scope} scope
 * @param {number} version
 */
function versionLabel(scope, version) {
  const v = scope.history.find((x) => x.version === version);
  if (!v) return t("config.versionShort", { version });
  return t("config.versionLong", { version, date: formatDateTime(v.createdAt), author: v.createdByName ?? t("config.unknownAuthor") });
}

/**
 * What differs between two studio versions, as a list (or a line saying they are the same).
 * @param {SectionDiff[]} diff
 */
export function diffNode(diff) {
  if (!diff.length) return h("p", { class: "ct-muted" }, t("config.diffNone"));
  /** @param {string} key @param {string[]} names */
  const part = (key, names) => {
    if (!names.length) return null;
    const shown = names.slice(0, 6).join(", ");
    return t(key, { names: names.length > 6 ? t("config.diffMore", { names: shown, count: names.length - 6 }) : shown });
  };
  return h(
    "ul",
    { class: "ct-config__diff" },
    diff.map((d) =>
      h(
        "li",
        {},
        h("strong", {}, t(SECTION_LABELS[d.section] ?? d.section)),
        " ",
        d.section === "publish"
          ? t("config.diffPublish")
          : [part("config.diffAdded", d.added), part("config.diffRemoved", d.removed), part("config.diffChanged", d.changed)].filter(Boolean).join(" · "),
      ),
    ),
  );
}

/** Earlier studio versions read for the pin dialog, by version; documents never change once saved. */
const versionCache = new Map();

/** @param {number} version */
async function studioDoc(version) {
  if (!versionCache.has(version)) versionCache.set(version, api("GET", `/pipeline?version=${version}`).then((r) => r.config));
  try {
    return await versionCache.get(version);
  } catch (e) {
    versionCache.delete(version);
    throw e;
  }
}

/**
 * A project's pinning: which studio version it builds on, what the latest studio version would change, and the
 * actions to pin and unpin. Nothing for the studio scope.
 * @param {Scope} scope
 * @param {After} after
 */
export function pinningSection(scope, after) {
  if (scope.project === null) return null;
  const latest = scope.latest.version;
  /** @type {(Node | null)[]} */
  const lines = [];
  if (latest === null) lines.push(h("p", { class: "ct-muted" }, t("config.pinNoStudio")));
  else if (scope.pinned && scope.studioVersion !== null) {
    lines.push(h("p", {}, t("config.pinnedTo", { version: versionLabel(scope, scope.studioVersion) })));
    if (scope.studioVersion === latest) lines.push(h("p", { class: "ct-muted" }, t("config.pinnedIsLatest")));
    else lines.push(h("p", { class: "ct-muted" }, t("config.pinnedDiff", { version: versionLabel(scope, latest) })), diffNode(configDiff(scope.studio, scope.latest.config)));
  } else lines.push(h("p", {}, t("config.followsLatest", { version: versionLabel(scope, latest) })));
  return h(
    "section",
    { class: "ct-config__section" },
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h3", { class: "ct-admin__subtitle" }, t("config.pinning")),
      h(
        "div",
        { class: "ct-admin__actions" },
        latest !== null ? button(t("config.pin"), () => after(pinDialog(scope))) : null,
        scope.pinned ? button(t("config.unpin"), () => after(unpinDialog(scope))) : null,
      ),
    ),
    lines,
  );
}

/**
 * Pins the project to a chosen studio version, showing what that version differs in from the latest one.
 * @param {Scope} scope
 */
function pinDialog(scope) {
  const latest = /** @type {number} */ (scope.latest.version);
  const versions = scope.history.map((v) => v.version);
  if (scope.studioVersion !== null && !versions.includes(scope.studioVersion)) versions.push(scope.studioVersion);
  const select = selectInput(
    "pinVersion",
    String(scope.pinned ? scope.studioVersion : latest),
    versions.map((v) => ({ value: String(v), label: v === latest ? t("config.versionLatest", { version: versionLabel(scope, v) }) : versionLabel(scope, v) })),
  );
  const diff = h("div", { "aria-live": "polite" });
  const showDiff = async () => {
    const chosen = Number(select.value);
    if (chosen === latest) return render(diff, h("p", { class: "ct-muted" }, t("config.pinLatestText")));
    render(diff, h("p", { class: "ct-muted" }, t("app.loading")));
    try {
      const doc = await studioDoc(chosen);
      if (Number(select.value) === chosen) render(diff, h("p", { class: "ct-muted" }, t("config.pinDiffText", { version: latest })), diffNode(configDiff(doc, scope.latest.config)));
    } catch (e) {
      render(diff, h("p", { class: "ct-form__error" }, errorText(e)));
    }
  };
  select.addEventListener("change", () => void showDiff());
  void showDiff();
  return openForm({
    title: t("config.pinTitle", { name: scope.name }),
    submitLabel: t("config.pin"),
    fields: [
      { key: "pinVersion", label: t("config.pinVersion"), type: "custom", element: select, read: () => Number(select.value), hint: t("config.pinHint") },
      { key: "diff", label: t("config.pinDiff"), type: "custom", wide: true, element: diff, read: () => null },
    ],
    submit: (v) => saveDoc(scope, withBase(scope.doc, v.pinVersion)),
  });
}

/**
 * Moves a pinned project to the latest studio version, after showing what changes.
 * @param {Scope} scope
 */
function unpinDialog(scope) {
  const latest = scope.latest.version ?? 0;
  return openForm({
    title: t("config.unpinTitle", { name: scope.name }),
    submitLabel: t("config.unpin"),
    fields: [
      {
        key: "diff",
        label: t("config.unpinText", { version: versionLabel(scope, latest) }),
        type: "custom",
        wide: true,
        element: diffNode(configDiff(scope.studio, scope.latest.config)),
        read: () => null,
      },
    ],
    submit: () => saveDoc(scope, withBase(scope.doc, null)),
  });
}
