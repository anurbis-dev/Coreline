// Admin panel, project configuration (ADR-0051): the programs of the studio defaults or of one project, with allowed
// versions, environment, arguments, locations, and plugins. A project shows where each program comes from and can go
// back to the studio default. Saves send the whole document with its version; other sections pass through unchanged.

import { availablePlugins, CORELINE_PLUGIN, KNOWN_SOFTWARE, softwareLabel } from "/shared/paths/software.ts";
import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, FormError, openForm } from "../lib/form.js";
import { entryOf, formOf, OSES, SOFTWARE_KEY, softwareRows, withEntry, withSoftware } from "../lib/project-config.js";
import { PIPELINE_EVENT, realtime } from "../lib/realtime.js";
import { replaceAddress } from "../lib/router.js";
import { loadProjects } from "./admin-projects.js";
import { button, reload } from "./admin-schema.js";

/**
 * @typedef {import("../lib/project-config.js").Software} Software
 * @typedef {import("../lib/project-config.js").SoftwareRow} SoftwareRow
 * @typedef {import("../lib/project-config.js").SoftwareForm} SoftwareForm
 * @typedef {import("./admin-projects.js").Project} Project
 * @typedef {{ software?: Record<string, Software>, [section: string]: unknown }} StudioDoc
 * @typedef {{ software?: Record<string, Software | null>, base?: number | null, [section: string]: unknown }} OverrideDoc
 * @typedef {{ project: null, version: number | null, doc: StudioDoc, rows: SoftwareRow[] }
 *   | { project: number, version: number | null, doc: OverrideDoc, studioVersion: number | null, pinned: boolean, rows: SoftwareRow[] }} Loaded
 */

/** Plugin labels by key; studio plugins will bring their own (ADR-0051). */
const PLUGIN_LABELS = /** @type {Record<string, string>} */ ({ [CORELINE_PLUGIN]: "config.pluginCoreline" });
/** @param {string} key */
const pluginLabel = (key) => (PLUGIN_LABELS[key] ? t(PLUGIN_LABELS[key]) : key);

/** @type {Record<string, string>} */
const FIELD_LABELS = {
  label: "config.label",
  versions: "config.versions",
  plugins: "config.plugins",
  env: "config.env",
  args: "config.args",
  paths: "config.paths",
  icon: "config.icon",
};

/** @type {Record<import("../lib/project-config.js").Source, string>} */
const SOURCE_LABELS = { studio: "config.sourceStudio", changed: "config.sourceChanged", added: "config.sourceAdded", removed: "config.sourceRemoved" };

/** @type {Record<"windows" | "mac" | "linux", string>} */
const OS_LABELS = { windows: "config.pathsWindows", mac: "config.pathsMac", linux: "config.pathsLinux" };

/** Stops listening for saves made elsewhere; one screen is open at a time. */
let stopWatching = () => {};

/** @param {HTMLElement} el */
export async function renderProjectConfig(el) {
  const projects = await loadProjects();
  const asked = Number(new URLSearchParams(location.search).get("project"));
  /** @type {number | null} */
  let scope = projects.some((p) => p.id === asked) ? asked : null;
  const body = h("div", {}, h("p", { class: "ct-muted" }, t("app.loading")));
  const draw = () => reload(body, () => drawScope(body, scope, projects, draw));
  const picker = h(
    "select",
    {
      class: "ct-input ct-admin__switch",
      "aria-label": t("config.scope"),
      onchange: () => {
        scope = picker.value ? Number(picker.value) : null;
        replaceAddress(`/admin/config${scope ? `?project=${scope}` : ""}`);
        draw();
      },
    },
    h("option", { value: "", selected: scope === null }, t("config.studioDefaults")),
    projects.map((p) => h("option", { value: String(p.id), selected: p.id === scope }, p.name)),
  );
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.projectConfig")), picker),
    h("p", { class: "ct-muted" }, t("config.intro")),
    body,
  );
  // A save anywhere (another admin, the CLI, this screen) reads the shown scope again; a studio save can change what
  // a project that follows the latest studio version uses.
  stopWatching();
  /** @param {Event} e */
  const onSaved = (e) => {
    if (!el.isConnected) {
      stopWatching();
      return;
    }
    const project = /** @type {CustomEvent<{ project: number | null }>} */ (e).detail.project;
    if (project === null || project === scope) draw();
  };
  realtime.addEventListener(PIPELINE_EVENT, onSaved);
  stopWatching = () => realtime.removeEventListener(PIPELINE_EVENT, onSaved);
  draw();
}

