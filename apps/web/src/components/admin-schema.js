// Admin panel, schema sections (ADR-0019): entity types, their fields, status lists.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { rollupEditor } from "./admin-rollup.js";
import { addFormulaField, editFormulaField } from "./admin-formula-field.js";
import { addQueryField, editQueryField, querySummary } from "./admin-query-field.js";
import { choicesEditor, confirmAction, errorText, openForm, FormError } from "../lib/form.js";
import { filterableBlock, JOB_POLL_MS, jobRunning, jobsByField, jobText, NOT_FILTERABLE } from "../lib/admin-settings.js";
import { choicesOf, forgetSchema, loadSchema } from "../lib/schema.js";
import { changedNames, namesField, newNames } from "../lib/schema-names.js";
import { sameSource, sameSources, thumbnailCandidates } from "../lib/thumbnails.js";
import { defaultChoices, defaultKind, defaultShown, defaultToForm, formToDefault, sameDefault } from "../lib/field-defaults.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {{ entityTypes: { key: string, label: string }[], fields: { entityType: string, key: string, label: string }[] }} Retired
 * @typedef {import("../lib/admin-settings.js").FieldJob} FieldJob
 */

/** The choice, after the stored types, that adds a query field (ADR-0070): computed, with a derived type. */
const QUERY_CHOICE = "query";
/** The choice that adds a formula field (ADR-0093): computed from the record's own fields and its links. */
const FORMULA_CHOICE = "formula";

/** Field types offered when adding a field, in the order people look for them. */
const FIELD_TYPES = ["text", "longtext", "number", "percent", "currency", "duration", "timecode", "checkbox", "date", "datetime", "date_ranges", "link_terms", "enum", "multi_enum", "status", "entity", "multi_entity", "tags", "url", "email", "color", "file", "image"];

/** @type {Record<string, string>} */
const TYPE_LABELS = {
  text: "admin.fieldType.text",
  longtext: "admin.fieldType.longtext",
  number: "admin.fieldType.number",
  percent: "admin.fieldType.percent",
  currency: "admin.fieldType.currency",
  duration: "admin.fieldType.duration",
  timecode: "admin.fieldType.timecode",
  checkbox: "admin.fieldType.checkbox",
  date: "admin.fieldType.date",
  datetime: "admin.fieldType.datetime",
  date_ranges: "admin.fieldType.dateRanges",
  link_terms: "admin.fieldType.linkTerms",
  enum: "admin.fieldType.enum",
  multi_enum: "admin.fieldType.multiEnum",
  status: "admin.fieldType.status",
  entity: "admin.fieldType.entity",
  multi_entity: "admin.fieldType.multiEntity",
  tags: "admin.fieldType.tags",
  url: "admin.fieldType.url",
  email: "admin.fieldType.email",
  color: "admin.fieldType.color",
  file: "admin.fieldType.file",
  image: "admin.fieldType.image",
};

/** @param {string} type */
export const typeLabel = (type) => t(TYPE_LABELS[type] ?? type);

/**
 * Draws a section again after a change; a failure shows in place of the stale list.
 * @param {HTMLElement} el
 * @param {() => Promise<void>} draw
 */
export function reload(el, draw) {
  draw().catch((e) => render(el, h("p", { class: "ct-form__error", role: "alert" }, errorText(e))));
}

/** Loads the schema again after a change made here. */
async function freshSchema() {
  forgetSchema();
  return editorSchema();
}

/** The schema with names as stored and their translations (ADR-0119): what the editor shows and saves. */
function editorSchema() {
  return loadSchema(null, { primary: true });
}

/**
 * @param {string} text
 * @param {() => void} onclick
 * @param {string} [extra]
 */
export const button = (text, onclick, extra = "") => h("button", { type: "button", class: `ct-button ${extra}`.trim(), onclick }, text);

/**
 * @param {string[]} values
 */
const flags = (values) => h("span", { class: "ct-admin__flags" }, values.filter(Boolean).map((v) => h("span", { class: "ct-badge" }, v)));

// --- Entity types -------------------------------------------------------------------------------

/** @param {HTMLElement} el */
export async function renderTypes(el) {
  const [schema, retired] = await Promise.all([freshSchema(), /** @type {Promise<Retired>} */ (api("GET", "/schema/retired"))]);
  const redraw = () => reload(el, () => renderTypes(el));
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.types")), button(t("admin.addType"), () => void addType().then((ok) => ok && redraw()), "ct-button--primary")),
    h(
      "ul",
      { class: "ct-list" },
      schema.entityTypes.map((type) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("a", { href: `/admin/types/${type.key}`, class: "ct-admin__name" }, type.labelPlural),
            h("code", { class: "ct-muted" }, type.key),
            flags([type.projectScoped ? t("admin.projectScoped") : t("admin.studioWide"), type.core ? t("admin.core") : "", type.searchable ? t("admin.searchable") : ""]),
          ),
          h(
            "div",
            { class: "ct-admin__actions" },
            h("a", { class: "ct-button", href: `/admin/types/${type.key}` }, t("admin.fields")),
            button(t("admin.edit"), () => void editType(type).then((ok) => ok && redraw())),
            type.key === "project"
              ? null
              : button(t("admin.retire"), () =>
                  void confirmAction(t("admin.retireTypeTitle", { name: type.labelPlural }), t("admin.retireTypeText"), t("admin.retire"), () => api("POST", `/schema/entity-types/${type.key}/retire`)).then((ok) => ok && redraw()),
                ),
          ),
        ),
      ),
    ),
    retiredList(
      retired.entityTypes.map((r) => ({ label: r.label, key: r.key, restore: () => api("POST", `/schema/entity-types/${r.key}/restore`) })),
      redraw,
    ),
  );
}

