// "Shared layout…" on a record page (ADR-0069): for people who may set layouts, the record page or create form layout
// of one slot (a role or everyone, this project or all projects). Sections of fields are edited here; a page layout
// also takes the header fields and tabs of the page as the person has arranged them. Saving replaces the slot; Clear
// empties it.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { errorText } from "../../lib/form.js";
import { moveItem, moveSection, placeField } from "../../lib/record-layout.js";
import { forgetSharedLayouts } from "../../lib/shared-layouts.js";
import { iconButton } from "../../ui/controls.js";
import { icon } from "../../ui/icons.js";

/**
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/record-layout.js").LayoutSection} LayoutSection
 * @typedef {import("../../lib/record-layout.js").SharedLayout} SharedLayout
 * @typedef {{ key: string, name: string }} RoleOption
 * @typedef {{ entityType: string, kind: "page" | "form", project: number | null, role: RoleOption | null, layout: SharedLayout, setAt: string }} LayoutRow
 * @typedef {{ layouts: LayoutRow[], roles: RoleOption[], studio: boolean }} LayoutList
 */

/**
 * The fields a kind of layout can place: the record page shows every field but the name; the form takes values for
 * fields that are not system fields.
 * @param {EntityType} type
 * @param {"page" | "form"} kind
 * @returns {Field[]}
 */
export function layoutCandidates(type, kind) {
  return type.fields.filter((f) => f.key !== type.displayField && (kind === "page" || !f.builtin));
}

/**
 * The editor of a slot's sections: titles, folding, order, and which fields each holds.
 * @param {{ fields: () => Field[], get: () => LayoutSection[], set: (s: LayoutSection[]) => void }} o
 */
function sectionsEditor(o) {
  const el = h("div", { class: "ct-layout-editor__sections" });
  const draw = () => {
    const sections = o.get();
    const fields = o.fields();
    const label = (/** @type {string} */ key) => fields.find((f) => f.key === key)?.label ?? key;
    const placed = new Set(sections.flatMap((s) => s.fields));
    const free = fields.filter((f) => !placed.has(f.key));
    const change = (/** @type {LayoutSection[]} */ next) => {
      o.set(next);
      draw();
    };
    render(
      el,
      sections.map((s, i) =>
        h(
          "fieldset",
          { class: "ct-layout-editor__section" },
          h("legend", { class: "ct-visually-hidden" }, t("sharedLayout.sectionN", { n: i + 1 })),
          h(
            "div",
            { class: "ct-layout-editor__section-head" },
            h("input", {
              class: "ct-input ct-layout-editor__title",
              type: "text",
              maxlength: 100,
              value: s.title ?? "",
              placeholder: t("sharedLayout.sectionTitle"),
              "aria-label": t("sharedLayout.sectionTitle"),
              // Enter does not save the whole layout from a title box.
              onkeydown: (/** @type {Event} */ e) => {
                if (/** @type {KeyboardEvent} */ (e).key === "Enter") e.preventDefault();
              },
              // Typing keeps focus: the draft changes without a redraw.
              oninput: (/** @type {Event} */ e) => o.set(o.get().map((x, j) => (j === i ? { ...x, title: /** @type {HTMLInputElement} */ (e.target).value || null } : x))),
            }),
            h(
              "label",
              { class: "ct-check" },
              h("input", { type: "checkbox", checked: Boolean(s.collapsed), onchange: (/** @type {Event} */ e) => change(o.get().map((x, j) => (j === i ? { ...x, collapsed: /** @type {HTMLInputElement} */ (e.target).checked } : x))) }),
              t("sharedLayout.collapsed"),
            ),
            iconButton({ icon: "arrow-up", label: t("sharedLayout.sectionUp"), onclick: () => change(moveSection(o.get(), i, -1)) }),
            iconButton({ icon: "arrow-down", label: t("sharedLayout.sectionDown"), onclick: () => change(moveSection(o.get(), i, 1)) }),
            iconButton({ icon: "trash", label: t("sharedLayout.sectionRemove"), onclick: () => change(o.get().filter((_, j) => j !== i)) }),
          ),
          s.fields.length
            ? h(
                "ul",
                { class: "ct-layout-editor__fields" },
                s.fields.map((key) =>
                  h(
                    "li",
                    { class: "ct-layout-editor__field" },
                    h("span", { class: "ct-layout-editor__field-name" }, label(key)),
                    iconButton({ icon: "arrow-up", label: t("sharedLayout.fieldUp", { field: label(key) }), onclick: () => change(o.get().map((x, j) => (j === i ? { ...x, fields: moveItem(x.fields, key, -1) } : x))) }),
                    iconButton({ icon: "arrow-down", label: t("sharedLayout.fieldDown", { field: label(key) }), onclick: () => change(o.get().map((x, j) => (j === i ? { ...x, fields: moveItem(x.fields, key, 1) } : x))) }),
                    iconButton({ icon: "x", label: t("sharedLayout.fieldRemove", { field: label(key) }), onclick: () => change(placeField(o.get(), key, -1)) }),
                  ),
                ),
              )
            : h("p", { class: "ct-muted ct-layout-editor__empty" }, t("sharedLayout.sectionEmpty")),
          free.length
            ? h(
                "select",
                {
                  class: "ct-input ct-layout-editor__add",
                  "aria-label": t("sharedLayout.addField"),
                  onchange: (/** @type {Event} */ e) => {
                    const key = /** @type {HTMLSelectElement} */ (e.target).value;
                    if (key) change(placeField(o.get(), key, i));
                  },
                },
                h("option", { value: "" }, t("sharedLayout.addField")),
                free.map((f) => h("option", { value: f.key }, f.label)),
              )
            : null,
        ),
      ),
      h("button", { type: "button", class: "ct-button", onclick: () => change([...o.get(), { title: null, fields: [] }]) }, icon("plus"), t("sharedLayout.addSection")),
    );
  };
  return { el, draw };
}