/**
 * Reads one scope: the studio document, or a project's override with the studio version it builds on.
 * @param {number | null} project
 * @returns {Promise<Loaded>}
 */
async function load(project) {
  if (project === null) {
    /** @type {{ version: number | null, config: StudioDoc }} */
    const s = await api("GET", "/pipeline");
    return { project: null, version: s.version, doc: s.config, rows: softwareRows(s.config.software, null) };
  }
  /** @type {[{ version: number | null, override: OverrideDoc }, { versions: { studio: number | null }, pinned: boolean }]} */
  const [own, effective] = await Promise.all([api("GET", `/pipeline/projects/${project}`), api("GET", `/pipeline/projects/${project}/effective`)]);
  const studioVersion = effective.versions.studio;
  /** @type {StudioDoc} */
  const studio = studioVersion === null ? {} : (await api("GET", `/pipeline?version=${studioVersion}`)).config;
  return {
    project,
    version: own.version,
    doc: own.override,
    studioVersion,
    pinned: effective.pinned,
    rows: softwareRows(studio.software, own.override.software),
  };
}

/**
 * Saves one program's entry in the loaded scope: an entry, `null` (a project stops using a studio program), or
 * `undefined` (removed from the studio; for a project, back to the studio default).
 * @param {Loaded} loaded
 * @param {string} key
 * @param {Software | null | undefined} value
 */
async function save(loaded, key, value) {
  if (loaded.project === null) {
    const config = withSoftware(loaded.doc, withEntry(loaded.doc.software, key, value === null ? undefined : value));
    await api("PUT", "/pipeline", { config, expectedVersion: loaded.version });
  } else {
    const override = withSoftware(loaded.doc, withEntry(loaded.doc.software, key, value));
    await api("PUT", `/pipeline/projects/${loaded.project}`, { override, expectedVersion: loaded.version });
  }
}

/**
 * @param {HTMLElement} el
 * @param {number | null} project
 * @param {Project[]} projects
 * @param {() => void} redraw
 */
async function drawScope(el, project, projects, redraw) {
  const loaded = await load(project);
  const name = projects.find((p) => p.id === project)?.name ?? "";
  const after = (/** @type {Promise<boolean>} */ done) => void done.then((ok) => ok && redraw());
  /** @type {string} */
  let status;
  if (loaded.project === null) status = loaded.version === null ? t("config.studioNone") : t("config.studioVersion", { version: loaded.version });
  else if (loaded.studioVersion === null) status = t("config.projectNoStudio", { name });
  else status = loaded.pinned ? t("config.projectPinned", { name, version: loaded.studioVersion }) : t("config.projectLatest", { name, version: loaded.studioVersion });
  const used = new Set(loaded.rows.map((r) => r.key));
  render(
    el,
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h3", { class: "ct-admin__subtitle" }, t("config.software")),
      button(t("config.addSoftware"), () => after(editSoftware(loaded, null, used))),
    ),
    h("p", { class: "ct-muted", role: "status" }, status),
    loaded.rows.length === 0 ? h("p", { class: "ct-muted" }, loaded.project === null ? t("config.noSoftwareStudio") : t("config.noSoftwareProject")) : null,
    h(
      "ul",
      { class: "ct-list" },
      loaded.rows.map((row) => softwareItem(loaded, row, used, after)),
    ),
  );
}

/**
 * @param {Loaded} loaded
 * @param {SoftwareRow} row
 * @param {Set<string>} used
 * @param {(done: Promise<boolean>) => void} after
 */