/**
 * @param {{ label: string, key: string, restore: () => Promise<unknown> }[]} items
 * @param {() => void} redraw
 */
function retiredList(items, redraw) {
  if (items.length === 0) return null;
  return h(
    "div",
    {},
    h("h3", { class: "ct-admin__subtitle" }, t("admin.retired")),
    h(
      "ul",
      { class: "ct-list" },
      items.map((r) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h("div", { class: "ct-admin__main" }, h("span", {}, r.label), h("code", { class: "ct-muted" }, r.key)),
          h("div", { class: "ct-admin__actions" }, button(t("admin.restore"), () => void r.restore().then(redraw))),
        ),
      ),
    ),
  );
}

function addType() {
  return openForm({
    title: t("admin.addType"),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true, placeholder: t("admin.typeLabelExample") },
      namesField("names", undefined, () => "", t("admin.label")),
      { key: "labelPlural", label: t("admin.labelPlural"), type: "text", placeholder: t("admin.typePluralExample") },
      namesField("pluralNames", undefined, () => "", t("admin.labelPlural")),
      { key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint"), placeholder: "shot" },
      { key: "projectScoped", label: t("admin.projectScopedQuestion"), type: "checkbox", value: true },
    ],
    submit: (v) =>
      api("POST", "/schema/entity-types", {
        key: v.key.trim(),
        label: v.label.trim(),
        ...(v.labelPlural.trim() ? { labelPlural: v.labelPlural.trim() } : {}),
        ...newNames("names", v.names),
        ...newNames("pluralNames", v.pluralNames),
        projectScoped: v.projectScoped,
      }),
  });
}

/**
 * The text for a thumbnail source: what it reads, in the administrator's words.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {import("../lib/thumbnails.js").ThumbnailSource} source
 */
function sourceLabel(schema, type, source) {
  const found = thumbnailCandidates(schema, type).find((c) => sameSource(c.source, source));
  if (!found) return JSON.stringify(source);
  if ("field" in source) return t("admin.thumbnailOwn", { field: found.parts[0] ?? "" });
  if ("path" in source) return t("admin.thumbnailLinked", { path: found.parts.join(" › ") });
  if ("link" in source) return t("admin.thumbnailOfLink", { link: found.parts[0] ?? "" });
  const [child, via, field] = found.parts;
  return t("admin.thumbnailLatest", { type: child ?? "", via: via ?? "", field: field ?? "" });
}

/**
 * An ordered list of thumbnail sources (ADR-0028): the first with a picture wins.
 * @param {Schema} schema
 * @param {EntityType} type
 * @returns {{ element: HTMLElement, read: () => import("../lib/thumbnails.js").ThumbnailSource[] }}
 */
function thumbnailEditor(schema, type) {
  const chosen = [...(type.thumbnailSources ?? [])];
  const candidates = thumbnailCandidates(schema, type);
  const box = h("div", { class: "ct-choices" });
  const draw = () => {
    const left = candidates.filter((c) => !chosen.some((s) => sameSource(s, c.source)));
    const picker = h("select", { class: "ct-input", "aria-label": t("admin.thumbnailAddSource") }, left.map((c, i) => h("option", { value: String(i) }, sourceLabel(schema, type, c.source))));
    render(
      box,
      chosen.length ? null : h("p", { class: "ct-muted" }, t("admin.thumbnailNone")),
      chosen.map((s, i) =>
        h(
          "div",
          { class: "ct-choices__row ct-choices__row--wide" },
          h("span", { class: "ct-choices__text" }, `${i + 1}. ${sourceLabel(schema, type, s)}`),
          h(
            "button",
            {
              type: "button",
              class: "ct-button ct-button--quiet",
              "aria-label": t("form.moveUp"),
              disabled: i === 0,
              onclick: () => {
                chosen.splice(i - 1, 0, ...chosen.splice(i, 1));
                draw();
              },
            },
            "↑",
          ),
          h(
            "button",
            {
              type: "button",
              class: "ct-button ct-button--quiet",
              "aria-label": t("form.remove"),
              onclick: () => {
                chosen.splice(i, 1);
                draw();
              },
            },
            "✕",
          ),
        ),
      ),
      left.length
        ? h(
            "div",
            { class: "ct-choices__row ct-choices__row--wide" },
            picker,
            h(
              "button",
              {
                type: "button",
                class: "ct-button",
                onclick: () => {
                  const c = left[Number(picker.value)];
                  if (c) chosen.push(c.source);
                  draw();
                },
              },
              t("admin.thumbnailAdd"),
            ),
          )
        : null,
    );
  };
  draw();
  return { element: box, read: () => chosen };
}

