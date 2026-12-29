// Admin panel: query fields (ADR-0070), fields computed from the records that link to a record. The definition is
// picked from what the server would take (lib/query-fields.js); the filter uses the shared filter builder.

import { changedNames, namesField, newNames } from "../lib/schema-names.js";
import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError, openForm } from "../lib/form.js";
import { derivedType, describeSpec, fieldOptions, linkOptions, QUERY_OPS, sortOptions, sameSpec, specFrom, withoutComputed } from "../lib/query-fields.js";
import { editFilter } from "./ct-filter-dialog.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/query-fields.js").QuerySpec} QuerySpec
 */

/** @param {string} op */
export const opLabel = (op) => t(`queryField.op.${op}`);

/**
 * The definition in words, for the field list: "Count of Tasks by Link, filtered".
 * @param {Schema} schema
 * @param {QuerySpec} spec
 */
export function querySummary(schema, spec) {
  const d = describeSpec(schema, spec);
  if (d.op === "latest" && !d.field) {
    const text = t("queryField.summaryRecord", { type: d.type, via: d.via });
    return d.filtered ? `${text}, ${t("queryField.filtered")}` : text;
  }
  const text = d.field ? t("queryField.summaryOf", { op: opLabel(d.op), field: d.field, type: d.type, via: d.via }) : t("queryField.summary", { op: opLabel(d.op), type: d.type, via: d.via });
  return d.filtered ? `${text}, ${t("queryField.filtered")}` : text;
}

/**
 * The definition editor: link, operation, field, filter and, for "latest", the order. Each choice narrows the next to
 * what the server takes; the field type it gives is shown as it changes.
 * @param {Schema} schema
 * @param {EntityType} parent
 * @param {(type: string) => string} typeLabel
 * @param {QuerySpec} [initial]
 * @returns {{ element: HTMLElement, read: () => QuerySpec }}
 */
export function queryEditor(schema, parent, typeLabel, initial) {
  const links = linkOptions(schema, parent.key);
  // A stored link the form would not offer (made elsewhere, or no longer a fast filter) stays selectable as it is.
  if (initial && !links.some((l) => l.value === `${initial.type}.${initial.via}`))
    links.unshift({ value: `${initial.type}.${initial.via}`, type: initial.type, via: initial.via, typeLabel: describeSpec(schema, initial).type, fieldLabel: describeSpec(schema, initial).via });
  const state = {
    link: initial ? `${initial.type}.${initial.via}` : (links[0]?.value ?? ""),
    op: initial?.op ?? "count",
    field: initial?.field ?? "",
    /** @type {unknown} */
    filter: initial?.filter ?? null,
    sortField: initial?.sort?.[0]?.field ?? "",
    // A stored key without a direction is ascending, as the server reads it; a new one starts newest first.
    /** @type {string} */
    sortDir: initial?.sort?.[0] ? (initial.sort[0].dir ?? "asc") : "desc",
    /** Keys after the first, which the form does not show; kept while the first key stays. */
    sortRest: initial?.sort?.slice(1) ?? [],
  };
  const element = h("div", { class: "ct-form__rows ct-query-editor" });
  const child = () => state.link.split(".")[0] ?? "";
  const select = (/** @type {string} */ id, /** @type {string} */ label, /** @type {{ value: string, label: string }[]} */ options, /** @type {string} */ value, /** @type {(v: string) => void} */ set) =>
    h(
      "div",
      { class: "ct-form__field" },
      h("label", { class: "ct-label", for: id }, label),
      h(
        "select",
        { class: "ct-input", id, onchange: (/** @type {Event} */ e) => (set(/** @type {HTMLSelectElement} */ (e.target).value), draw()) },
        options.map((o) => h("option", { value: o.value, selected: o.value === value }, o.label)),
      ),
    );
  const draw = () => {
    if (!links.length) {
      render(element, h("p", { class: "ct-form__hint ct-muted", role: "status" }, t("queryField.noLinks", { type: parent.label })));
      return;
    }
    const fields = fieldOptions(schema, child(), /** @type {import("../lib/query-fields.js").QueryOp} */ (state.op));
    // "latest" may read the record itself (no field, ADR-0097), its first choice.
    if (state.op === "latest" && state.field && !fields.some((f) => f.key === state.field)) state.field = "";
    else if (state.op !== "count" && state.op !== "latest" && !fields.some((f) => f.key === state.field)) state.field = fields[0]?.key ?? "";
    const sorts = sortOptions(schema, child());
    const childType = schema.entityTypes.find((x) => x.key === child());
    const spec = specFrom(state);
    const type = spec ? derivedType(schema, spec) : null;
    render(
      element,
      select("ct-query-link", t("queryField.link"), links.map((l) => ({ value: l.value, label: t("queryField.linkOption", { type: l.typeLabel, field: l.fieldLabel }) })), state.link, (v) => {
        state.link = v;
        state.filter = null;
        state.sortField = "";
        state.sortRest = [];
      }),
      select("ct-query-op", t("queryField.op"), QUERY_OPS.map((op) => ({ value: op, label: opLabel(op) })), state.op, (v) => (state.op = /** @type {any} */ (v))),
      state.op === "count"
        ? null
        : state.op === "latest"
          ? select("ct-query-field", t("queryField.field"), [{ value: "", label: t("queryField.theRecord") }, ...fields.map((f) => ({ value: f.key, label: f.label }))], state.field, (v) => (state.field = v))
          : fields.length
          ? select("ct-query-field", t("queryField.field"), fields.map((f) => ({ value: f.key, label: f.label })), state.field, (v) => (state.field = v))
          : h("p", { class: "ct-form__error", role: "alert" }, t("queryField.noFields", { op: opLabel(state.op) })),
      state.op === "latest"
        ? [
            select("ct-query-sort", t("queryField.sortBy"), [{ value: "", label: t("queryField.sortNewest") }, ...sorts.map((f) => ({ value: f.key, label: f.label }))], state.sortField, (v) => ((state.sortField = v), (state.sortRest = []))),
            state.sortField
              ? select("ct-query-dir", t("queryField.sortDir"), [{ value: "desc", label: t("queryField.desc") }, { value: "asc", label: t("queryField.asc") }], state.sortDir, (v) => (state.sortDir = v))
              : null,
          ]
        : null,
      h(
        "div",
        { class: "ct-form__field" },
        h("span", { class: "ct-label" }, t("queryField.filter")),
        h(
          "div",
          { class: "ct-query-editor__row" },
          h("span", { class: "ct-muted" }, state.filter ? t("queryField.filterSet") : t("queryField.filterNone")),
          h(
            "button",
            {
              type: "button",
              class: "ct-button",
              disabled: !childType,
              onclick: async () => {
                if (!childType) return;
                const plain = withoutComputed(schema);
                const next = await editFilter({ schema: plain, type: plain.entityTypes.find((x) => x.key === childType.key) ?? childType, filter: state.filter });
                if (next === undefined) return;
                state.filter = next;
                draw();
              },
            },
            t("queryField.editFilter"),
          ),
          state.filter ? h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => ((state.filter = null), draw()) }, t("queryField.clearFilter")) : null,
        ),
      ),
      h("p", { class: "ct-form__hint ct-muted", role: "status" }, type ? t("queryField.gives", { type: typeLabel(type) }) : ""),
    );
  };
  draw();
  return {
    element,
    read: () => {
      const spec = specFrom(state);
      if (!links.length) throw new FormError(t("queryField.noLinks", { type: parent.label }));
      if (!spec) throw new FormError(t("queryField.incomplete"));
      return spec;
    },
  };
}