function softwareItem(loaded, row, used, after) {
  const shown = row.entry ?? row.studio ?? {};
  const inProject = loaded.project !== null;
  const plugins = row.entry ? pluginsOf(row.key, row.entry) : [];
  const details = row.entry
    ? [
        row.entry.versions?.length ? t("config.versionsList", { versions: row.entry.versions.join(", ") }) : t("config.anyVersion"),
        plugins.length ? t("config.pluginsList", { plugins: plugins.map(pluginLabel).join(", ") }) : t("config.noPlugins"),
      ]
    : [t("config.notUsedHere")];
  if (row.source === "changed") details.push(row.changed.length ? t("config.changedFields", { fields: row.changed.map((f) => t(FIELD_LABELS[f] ?? f)).join(", ") }) : t("config.sameAsStudio"));
  const label = softwareLabel(row.key, shown);
  return h(
    "li",
    { class: "ct-list__item ct-admin__item" },
    h(
      "div",
      { class: "ct-admin__main" },
      h("span", { class: "ct-admin__name" }, label),
      h("code", { class: "ct-muted" }, row.key),
      inProject ? h("span", { class: row.source === "studio" ? "ct-badge" : "ct-badge ct-badge--on" }, t(SOURCE_LABELS[row.source])) : null,
      h("span", { class: "ct-admin__choices ct-muted" }, details.join(" · ")),
    ),
    h(
      "div",
      { class: "ct-admin__actions" },
      row.entry ? button(t("admin.edit"), () => after(editSoftware(loaded, row, used))) : null,
      row.source === "changed" || row.source === "removed"
        ? button(t("config.reset"), () => after(confirmAction(t("config.resetTitle", { name: label }), t("config.resetText"), t("config.reset"), () => save(loaded, row.key, undefined))))
        : null,
      row.entry
        ? button(
            t("form.remove"),
            () =>
              after(
                confirmAction(
                  t("config.removeTitle", { name: label }),
                  inProject ? t("config.removeTextProject") : t("config.removeTextStudio"),
                  t("form.remove"),
                  // A studio program leaves a project through `null`; a program only this project adds is just dropped.
                  () => save(loaded, row.key, inProject && row.studio ? null : undefined),
                ),
              ),
            "ct-button--quiet",
          )
        : null,
    ),
  );
}

/**
 * Enabled plugins of an entry, as `enabledPlugins` decides (missing means the program's default).
 * @param {string} key
 * @param {Software} entry
 */
function pluginsOf(key, entry) {
  return Array.isArray(entry.plugins) ? entry.plugins : availablePlugins(key);
}

/**
 * The dialog that adds a program (`row` null) or edits one. A project's dialog shows the studio value under each field.
 * @param {Loaded} loaded
 * @param {SoftwareRow | null} row
 * @param {Set<string>} used
 * @returns {Promise<boolean>}
 */