/** @param {EntityType} type */
async function editType(type) {
  // Text fields, plus the current name field whatever its type, so saving never clears it.
  const textFields = type.fields.filter((f) => ["text", "email", "url"].includes(f.type) || f.key === type.displayField);
  const schema = await editorSchema();
  const thumbnails = thumbnailEditor(schema, type);
  const before = type.thumbnailSources ?? [];
  return openForm({
    title: t("admin.editType", { name: type.label }),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true, value: type.label },
      namesField("names", type.names, () => type.label, t("admin.label")),
      { key: "labelPlural", label: t("admin.labelPlural"), type: "text", required: true, value: type.labelPlural },
      namesField("pluralNames", type.pluralNames, () => type.labelPlural, t("admin.labelPlural")),
      { key: "description", label: t("admin.description"), type: "textarea", value: type.description },
      {
        key: "displayField",
        label: t("admin.displayField"),
        hint: t("admin.displayFieldHint"),
        type: "select",
        value: type.displayField ?? "",
        options: [{ value: "", label: "—" }, ...textFields.map((f) => ({ value: f.key, label: f.label }))],
      },
      { key: "searchable", label: t("admin.searchableQuestion"), type: "checkbox", value: type.searchable },
      { key: "thumbnail", label: t("admin.thumbnailSources"), hint: t("admin.thumbnailSourcesHint"), type: "custom", element: thumbnails.element, read: thumbnails.read },
      ...(type.projectScoped
        ? [
            /** @type {import("../lib/form.js").FormField} */ ({ key: "core", label: t("admin.coreQuestion"), type: "checkbox", value: type.core }),
            /** @type {import("../lib/form.js").FormField} */ ({ key: "projectDefault", label: t("admin.projectDefaultQuestion"), type: "checkbox", value: type.projectDefault }),
          ]
        : []),
    ],
    submit: (v) =>
      api("PATCH", `/schema/entity-types/${type.key}`, {
        label: v.label,
        labelPlural: v.labelPlural,
        ...changedNames("names", type.names, v.names),
        ...changedNames("pluralNames", type.pluralNames, v.pluralNames),
        description: v.description,
        displayField: v.displayField || null,
        searchable: v.searchable,
        ...(type.projectScoped ? { core: v.core, projectDefault: v.projectDefault } : {}),
        // Sent only when changed, so a type on the default keeps following its fields.
        ...(sameSources(v.thumbnail, before) ? {} : { thumbnail: v.thumbnail }),
      }),
  });
}

// --- Fields of a type ---------------------------------------------------------------------------

/**
 * @param {HTMLElement} el
 * @param {string} typeKey
 */
export async function renderFields(el, typeKey) {
  const [schema, retired] = await Promise.all([freshSchema(), /** @type {Promise<Retired>} */ (api("GET", "/schema/retired"))]);
  const type = schema.entityTypes.find((x) => x.key === typeKey);
  if (!type) {
    render(el, h("p", {}, t("notFound.title")), h("p", {}, h("a", { href: "/admin/types" }, t("admin.backToTypes"))));
    return;
  }
  const redraw = () => reload(el, () => renderFields(el, typeKey));
  const own = type.fields.filter((f) => !f.builtin);
  const filterable = filterableSwitches(type, /** @type {{ jobs: FieldJob[] }} */ (await api("GET", `/schema/jobs?entityType=${encodeURIComponent(type.key)}`)).jobs, redraw);
  const move = async (/** @type {number} */ i, /** @type {number} */ by) => {
    const order = own.map((f) => f.key);
    order.splice(i + by, 0, ...order.splice(i, 1));
    await api("PUT", `/schema/entity-types/${type.key}/field-order`, { fields: order });
    redraw();
  };
  render(
    el,
    h(
      "p",
      { class: "ct-admin__links" },
      h("a", { href: "/admin/types" }, t("admin.backToTypes")),
      // What the type's record page shows in its activity (ADR-0079).
      h("a", { href: `/admin/feeds?type=${encodeURIComponent(type.key)}` }, t("admin.typeFeed")),
    ),
    h(
      "div",
      { class: "ct-admin__bar" },
      h("h2", { class: "ct-section-title" }, t("admin.fieldsOf", { name: type.labelPlural })),
      button(t("admin.addField"), () => void addField(schema, type).then((ok) => ok && redraw()), "ct-button--primary"),
    ),
    h(
      "ul",
      { class: "ct-list" },
      // The type's own fields in their order, system fields after them.
      [...own, ...type.fields.filter((f) => f.builtin)].map((f) => {
        const i = own.indexOf(f);
        return h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, f.label),
            h("code", { class: "ct-muted" }, f.key),
            flags([
              typeLabel(f.type),
              f.computed ? t(f.settings?.formula !== undefined ? "formulaField.badge" : "queryField.badge") : "",
              f.builtin ? t("admin.builtin") : "",
              f.required ? t("admin.required") : "",
              f.unique ? t("admin.unique") : "",
              f.settings?.finance ? t("admin.financeBadge") : "",
              f.settings?.readOnly ? t("admin.readOnlyBadge") : "",
              f.builtin && f.filterable ? t("admin.filterable") : "",
              f.projectDefault === false && !f.alwaysOn ? t("admin.offInNewProjects") : "",
            ]),
            f.type === "enum" || f.type === "multi_enum" || f.type === "status" ? h("span", { class: "ct-muted ct-admin__choices" }, choicesOf(schema, f).map((c) => c.label ?? c.key).join(", ")) : null,
            f.targets ? h("span", { class: "ct-muted ct-admin__choices" }, t("admin.linksTo", { types: f.targets.join(", ") })) : null,
            f.settings?.query ? h("span", { class: "ct-muted ct-admin__choices" }, querySummary(schema, f.settings.query)) : null,
            typeof f.settings?.formula === "string" ? h("code", { class: "ct-muted ct-admin__choices" }, f.settings.formula) : null,
            f.builtin || f.computed ? null : filterable.status(f),
          ),
          f.builtin
            ? // A system column: its label and translations only (ADR-0122).
              h("div", { class: "ct-admin__actions" }, button(t("admin.edit"), () => void editSystemField(schema, type, f).then((ok) => ok && redraw())))
            : h(
                "div",
                { class: "ct-admin__actions" },
                // A query field is not stored, so it has no storage to move (ADR-0070).
                f.computed ? null : filterable.box(f),
                // Hidden while the list is searched: a move would pass rows that are not shown (admin-list-search.js).
                h("button", { type: "button", class: "ct-button ct-button--quiet", "data-reorder": "", "aria-label": t("form.moveUp"), disabled: i === 0, onclick: () => void move(i, -1) }, "↑"),
                h("button", { type: "button", class: "ct-button ct-button--quiet", "data-reorder": "", "aria-label": t("form.moveDown"), disabled: i === own.length - 1, onclick: () => void move(i, 1) }, "↓"),
                button(t("admin.edit"), () =>
                  void (f.settings?.formula !== undefined
                    ? editFormulaField(schema, type, f, typeLabel, projectDefaultInput)
                    : f.computed
                      ? editQueryField(schema, type, f, typeLabel, projectDefaultInput)
                      : editField(schema, type, f)
                  ).then((ok) => ok && redraw()),
                ),
                type.displayField === f.key
                  ? null
                  : button(t("admin.retire"), () =>
                      void confirmAction(t("admin.retireFieldTitle", { name: f.label }), t("admin.retireFieldText"), t("admin.retire"), () =>
                        api("POST", `/schema/entity-types/${type.key}/fields/${f.key}/retire`),
                      ).then((ok) => ok && redraw()),
                    ),
              ),
        );
      }),
    ),
    retiredList(
      retired.fields.filter((r) => r.entityType === type.key).map((r) => ({ label: r.label, key: r.key, restore: () => api("POST", `/schema/entity-types/${type.key}/fields/${r.key}/restore`) })),
      redraw,
    ),
  );
}

