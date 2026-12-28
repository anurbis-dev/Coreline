// The interface language choice (ADR-0115), shared by the studio's user menu, "My account" and the client site.
// Language names are their own names ("English", "Русский"), the same in every catalog, so a person who cannot read
// the current language still finds theirs.

import { availableLanguages, chosenLanguage, currentLanguage, t } from "../i18n/index.js";
import { pickLanguage } from "../i18n/i18n.js";
import { showMessage } from "../ui/toast.js";

/** @typedef {import("../ui/popover.js").MenuItem} MenuItem */

/**
 * A language's own name.
 * @param {string} language
 */
export function languageName(language) {
  return t(`language.name.${language}`);
}

/** The browser's own language among those the client has, for the "Browser language" choice. */
export function browserLanguage() {
  return pickLanguage(navigator.languages ?? [navigator.language], availableLanguages());
}

/**
 * The choices: the browser's language, then every language by its own name; the current choice is checked.
 * @returns {{ value: string | null, label: string }[]}
 */
export function languageChoices() {
  return [
    { value: null, label: t("language.browser", { language: languageName(browserLanguage()) }) },
    ...availableLanguages().map((language) => ({ value: language, label: languageName(language) })),
  ];
}

/**
 * Saves a choice through `change` (which reloads the page when the language shown changes). A choice that keeps the
 * same language says it is saved; a failure says so and keeps the page as it was.
 * @param {string | null} value
 * @param {(language: string | null) => Promise<boolean>} change
 * @returns {Promise<boolean>} whether it was saved
 */
export async function chooseLanguage(value, change) {
  try {
    const reloading = await change(value);
    showMessage(reloading ? t("language.switching") : t("language.saved"));
    return true;
  } catch {
    showMessage(t("language.failed"));
    return false;
  }
}

/**
 * Menu items for a submenu of the user menu.
 * @param {(language: string | null) => Promise<boolean>} change
 * @returns {MenuItem[]}
 */
export function languageMenuItems(change) {
  const chosen = chosenLanguage();
  return languageChoices().map(({ value, label }) => ({ label, checked: value === chosen, onSelect: () => void chooseLanguage(value, change) }));
}

/** The user menu's entry: "Language: Русский", opening the choices. */
export function languageMenuLabel() {
  return t("language.current", { language: languageName(currentLanguage()) });
}
