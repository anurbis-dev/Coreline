// Admin panel: formula fields (ADR-0093, step 4). The editor checks the formula in the browser with the shared checker
// on every keystroke (positions underlined), suggests fields and functions at the caret, previews the values of five
// records through the server's real SQL path, and offers the field types the result allows. The input, reference and
// preview are the shared components/formula-input.js (the rule editor uses them too); this module adds the format.

import { changedNames, namesField, newNames } from "../lib/schema-names.js";
import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { FormError, formRow, openForm } from "../lib/form.js";
import { checkInBrowser, formatDefaults, formatFrom, formatInputs, previewInput, sameFormat } from "../lib/formula-editor.js";
import { formulaInput, formulaPreview, formulaReference } from "./formula-input.js";

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/formula-editor.js").FormulaFormat} FormulaFormat
 * @typedef {import("../lib/formula-editor.js").BrowserCheck} BrowserCheck
 * @typedef {{ formula: string, format: FormulaFormat }} FormulaValue
 */

/** Wide screens show the reference beside the editor, open; a phone keeps it closed under the fields (ADR-0093). */
const WIDE = "(min-width: 40rem)";

/**
 * The editor: the formula, what it gives, its format and the preview; plus the reference panel for the dialog's side.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {Field | null} field the field being edited, null for a new one
 * @param {(type: string) => string} typeLabel
 * @returns {{ element: HTMLElement, aside: HTMLElement, read: () => FormulaValue, dirty: () => boolean, close: () => void }}
 */
export function formulaEditor(schema, type, field, typeLabel) {
  const self = field?.key ?? null;
  const initialSource = typeof field?.settings?.formula === "string" ? field.settings.formula : "";
  const initialFormat = field ? formatFrom(field) : null;
  /** @type {FormulaFormat | null} chosen by the administrator; null follows the result's first type */
  let format = initialFormat;
  /** @type {BrowserCheck} */
  let check = checkInBrowser(schema, type.key, self, initialSource);
  let source = initialSource;

  const gives = h("p", { class: "ct-form__hint ct-muted ct-formula__gives", role: "status" });
  const formatBox = h("div", { class: "ct-form__rows ct-formula__format" });

  /** The format in effect: the one chosen if the result still allows it, else the result's first type. */
  const currentFormat = () => {
    if (!check.ok) return null;
    if (format && check.allowedTypes.includes(format.type)) return format;
    return { type: check.allowedTypes[0] ?? "text" };
  };
  const drawFormat = () => {
    const f = currentFormat();
    if (!check.ok || !f) {
      gives.textContent = source.trim() ? t("formulaEditor.givesUnknown") : "";
      render(formatBox);
      return;
    }
    gives.textContent = t("formulaEditor.gives", { type: t(`formulaEditor.result.${check.resultType}`) });
    const select = h(
      "select",
      {
        class: "ct-input",
        id: "ct-formula-type",
        disabled: check.allowedTypes.length < 2,
        onchange: (/** @type {Event} */ e) => {
          const next = /** @type {HTMLSelectElement} */ (e.target).value;
          format = initialFormat?.type === next ? initialFormat : formatDefaults(next);
          drawFormat();
          // The select is drawn anew: the keyboard stays on it.
          /** @type {HTMLElement | null} */ (formatBox.querySelector("#ct-formula-type"))?.focus();
          ask();
        },
      },
      check.allowedTypes.map((x) => h("option", { value: x, selected: x === f.type }, typeLabel(x))),
    );
    const rows = formatInputs(f.type).map((spec) => {
      const id = `ct-formula-${spec.key}`;
      const value = /** @type {Record<string, unknown>} */ (f)[spec.key];
      const el = h("input", {
        class: "ct-input",
        id,
        type: spec.kind === "number" ? "number" : "text",
        ...(spec.kind === "number" ? { min: String(spec.min), max: String(spec.max), step: spec.step ?? "1" } : { maxlength: "3", autocapitalize: "characters" }),
        value: value === undefined || value === null ? "" : String(value),
        placeholder: spec.placeholder ? t(spec.placeholder) : null,
        oninput: (/** @type {Event} */ e) => {
          const raw = /** @type {HTMLInputElement} */ (e.target).value;
          const base = currentFormat() ?? { type: f.type };
          /** @type {Record<string, unknown>} */
          const next = { ...base };
          if (raw.trim() === "") delete next[spec.key];
          else next[spec.key] = spec.kind === "number" ? Number(raw) : raw.trim().toUpperCase();
          format = /** @type {FormulaFormat} */ (next);
          ask();
        },
      });
      return formRow(t(spec.label), el, { id, hint: spec.hint ? t(spec.hint) : null });
    });
    render(formatBox, formRow(t("formulaEditor.format"), select, { id: "ct-formula-type" }), rows);
  };

  const preview = formulaPreview({ schema, type, format: () => currentFormat() ?? { type: "text" } });
  const ask = () => {
    const f = currentFormat();
    if (!source.trim()) return preview.update(null);
    if (!check.ok || !f) return preview.update(null, { invalid: true });
    preview.update(previewInput({ type: type.key, source, self, format: f }));
  };

  const editor = formulaInput({
    schema,
    type: type.key,
    self,
    typeLabel,
    id: "ct-formula",
    value: initialSource,
    // The section is titled "Formula" already; the label stays for screen readers.
    label: t("formulaEditor.formula"),
    placeholder: t("formulaEditor.placeholder"),
    onChange: (next, c) => {
      source = next;
      check = c;
      drawFormat();
      ask();
    },
  });

  const element = h("div", { class: "ct-formula" }, editor.element, gives, formatBox, preview.element);

  return {
    element,
    aside: formulaReference(editor.insert, { open: matchMedia(WIDE).matches }),
    read: () => {
      const value = editor.value();
      if (!value.trim()) throw new FormError(t("formulaEditor.required"));
      const c = checkInBrowser(schema, type.key, self, value);
      if (!c.ok) throw new FormError(t("formulaEditor.fixFirst"));
      const f = currentFormat();
      if (!f) throw new FormError(t("formulaEditor.fixFirst"));
      if (f.type === "currency" && !/^[A-Z]{3}$/.test(String(f.currency ?? ""))) throw new FormError(t("formulaEditor.currencyNeeded"));
      if (f.type === "timecode" && !(typeof f.fps === "number" && f.fps > 0 && f.fps <= 240)) throw new FormError(t("formulaEditor.fpsNeeded"));
      if (typeof f.decimals === "number" && !(Number.isInteger(f.decimals) && f.decimals >= 0 && f.decimals <= 10)) throw new FormError(t("formulaEditor.decimalsRange"));
      return { formula: value, format: f };
    },
    dirty: () => editor.value() !== initialSource || (initialFormat !== null && format !== null && !sameFormat(format, initialFormat)),
    close: () => preview.close(),
  };
}