/**
 * The "Fast filters" switch of each field and the state of its storage move (ADR-0008): switching starts a background
 * job, which is polled while the page shows it. The switch is locked while its field's job runs; a failed job shows
 * its error until the next try. When a job finishes, the list is drawn again with the field's new storage.
 * @param {EntityType} type
 * @param {FieldJob[]} newest the newest job of each field
 * @param {() => void} redraw
 */
function filterableSwitches(type, newest, redraw) {
  const jobs = jobsByField(newest);
  /** @type {Map<string, { field: Field, box: HTMLInputElement, status: HTMLElement }>} */
  const rows = new Map();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {string | null} a polling failure, shown on the running jobs until a poll succeeds */
  let pollError = null;

  const row = (/** @type {Field} */ field) => {
    let r = rows.get(field.key);
    if (!r) {
      const box = h("input", { type: "checkbox", checked: field.filterable, onchange: () => void toggle(field, box) });
      const status = h("span", { class: "ct-admin__job", role: "status" });
      r = { field, box, status };
      rows.set(field.key, r);
    }
    return r;
  };
  const show = (/** @type {string} */ key) => {
    const r = rows.get(key);
    if (!r) return;
    const job = jobs.get(key);
    const block = filterableBlock(r.field, job);
    r.box.disabled = block !== null;
    r.box.title = block ? t(block) : "";
    const text = job ? jobText(job) : null;
    r.status.className = job?.state === "failed" ? "ct-admin__job ct-form__error" : "ct-admin__job ct-muted";
    r.status.textContent = text ? t(text.key, text.params) + (pollError && job && jobRunning(job) ? ` ${pollError}` : "") : "";
  };
  // Stops by itself once the page no longer shows these switches (another page, or the list drawn again).
  const visible = () => [...rows.values()].some((r) => r.box.isConnected);
  const schedule = () => {
    if (timer === undefined && [...jobs.values()].some(jobRunning)) timer = setTimeout(poll, JOB_POLL_MS);
  };
  const poll = async () => {
    timer = undefined;
    if (!visible()) return;
    let finished = false;
    try {
      for (const job of [...jobs.values()].filter(jobRunning)) {
        /** @type {FieldJob} */
        const next = await api("GET", `/schema/jobs/${job.id}`);
        jobs.set(job.field, next);
        // A promote job can fail in cleanup after the field was already switched, so a failure redraws too.
        if (next.state === "done" || next.state === "failed") finished = true;
      }
      pollError = null;
    } catch (e) {
      pollError = errorText(e);
    }
    if (!visible()) return;
    if (finished) {
      redraw();
      return;
    }
    for (const key of rows.keys()) show(key);
    schedule();
  };
  const toggle = async (/** @type {Field} */ field, /** @type {HTMLInputElement} */ box) => {
    const on = box.checked;
    box.checked = !on;
    const ok = await openForm({
      title: t(on ? "admin.filterableOnTitle" : "admin.filterableOffTitle", { name: field.label }),
      fields: [{ key: "text", label: t(on ? "admin.filterableOnText" : "admin.filterableOffText"), type: "note" }],
      submitLabel: t(on ? "admin.filterableOn" : "admin.filterableOff"),
      submit: async () => {
        /** @type {FieldJob} */
        const job = await api("POST", `/schema/entity-types/${type.key}/fields/${field.key}/filterable`, { filterable: on });
        jobs.set(field.key, job);
      },
    });
    if (!ok) return;
    show(field.key);
    schedule();
  };
  schedule();
  return {
    /** @param {Field} field */
    box: (field) => {
      const r = row(field);
      show(field.key);
      return h("label", { class: "ct-check ct-admin__filterable" }, r.box, t("admin.filterable"));
    },
    /** @param {Field} field */
    status: (field) => {
      const r = row(field);
      show(field.key);
      return r.status;
    },
  };
}

/**
 * Inputs for the settings a field type takes when it is created.
 * @param {Schema} schema
 * @param {string} fieldType
 * @returns {import("../lib/form.js").FormField[]}
 */
