// Translations of schema display names in the admin editor (ADR-0119): a type's, field's, status list's, choice's or
// status's name per UI language, next to the main name. The main name stays required and is the fallback.

import { h } from "./dom.js";
import { availableLanguages, t } from "../i18n/index.js";

/** @typedef {import("./schema.js").Names} Names */

/** A language's own name ("Русский"), as the language menu shows it. */
const languageName = (/** @type {string} */ language) => t(`language.name.${language}`);

/**
 * The map to save from what the inputs hold: trimmed names, empty inputs left out.
 * @param {Record<string, string>} inputs language → text typed
 * @returns {Names}
 */
export function namesFromInputs(inputs) {
  /** @type {Names} */
  const out = {};
  for (const [language, text] of Object.entries(inputs)) if (text.trim()) out[language] = text.trim();
  return out;
}

/**
 * A patch for the server (which merges maps): changed or added names, null for those emptied; null when nothing
 * changed, so an untouched form does not send the names at all.
 * @param {Names | undefined} before
 * @param {Record<string, string>} inputs language → text typed
 * @returns {Record<string, string | null> | null}
 */
export function namesPatch(before, inputs) {
  /** @type {Record<string, string | null>} */
  const patch = {};
  const after = namesFromInputs(inputs);
  for (const language of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
    const was = before?.[language];
    const now = after[language];
    if (was === now) continue;
    patch[language] = now ?? null;
  }
  return Object.keys(patch).length ? patch : null;
}

/** How many translations a map holds, for the collapsed summary. */
export function namesCount(/** @type {Names | undefined} */ names) {
  return Object.values(names ?? {}).filter(Boolean).length;
}

/**
 * Inputs for one name's translations, one per UI language, folded under a summary ("Translations · 1"); opened when
 * there is something in them. Each input's placeholder is the main name it falls back to.
 * @param {Names | undefined} names
 * @param {() => string} fallback the main name as typed now
 * @param {string} [what] an accessible name of the item ("Name", "Plural name")
 * @returns {{ element: HTMLElement, values: () => Record<string, string> }}
 */
export function namesInputs(names, fallback, what = "") {
  /** @type {Record<string, string>} */
  const values = Object.fromEntries(availableLanguages().map((language) => [language, names?.[language] ?? ""]));
  const summary = h("summary", { class: "ct-names__summary" });
  const count = () => {
    const n = namesCount(namesFromInputs(values));
    summary.textContent = n ? t("admin.translationsCount", { count: n }) : t("admin.translationsAdd");
  };
  const inputs = availableLanguages().map((language) =>
    h(
      "label",
      { class: "ct-names__row" },
      h("span", { class: "ct-names__language", lang: language }, languageName(language)),
      h("input", {
        class: "ct-input",
        lang: language,
        maxlength: "200",
        value: values[language],
        "aria-label": what ? t("admin.translationOf", { name: what, language: languageName(language) }) : languageName(language),
        onfocus: (/** @type {Event} */ e) => (/** @type {HTMLInputElement} */ (e.target).placeholder = fallback()),
        oninput: (/** @type {Event} */ e) => {
          values[language] = /** @type {HTMLInputElement} */ (e.target).value;
          count();
        },
      }),
    ),
  );
  count();
  const element = h("details", { class: "ct-names", ...(namesCount(names) ? { open: true } : {}) }, summary, h("p", { class: "ct-muted ct-names__hint" }, t("admin.translationsHint")), inputs);
  return { element, values: () => ({ ...values }) };
}

/**
 * A form field (`openForm`) for a name's translations, under the field of the name itself.
 * @param {string} key the form value's key
 * @param {Names | undefined} names
 * @param {() => string} fallback the main name as typed now
 * @param {string} what the main name's label ("Name", "Plural name"): the row is "<what> in other languages"
 * @returns {import("./form.js").FormField}
 */
export function namesField(key, names, fallback, what) {
  const inputs = namesInputs(names, fallback, what);
  return { key, label: t("admin.translationsFor", { name: what }), type: "custom", element: inputs.element, read: inputs.values };
}

/**
 * `{ [key]: names }` for a create request when any translation was typed (ADR-0119), else nothing.
 * @param {string} key
 * @param {Record<string, string>} inputs
 */
export const newNames = (key, inputs) => {
  const names = namesFromInputs(inputs);
  return Object.keys(names).length ? { [key]: names } : {};
};

/**
 * `{ [key]: patch }` for an edit request when a translation changed (ADR-0119), else nothing.
 * @param {string} key
 * @param {Names | undefined} before
 * @param {Record<string, string>} inputs
 */
export const changedNames = (key, before, inputs) => {
  const patch = namesPatch(before, inputs);
  return patch ? { [key]: patch } : {};
};