/**
 * Adds a formula field to a type.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {(type: string) => string} typeLabel
 * @param {(type: EntityType, value: boolean) => import("../lib/form.js").FormField[]} projectDefaultInput
 */
export async function addFormulaField(schema, type, typeLabel, projectDefaultInput) {
  const editor = formulaEditor(schema, type, null, typeLabel);
  try {
    return await openForm({
      title: t("formulaField.add"),
      aside: editor.aside,
      keepEdits: { dirty: editor.dirty },
      fields: [
        { key: "label", label: t("admin.label"), type: "text", required: true },
        namesField("names", undefined, () => "", t("admin.label")),
        { key: "key", label: t("admin.key"), type: "text", required: true, hint: t("admin.keyHint") },
        { key: "description", label: t("admin.description"), type: "textarea" },
        ...projectDefaultInput(type, true),
        { key: "formula", label: t("formulaField.definition"), type: "custom", section: true, element: editor.element, read: editor.read },
      ],
      submit: (v) => {
        const { formula, format } = /** @type {FormulaValue} */ (v.formula);
        const { type: fieldType, ...display } = format;
        return api("POST", `/schema/entity-types/${type.key}/fields`, {
          key: v.key.trim(),
          label: v.label.trim(),
          ...newNames("names", v.names),
          type: fieldType,
          ...(type.projectScoped && v.projectDefault === false ? { projectDefault: false } : {}),
          ...(v.description ? { description: v.description } : {}),
          settings: { formula, ...display },
        });
      },
    });
  } finally {
    editor.close();
  }
}

/**
 * Edits a formula field: label, description, project default, the formula and its format. The formula and format are
 * sent only when changed, so an unchanged definition is not checked again.
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {Field} field
 * @param {(type: string) => string} typeLabel
 * @param {(type: EntityType, value: boolean) => import("../lib/form.js").FormField[]} projectDefaultInput
 */
export async function editFormulaField(schema, type, field, typeLabel, projectDefaultInput) {
  const editor = formulaEditor(schema, type, field, typeLabel);
  const before = formatFrom(field);
  try {
    return await openForm({
      title: t("admin.editField", { name: field.label }),
      aside: editor.aside,
      keepEdits: { dirty: editor.dirty },
      fields: [
        { key: "label", label: t("admin.label"), type: "text", required: true, value: field.label },
        namesField("names", field.names, () => field.label, t("admin.label")),
        { key: "description", label: t("admin.description"), type: "textarea", value: field.description },
        ...(field.projectDefault === undefined ? [] : projectDefaultInput(type, field.projectDefault)),
        { key: "formula", label: t("formulaField.definition"), type: "custom", section: true, element: editor.element, read: editor.read },
      ],
      submit: (v) => {
        const { formula, format } = /** @type {FormulaValue} */ (v.formula);
        const same = formula === field.settings?.formula && sameFormat(format, before);
        const { type: fieldType, ...display } = format;
        /** @type {Record<string, unknown>} */
        const settings = { formula, ...display };
        // On the same type, a setting cleared in the form is removed on the server (null), not kept.
        if (fieldType === field.type) for (const k of Object.keys(before)) if (k !== "type" && !(k in display)) settings[k] = null;
        return api("PATCH", `/schema/entity-types/${type.key}/fields/${field.key}`, {
          label: v.label,
          ...changedNames("names", field.names, v.names),
          description: v.description,
          ...(v.projectDefault !== undefined && v.projectDefault !== field.projectDefault ? { projectDefault: v.projectDefault } : {}),
          ...(same ? {} : { type: fieldType, settings }),
        });
      },
    });
  } finally {
    editor.close();
  }
}