function settingsInputs(schema, fieldType) {
  /** @type {(element?: HTMLElement) => import("../lib/schema.js").Choice[]} */
  let choices = () => [];
  const inputs = typeSettingsInputs(schema, fieldType, (read) => (choices = read));
  const allTypes = () => schema.entityTypes.map((x) => x.key);
  const input = defaultInput(schema, fieldType, undefined, { choices: (el) => choices(el), targets: allTypes });
  return input ? [...inputs, input] : inputs;
}

/**
 * @param {Schema} schema
 * @param {string} fieldType
 * @param {(read: (element?: HTMLElement) => import("../lib/schema.js").Choice[]) => void} choicesFrom tells the default input where the choices are edited
 * @returns {import("../lib/form.js").FormField[]}
 */
function typeSettingsInputs(schema, fieldType, choicesFrom) {
  switch (fieldType) {
    case "enum":
    case "multi_enum": {
      const editor = choicesEditor([]);
      choicesFrom(() => editor.read());
      return [{ key: "values", label: t("admin.choices"), type: "custom", element: editor.element, read: editor.read }];
    }
    case "status":
      // The statuses of the list chosen in the same dialog (form.js gives each input the id ct-form-<key>).
      choicesFrom((el) => {
        const list = /** @type {HTMLSelectElement | null | undefined} */ (el?.closest("form")?.querySelector("#ct-form-statusList"));
        return (list && schema.statusLists[list.value]?.statuses) || [];
      });
      return [
        {
          key: "statusList",
          label: t("admin.statusList"),
          type: "select",
          required: true,
          options: Object.entries(schema.statusLists).map(([key, l]) => ({ value: key, label: l.label })),
        },
      ];
    case "entity":
    case "multi_entity":
      return [{ key: "targets", label: t("admin.targets"), type: "checks", options: schema.entityTypes.map((x) => ({ value: x.key, label: x.label })) }];
    case "number":
      return [{ key: "decimals", label: t("admin.decimals"), type: "number", value: 0 }];
    case "currency":
      return [
        { key: "currency", label: t("admin.currency"), type: "text", value: "USD", required: true },
        { key: "decimals", label: t("admin.decimals"), type: "number", value: 2 },
      ];
    case "timecode":
      return [{ key: "fps", label: t("admin.fps"), type: "number", value: 24, required: true }];
    default:
      return [];
  }
}

/**
 * The "Default value" input of a field (ADR-0030), or null for types that take none. Choices and link targets come
 * from functions, because in the add dialog they are edited in the same form; the lists are refreshed when the
 * administrator reaches for the input.
 * @param {Schema} schema
 * @param {string} fieldType
 * @param {unknown} stored the current `settings.default`
 * @param {{ choices: (element?: HTMLElement) => import("../lib/schema.js").Choice[], targets: () => string[] }} from
 * @returns {import("../lib/form.js").FormField | null}
 */