/**
 * Adds a query field to a type.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {(type: string) => string} typeLabel
 * @param {(type: EntityType, value: boolean) => import("../lib/form.js").FormField[]} projectDefaultInput
 */
export function addQueryField(schema, type, typeLabel, projectDefaultInput) {
  const editor = queryEditor(schema, type, typeLabel);
  return openForm({
    title: t("queryField.add"),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true },
        namesField("names", undefined, () => "", t("admin.label")),
      { key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") },
      { key: "description", label: t("admin.description"), type: "textarea" },
      ...projectDefaultInput(type, true),
      { key: "query", label: t("queryField.definition"), type: "custom", section: true, element: editor.element, read: editor.read },
    ],
    submit: (v) =>
      api("POST", `/schema/entity-types/${type.key}/fields`, {
        key: v.key.trim(),
        label: v.label.trim(),
        ...newNames("names", v.names),
        ...(type.projectScoped && v.projectDefault === false ? { projectDefault: false } : {}),
        ...(v.description ? { description: v.description } : {}),
        settings: { query: v.query },
      }),
  });
}

/**
 * Edits a query field: its label, description and definition (the type follows the definition).
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {Field} field
 * @param {(type: string) => string} typeLabel
 * @param {(type: EntityType, value: boolean) => import("../lib/form.js").FormField[]} projectDefaultInput
 */
export function editQueryField(schema, type, field, typeLabel, projectDefaultInput) {
  const before = field.settings?.query;
  const editor = queryEditor(schema, type, typeLabel, before);
  return openForm({
    title: t("admin.editField", { name: field.label }),
    fields: [
      { key: "label", label: t("admin.label"), type: "text", required: true, value: field.label },
        namesField("names", field.names, () => field.label, t("admin.label")),
      { key: "description", label: t("admin.description"), type: "textarea", value: field.description },
      ...(field.projectDefault === undefined ? [] : projectDefaultInput(type, field.projectDefault)),
      { key: "query", label: t("queryField.definition"), type: "custom", section: true, element: editor.element, read: editor.read },
    ],
    submit: (v) =>
      api("PATCH", `/schema/entity-types/${type.key}/fields/${field.key}`, {
        label: v.label,
        ...changedNames("names", field.names, v.names),
        description: v.description,
        ...(v.projectDefault !== undefined && v.projectDefault !== field.projectDefault ? { projectDefault: v.projectDefault } : {}),
        // Sent only when changed, so an unchanged definition is not checked again.
        ...(sameSpec(/** @type {QuerySpec} */ (v.query), before) ? {} : { settings: { query: v.query } }),
      }),
  });
}