/**
 * Opens the dialog. Resolves when it closes, true when a slot was saved or cleared.
 * @param {{ type: EntityType, project: number | null, header: string[], tabs: string[], fieldLabel: (key: string) => string, tabLabel: (key: string) => string }} o
 * @returns {Promise<boolean>}
 */
export async function openSharedLayout(o) {
  const title = t("sharedLayout.title", { type: o.type.label });
  /** @type {LayoutList} */
  const list = await api("GET", `/record-layouts?type=${encodeURIComponent(o.type.key)}${o.project === null ? "" : `&project=${o.project}`}`);
  /** @type {"page" | "form"} */
  let kind = "page";
  /** @type {LayoutSection[]} */
  let sections = [];
  let changed = false;

  const kindSelect = h(
    "select",
    { class: "ct-input", id: "ct-layout-kind" },
    h("option", { value: "page" }, t("sharedLayout.kindPage")),
    h("option", { value: "form" }, t("sharedLayout.kindForm")),
  );
  const scopeSelect =
    o.project !== null && list.studio
      ? h("select", { class: "ct-input", id: "ct-layout-scope" }, h("option", { value: "project" }, t("viewDefaults.scopeProject")), h("option", { value: "studio" }, t("viewDefaults.scopeStudio")))
      : null;
  const roleSelect = h(
    "select",
    { class: "ct-input", id: "ct-layout-role" },
    h("option", { value: "" }, t("viewDefaults.everyone")),
    list.roles.map((r) => h("option", { value: r.key }, r.name)),
  );
  const withHeader = h("input", { type: "checkbox", checked: true });
  const headerRow = h(
    "div",
    { class: "ct-form__field" },
    h("label", { class: "ct-check" }, withHeader, t("sharedLayout.withHeader")),
    h(
      "p",
      { class: "ct-form__hint ct-muted" },
      t("sharedLayout.headerNow", {
        header: o.header.map(o.fieldLabel).join(", ") || t("sharedLayout.none"),
        tabs: o.tabs.map(o.tabLabel).join(", "),
      }),
    ),
  );
  const status = h("p", { class: "ct-muted ct-layout-editor__status", role: "status" });
  const hint = h("p", { class: "ct-form__hint ct-muted" });
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const editor = sectionsEditor({ fields: () => layoutCandidates(o.type, kind), get: () => sections, set: (s) => (sections = s) });
  const clearButton = h("button", { type: "button", class: "ct-button ct-button--danger" }, t("sharedLayout.clear"));
  const saveButton = h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("form.save"));

  const slot = () => ({
    kind,
    project: o.project === null || scopeSelect?.value === "studio" ? null : o.project,
    role: roleSelect.value || null,
  });
  const existing = () => {
    const s = slot();
    return list.layouts.find((l) => l.kind === s.kind && l.project === s.project && (l.role?.key ?? null) === s.role) ?? null;
  };
  // A new choice of slot shows what that slot holds.
  const pick = () => {
    kind = kindSelect.value === "form" ? "form" : "page";
    const row = existing();
    const fields = new Set(layoutCandidates(o.type, kind).map((f) => f.key));
    sections = (row?.layout.sections ?? []).map((s) => ({ ...s, fields: s.fields.filter((k) => fields.has(k)) }));
    headerRow.hidden = kind !== "page";
    withHeader.checked = !row || row.layout.headerFields !== undefined || row.layout.tabs !== undefined;
    status.textContent = row ? t("sharedLayout.slotSet", { at: new Date(row.setAt).toLocaleString() }) : t("sharedLayout.slotEmpty");
    hint.textContent = kind === "page" ? t("sharedLayout.otherHint") : t("sharedLayout.moreHint");
    clearButton.hidden = !row;
    error.textContent = "";
    editor.draw();
  };
  for (const s of [kindSelect, scopeSelect, roleSelect]) s?.addEventListener("change", pick);

  const dialog = h("dialog", { class: "ct-dialog ct-layout-editor", "aria-label": title });
  /** @param {SharedLayout | null} layout */
  const put = async (layout) => {
    saveButton.disabled = clearButton.disabled = true;
    error.textContent = "";
    try {
      await api("PUT", "/record-layouts", { entityType: o.type.key, ...slot(), layout });
      changed = true;
      forgetSharedLayouts();
      dialog.close();
    } catch (e) {
      error.textContent = errorText(e);
    } finally {
      saveButton.disabled = clearButton.disabled = false;
    }
  };
  clearButton.addEventListener("click", () => void put(null));
  render(
    dialog,
    h(
      "form",
      {
        class: "ct-dialog__form",
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          /** @type {SharedLayout} */
          const layout = { sections: sections.filter((s) => s.fields.length).map((s) => ({ title: s.title?.trim() || null, fields: s.fields, ...(s.collapsed ? { collapsed: true } : {}) })) };
          if (kind === "page" && withHeader.checked) Object.assign(layout, { headerFields: o.header, tabs: o.tabs });
          void put(layout);
        },
      },
      h("h2", { class: "ct-dialog__title" }, title),
      h(
        "div",
        { class: "ct-dialog__body ct-form" },
        h("p", { class: "ct-muted" }, t("sharedLayout.intro")),
        h(
          "div",
          { class: "ct-layout-editor__slot" },
          h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: "ct-layout-kind" }, t("sharedLayout.kind")), kindSelect),
          scopeSelect ? h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: "ct-layout-scope" }, t("viewDefaults.scope")), scopeSelect) : null,
          h("div", { class: "ct-form__field" }, h("label", { class: "ct-label", for: "ct-layout-role" }, t("viewDefaults.role")), roleSelect),
        ),
        status,
        headerRow,
        h("h3", { class: "ct-layout-editor__heading" }, t("sharedLayout.sections")),
        editor.el,
        hint,
        error,
      ),
      h(
        "div",
        { class: "ct-dialog__actions" },
        clearButton,
        h("span", { class: "ct-dialog__spacer" }),
        h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.cancel")),
        saveButton,
      ),
    ),
  );
  pick();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(changed);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