function defaultInput(schema, fieldType, stored, from) {
  const kind = defaultKind(fieldType);
  if (!kind) return null;
  // A stored default the inputs cannot show (a hidden choice, a link to a type no longer offered) is shown as "keep".
  const shown = stored === undefined || stored === null || defaultShown(fieldType, stored, from.choices(), from.targets());
  const start = shown ? defaultToForm(fieldType, stored) : { mode: /** @type {const} */ ("keep"), value: stored };
  const keepText = () => t("admin.defaultKeep", { value: JSON.stringify(stored) });
  const label = t("admin.default");
  /** @param {[string, string][]} modes */
  const modeSelect = (modes) =>
    h(
      "select",
      { class: "ct-input", "aria-label": label },
      [...modes, ...(start.mode === "keep" ? [/** @type {[string, string]} */ (["keep", keepText()])] : [])].map(([value, text]) =>
        h("option", { value, selected: value === start.mode }, text),
      ),
    );
  /**
   * Redraws `el` from `items` when they changed since the last time.
   * @param {HTMLElement} el
   * @param {() => string[]} keys
   * @param {() => void} draw
   */
  const refreshing = (el, keys, draw) => {
    let shown = "";
    const refresh = () => {
      const now = JSON.stringify(keys());
      if (now !== shown) {
        shown = now;
        draw();
      }
    };
    el.addEventListener("focusin", refresh);
    el.addEventListener("pointerdown", refresh);
    return refresh;
  };
  /** @type {HTMLElement} */
  let element;
  /** @type {() => import("../lib/field-defaults.js").DefaultForm} */
  let read;
  switch (kind) {
    case "text":
    case "number":
    case "duration":
    case "tags": {
      const input = h("input", {
        class: "ct-input",
        type: kind === "number" ? "number" : "text",
        step: kind === "number" ? "any" : null,
        "aria-label": label,
        placeholder: kind === "tags" ? t("admin.defaultTagsPlaceholder") : kind === "duration" ? t("field.durationHint") : null,
        autocomplete: "off",
        value: start.mode === "value" ? String(start.value) : null,
      });
      element = input;
      read = () => ({ mode: "value", value: input.value });
      break;
    }
    case "checkbox": {
      const value = start.mode === "value" ? String(start.value) : "";
      const select = h(
        "select",
        { class: "ct-input", "aria-label": label },
        [
          ["", t("admin.defaultNone")],
          ["true", t("admin.defaultOn")],
          ["false", t("admin.defaultOff")],
        ].map(([v, text]) => h("option", { value: v, selected: v === value }, text)),
      );
      element = select;
      read = () => (select.value === "" ? { mode: "none" } : { mode: "value", value: select.value === "true" });
      break;
    }
    case "choice": {
      const select = h("select", { class: "ct-input", "aria-label": label });
      // Choice keys start with a letter, so "@keep" cannot be one.
      let chosen = start.mode === "value" ? String(start.value) : start.mode === "keep" ? "@keep" : "";
      const choices = () => defaultChoices(from.choices(select));
      const refresh = refreshing(select, () => choices().map((c) => `${c.key}:${c.label ?? ""}`), () => {
        if (select.options.length) chosen = select.value;
        render(
          select,
          h("option", { value: "" }, t("admin.defaultNone")),
          choices().map((c) => h("option", { value: c.key, selected: c.key === chosen }, c.label || c.key)),
          start.mode === "keep" ? h("option", { value: "@keep", selected: chosen === "@keep" }, keepText()) : null,
        );
      });
      refresh();
      element = select;
      read = () => (select.value === "@keep" ? { mode: "keep", value: stored } : { mode: "value", value: select.value });
      break;
    }
    case "multi": {
      const box = h("div", { class: "ct-form__checks" });
      let chosen = new Set(start.mode === "value" && Array.isArray(start.value) ? start.value : []);
      const checked = () => [...box.querySelectorAll("input:checked")].map((x) => /** @type {HTMLInputElement} */ (x).value);
      const choices = () => defaultChoices(from.choices(box));
      let drawn = false;
      const refresh = refreshing(box, () => choices().map((c) => `${c.key}:${c.label ?? ""}`), () => {
        if (drawn) chosen = new Set(checked());
        drawn = true;
        const list = choices();
        render(box, list.length ? list.map((c) => h("label", { class: "ct-check" }, h("input", { type: "checkbox", value: c.key, checked: chosen.has(c.key) }), c.label || c.key)) : h("span", { class: "ct-muted" }, t("admin.defaultNoChoices")));
      });
      refresh();
      // The stored default holds a hidden choice: it is kept until a box is ticked or cleared (see below).
      element = start.mode === "keep" ? h("div", { class: "ct-choices" }, h("span", { class: "ct-muted" }, keepText()), box) : box;
      read = () => ({ mode: "value", value: checked() });
      break;
    }
    case "date":
    case "datetime": {
      const dynamic = kind === "date" ? "today" : "now";
      const select = modeSelect([
        ["none", t("admin.defaultNone")],
        [dynamic, t(kind === "date" ? "admin.defaultToday" : "admin.defaultNow")],
      ]);
      element = select;
      read = () => ({ mode: /** @type {any} */ (select.value), value: start.value });
      break;
    }
    case "link": {
      const mode = modeSelect([
        ["none", t("admin.defaultNone")],
        ["me", t("admin.defaultMe")],
        ["record", t("admin.defaultRecord")],
      ]);
      const target = h("select", { class: "ct-input", "aria-label": t("admin.defaultRecordType") });
      let chosenTarget = start.target ?? "";
      const refresh = refreshing(target, () => from.targets(), () => {
        if (target.options.length) chosenTarget = target.value;
        render(target, from.targets().map((key) => h("option", { value: key, selected: key === chosenTarget }, schema.entityTypes.find((x) => x.key === key)?.label ?? key)));
      });
      refresh();
      const id = h("input", { class: "ct-input", type: "number", min: "1", step: "1", "aria-label": t("admin.defaultRecordId"), placeholder: t("admin.defaultRecordId"), value: start.id ?? null });
      const record = h("div", { class: "ct-choices" }, target, id);
      const show = () => (record.hidden = mode.value !== "record");
      mode.addEventListener("change", show);
      show();
      element = h("div", { class: "ct-choices" }, mode, record);
      read = () => ({ mode: /** @type {any} */ (mode.value), target: target.value, id: id.value, value: start.value });
      break;
    }
  }
  // Until the administrator touches the input, the stored default is sent back as it is (and so not sent at all).
  let touched = false;
  const touch = () => (touched = true);
  element.addEventListener("input", touch);
  element.addEventListener("change", touch);
  const readInput = read;
  return { key: "default", label, hint: t("admin.defaultHint"), type: "custom", element, read: () => (touched ? readInput() : { mode: "keep", value: stored ?? null }) };
}

/**
 * The default to send from the form's value; throws a FormError for input that cannot be one.
 * @param {string} fieldType
 * @param {import("../lib/field-defaults.js").DefaultForm | undefined} form
 */
function defaultFrom(fieldType, form) {
  if (!form) return null;
  const r = formToDefault(fieldType, form);
  if (!r.ok) throw new FormError(t(r.error));
  return r.value;
}

/**
 * Settings from the form values, with the types the server expects.
 * @param {string} fieldType
 * @param {Record<string, any>} v
 */
function settingsFrom(fieldType, v) {
  /** @type {Record<string, unknown>} */
  const s = {};
  if (Array.isArray(v.values)) s.values = v.values;
  if (v.statusList) s.statusList = v.statusList;
  if (Array.isArray(v.targets)) {
    if (v.targets.length === 0) throw new FormError(t("admin.targetsRequired"));
    s.targets = v.targets;
  }
  if (typeof v.decimals === "number") s.decimals = v.decimals;
  if (typeof v.currency === "string" && v.currency) s.currency = v.currency.trim().toUpperCase();
  if (typeof v.fps === "number") s.fps = v.fps;
  if ((fieldType === "enum" || fieldType === "multi_enum") && !(Array.isArray(s.values) && s.values.length > 0)) throw new FormError(t("admin.choicesRequired"));
  return s;
}

/**
 * Two steps: the field type first, because the settings depend on it.
 * @param {Schema} schema
 * @param {EntityType} type
 */