function editSoftware(loaded, row, used) {
  const studio = loaded.project !== null ? row?.studio : null;
  const form = formOf(row?.entry, row ? availablePlugins(row.key) : []);
  const studioForm = studio ? formOf(studio, availablePlugins(row?.key ?? "")) : null;
  /** @param {keyof SoftwareForm} field */
  const studioHint = (field) => {
    if (!studioForm) return undefined;
    const v = studioForm[field];
    const text = Array.isArray(v) ? v.map(pluginLabel).join(", ") : String(v).replace(/\n/g, ", ");
    return t("config.studioValue", { value: text || t("config.empty") });
  };

  // Which program: one the detection catalog knows, or a custom key (only when adding).
  const known = Object.keys(KNOWN_SOFTWARE).filter((k) => !used.has(k));
  const program = h(
    "select",
    { class: "ct-input", id: "ct-form-program" },
    known.map((k) => h("option", { value: k }, softwareLabel(k, null))),
    h("option", { value: "" }, t("config.customSoftware")),
  );
  const customKey = h("input", { class: "ct-input", id: "ct-form-customKey", autocomplete: "off", spellcheck: "false", placeholder: "comper" });
  const customField = h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: "ct-form-customKey" }, t("config.customKey")), customKey, h("p", { class: "ct-form__hint ct-muted" }, t("config.customKeyHint")));
  const keyOf = () => (row ? row.key : program.value || customKey.value.trim());

  // Plugins: one checkbox per plugin the program can have; the list follows the chosen program.
  const pluginBox = h("div", { class: "ct-form__checks" });
  /** @type {HTMLInputElement[]} */
  let boxes = [];
  const drawPlugins = () => {
    const available = availablePlugins(keyOf());
    const chosen = new Set(row ? form.plugins : available);
    boxes = available.map((p) => h("input", { type: "checkbox", value: p, checked: chosen.has(p) }));
    render(pluginBox, boxes.length ? boxes.map((b) => h("label", { class: "ct-check" }, b, pluginLabel(b.value))) : h("p", { class: "ct-muted" }, t("config.noPluginsAvailable")));
  };
  const syncProgram = () => {
    customField.hidden = Boolean(program.value);
    drawPlugins();
  };
  program.addEventListener("change", syncProgram);
  customKey.addEventListener("input", drawPlugins);
  syncProgram();

  const pluginsHint = studioHint("plugins");
  /** @type {import("../lib/form.js").FormField[]} */
  const fields = [
    ...(row
      ? []
      : /** @type {import("../lib/form.js").FormField[]} */ ([
          { key: "program", label: t("config.program"), type: "custom", element: h("div", { class: "ct-form" }, program, customField), read: () => null },
        ])),
    { key: "label", label: t("config.label"), type: "text", value: form.label, placeholder: row ? softwareLabel(row.key, null) : "", hint: studioHint("label") ?? t("config.labelHint") },
    { key: "versions", label: t("config.versions"), type: "text", value: form.versions, placeholder: "4.2, 4.3", hint: studioHint("versions") ?? t("config.versionsHint") },
    { key: "plugins", label: t("config.plugins"), type: "custom", element: pluginBox, read: () => boxes.filter((b) => b.checked).map((b) => b.value), ...(pluginsHint ? { hint: pluginsHint } : {}) },
    { key: "env", label: t("config.env"), type: "textarea", code: true, value: form.env, placeholder: "OCIO=/studio/ocio/config.ocio", hint: studioHint("env") ?? t("config.envHint") },
    { key: "args", label: t("config.args"), type: "textarea", code: true, value: form.args, hint: studioHint("args") ?? t("config.argsHint") },
    ...OSES.map((os) => /** @type {import("../lib/form.js").FormField} */ ({ key: os, label: t(OS_LABELS[os]), type: "textarea", code: true, value: form[os], hint: studioHint(os) ?? t("config.pathsHint") })),
  ];

  return openForm({
    title: row ? t("config.editTitle", { name: softwareLabel(row.key, row.entry) }) : t("config.addSoftware"),
    submitLabel: row ? t("form.save") : t("admin.add"),
    fields,
    submit: async (v) => {
      const key = keyOf();
      if (!row) {
        if (!SOFTWARE_KEY.test(key)) throw new FormError(t("config.badKey"));
        if (used.has(key)) throw new FormError(t("config.keyTaken", { key }));
      }
      const r = entryOf(
        {
          label: v.label,
          versions: v.versions,
          env: v.env,
          args: v.args,
          windows: v.windows,
          mac: v.mac,
          linux: v.linux,
          plugins: v.plugins,
          defaultPlugins: availablePlugins(key),
        },
        row?.entry ?? {},
      );
      if (r.problem) throw new FormError(t(r.problem.code === "badEnv" ? "config.badEnv" : "config.badVersion", { value: r.problem.value }));
      if (!row && !KNOWN_SOFTWARE[key] && !r.entry.paths) throw new FormError(t("config.customNeedsPaths"));
      await save(loaded, key, r.entry);
    },
  });
}