export async function addField(schema, type) {
  let fieldType = "";
  const picked = await openForm({
    title: t("admin.addField"),
    submitLabel: t("admin.next"),
    fields: [
      {
        key: "type",
        label: t("admin.fieldTypeQuestion"),
        type: "select",
        options: [...FIELD_TYPES.map((x) => ({ value: x, label: typeLabel(x) })), { value: QUERY_CHOICE, label: t("queryField.choice") }, { value: FORMULA_CHOICE, label: t("formulaField.choice") }],
      },
    ],
    submit: async (v) => {
      fieldType = v.type;
    },
  });
  if (!picked) return false;
  if (fieldType === QUERY_CHOICE) return addQueryField(schema, type, typeLabel, projectDefaultInput);
  if (fieldType === FORMULA_CHOICE) return addFormulaField(schema, type, typeLabel, projectDefaultInput);
  return openForm({
    title: t("admin.addFieldOfType", { type: typeLabel(fieldType) }),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true },
      namesField("names", undefined, () => "", t("admin.label")),
      { key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") },
      { key: "description", label: t("admin.description"), type: "textarea" },
      { key: "required", label: t("admin.requiredQuestion"), type: "checkbox" },
      // Types the server never makes filterable get no box, and are sent as not filterable.
      ...(NOT_FILTERABLE.has(fieldType) ? [] : [{ key: "filterable", label: t("admin.filterableQuestion"), type: /** @type {const} */ ("checkbox"), value: true, hint: t("admin.filterableHint") }]),
      ...projectDefaultInput(type, true),
      ...settingsInputs(schema, fieldType),
      ...moneyFlagInputs(null),
    ],
    submit: (v) => {
      const settings = settingsFrom(fieldType, v);
      const value = defaultFrom(fieldType, v.default);
      if (value !== null) settings.default = value;
      if (v.finance) settings.finance = true;
      if (v.readOnly) settings.readOnly = true;
      return api("POST", `/schema/entity-types/${type.key}/fields`, {
        key: v.key.trim(),
        label: v.label.trim(),
        ...newNames("names", v.names),
        type: fieldType,
        required: v.required,
        filterable: NOT_FILTERABLE.has(fieldType) ? false : v.filterable,
        ...(type.projectScoped && v.projectDefault === false ? { projectDefault: false } : {}),
        ...(v.description ? { description: v.description } : {}),
        ...(Object.keys(settings).length ? { settings } : {}),
      });
    },
  });
}

/**
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {Field} field
 */
export async function editField(schema, type, field) {
  // A page's schema has names in the page's language; the editor saves names as stored (ADR-0119).
  if (schema.language !== null && schema.language !== undefined) {
    schema = await editorSchema();
    const stored = schema.entityTypes.find((x) => x.key === type.key);
    const storedField = stored?.fields.find((x) => x.key === field.key);
    if (!stored || !storedField) return false;
    type = stored;
    field = storedField;
  }
  /** @type {import("../lib/form.js").FormField[]} */
  const extra = [];
  /** @type {() => import("../lib/schema.js").Choice[]} */
  let choices = () => choicesOf(schema, field);
  if (field.type === "enum" || field.type === "multi_enum") {
    const editor = choicesEditor(field.settings?.values ?? []);
    choices = () => editor.read();
    extra.push({ key: "values", label: t("admin.choices"), type: "custom", element: editor.element, read: editor.read });
  } else if (field.type === "entity" || field.type === "multi_entity") {
    extra.push({ key: "targets", label: t("admin.targetsAddOnly"), type: "checks", value: field.targets ?? [], options: schema.entityTypes.map((x) => ({ value: x.key, label: x.label })) });
  } else if (field.type === "number" || field.type === "currency") {
    extra.push({ key: "decimals", label: t("admin.decimals"), type: "number", value: field.settings?.decimals ?? null });
    // A new code relabels the amounts; nothing converts them (ADR-0088).
    if (field.type === "currency") extra.push({ key: "currency", label: t("admin.currency"), type: "text", value: field.settings?.currency ?? "", hint: t("admin.currencyChangeHint") });
  } else if (field.type === "timecode") {
    extra.push({ key: "fps", label: t("admin.fps"), type: "number", value: field.settings?.fps ?? 24 });
  }
  // A status or choice field's value suggested from its linked records (ADR-0058).
  if (field.type === "status" || field.type === "enum") {
    const rollup = rollupEditor(schema, type, field, () => choices());
    extra.push({ key: "rollup", label: t("rollup.section"), type: "custom", section: true, element: rollup.element, read: rollup.read });
  }
  const before = field.settings?.default;
  const defaultField = defaultInput(schema, field.type, before, { choices: () => choices(), targets: () => field.targets ?? [] });
  if (defaultField) extra.push(defaultField);
  return openForm({
    title: t("admin.editField", { name: field.label }),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true, value: field.label },
      namesField("names", field.names, () => field.label, t("admin.label")),
      { key: "description", label: t("admin.description"), type: "textarea", value: field.description },
      { key: "required", label: t("admin.requiredQuestion"), type: "checkbox", value: field.required },
      { key: "unique", label: t("admin.uniqueQuestion"), type: "checkbox", value: field.unique },
      ...(field.projectDefault === undefined ? [] : projectDefaultInput(type, field.projectDefault)),
      ...extra,
      ...moneyFlagInputs(field),
    ],
    submit: (v) => {
      const settings = settingsFrom(field.type, v);
      // Sent only when changed; false removes the flag.
      for (const k of /** @type {const} */ (["finance", "readOnly"])) if (v[k] !== undefined && v[k] !== (field.settings?.[k] === true)) settings[k] = v[k];
      // Sent only when changed, so an unchanged default is not checked again; null removes it.
      const value = defaultFrom(field.type, v.default);
      if (defaultField && !sameDefault(value, before)) settings.default = value;
      // Sent only when changed; null removes the rule.
      if (v.rollup !== undefined) settings.rollup = v.rollup;
      return api("PATCH", `/schema/entity-types/${type.key}/fields/${field.key}`, {
        label: v.label,
        ...changedNames("names", field.names, v.names),
        description: v.description,
        required: v.required,
        unique: v.unique,
        // Sent only when changed: an always-used field keeps its value without being checked again.
        ...(v.projectDefault !== undefined && v.projectDefault !== field.projectDefault ? { projectDefault: v.projectDefault } : {}),
        ...(Object.keys(settings).length ? { settings } : {}),
      });
    },
  });
}

/**
 * A system column's name on one type (ADR-0122): the label and its translations, nothing else of it can change.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {Field} field
 */
export async function editSystemField(schema, type, field) {
  // A page's schema has names in the page's language; the editor saves names as stored (ADR-0119).
  if (schema.language !== null && schema.language !== undefined) {
    schema = await editorSchema();
    const storedField = schema.entityTypes.find((x) => x.key === type.key)?.fields.find((x) => x.key === field.key);
    if (!storedField) return false;
    field = storedField;
  }
  return openForm({
    title: t("admin.editField", { name: field.label }),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true, value: field.label, hint: t("admin.systemFieldHint") },
      namesField("names", field.names, () => field.label, t("admin.label")),
    ],
    submit: (v) => {
      // Only what changed: an untouched name stays built in, following later renames (ADR-0122).
      const body = { ...(v.label !== field.label ? { label: v.label } : {}), ...changedNames("names", field.names, v.names) };
      return Object.keys(body).length ? api("PATCH", `/schema/entity-types/${type.key}/fields/${field.key}`, body) : Promise.resolve();
    },
  });
}

/**
 * The finance and read-only switches (ADR-0088). A finance field reaches only administrators and finance holders; a
 * read-only field is written by the server only (a time log's cost). Built-in and computed fields get neither.
 * @param {Field | null} field the field edited, null when adding one
 * @returns {import("../lib/form.js").FormField[]}
 */
function moneyFlagInputs(field) {
  if (field?.builtin || field?.computed) return [];
  return [
    { key: "finance", label: t("admin.financeQuestion"), hint: t("admin.financeHint"), type: "checkbox", value: field?.settings?.finance === true },
    { key: "readOnly", label: t("admin.readOnlyQuestion"), hint: t("admin.readOnlyHint"), type: "checkbox", value: field?.settings?.readOnly === true },
  ];
}

/**
 * "Shown in new projects by default" for fields of project-scoped types (ADR-0031); nothing for studio-wide types.
 * @param {EntityType} type
 * @param {boolean} value
 * @returns {import("../lib/form.js").FormField[]}
 */
function projectDefaultInput(type, value) {
  if (!type.projectScoped) return [];
  return [{ key: "projectDefault", label: t("admin.fieldProjectDefaultQuestion"), hint: t("admin.fieldProjectDefaultHint"), type: "checkbox", value }];
}

// --- Status lists -------------------------------------------------------------------------------

/** @param {HTMLElement} el */
export async function renderStatusLists(el) {
  const schema = await freshSchema();
  const redraw = () => reload(el, () => renderStatusLists(el));
  render(
    el,
    h("div", { class: "ct-admin__bar" }, h("h2", { class: "ct-section-title" }, t("admin.statusLists")), button(t("admin.addStatusList"), () => void editStatusList(null).then((ok) => ok && redraw()), "ct-button--primary")),
    h(
      "ul",
      { class: "ct-list" },
      Object.entries(schema.statusLists).map(([key, list]) =>
        h(
          "li",
          { class: "ct-list__item ct-admin__item" },
          h(
            "div",
            { class: "ct-admin__main" },
            h("span", { class: "ct-admin__name" }, list.label),
            h("code", { class: "ct-muted" }, key),
            h(
              "span",
              { class: "ct-admin__statuses" },
              list.statuses.map((s) => {
                const chip = h("span", { class: s.hidden ? "ct-chip ct-chip--static ct-chip--hidden" : "ct-chip ct-chip--static" }, h("span", { class: "ct-chip__dot", "aria-hidden": "true" }), s.label ?? s.key);
                if (s.color) chip.style.setProperty("--ct-chip-color", s.color);
                return chip;
              }),
            ),
          ),
          h("div", { class: "ct-admin__actions" }, button(t("admin.edit"), () => void editStatusList({ key, ...list }).then((ok) => ok && redraw()))),
        ),
      ),
    ),
  );
}

/** @param {{ key: string, label: string, names?: import("../lib/schema.js").Names, statuses: import("../lib/form.js").ChoiceRow[] } | null} list */
function editStatusList(list) {
  const editor = choicesEditor(list?.statuses ?? []);
  return openForm({
    title: list ? t("admin.editStatusList", { name: list.label }) : t("admin.addStatusList"),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true, value: list?.label ?? "" },
      namesField("names", list?.names, () => list?.label ?? "", t("admin.label")),
      ...(list ? [] : [/** @type {import("../lib/form.js").FormField} */ ({ key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") })]),
      { key: "statuses", label: t("admin.statuses"), type: "custom", element: editor.element, read: editor.read },
    ],
    submit: (v) => {
      if (v.statuses.length === 0) throw new FormError(t("admin.choicesRequired"));
      return list
        ? api("PATCH", `/schema/status-lists/${list.key}`, { label: v.label, ...changedNames("names", list.names, v.names), statuses: v.statuses })
        : api("POST", "/schema/status-lists", { key: v.key.trim(), label: v.label, ...newNames("names", v.names), statuses: v.statuses });
    },
  });
}
