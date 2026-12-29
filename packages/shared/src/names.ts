// Schema display names per language (ADR-0119). A display name (a type's, field's, choice's, status list's or
// status's label) is the primary name; `names` holds optional translations keyed by a UI language ({ ru: "Шот" }).
// Pure: used by the server, the web client and the CLI alike.

import { UI_LANGUAGES, type UiLanguage } from "./accounts.ts";

/** Translations of one display name, keyed by UI language; a missing language reads the primary name. */
export type Names = Partial<Record<UiLanguage, string>>;

/** The longest display name, as the label limit of the schema routes. */
export const MAX_NAME_LENGTH = 200;

/** The name to show in `language`: its translation, else the primary name. `language` null reads the primary name. */
export function nameIn(label: string, names: Names | null | undefined, language: UiLanguage | null): string {
  if (language === null || !names) return label;
  return names[language] ?? label;
}

/** Every name of an item: the primary one first, then each translation (CSV import matches any of them). */
export function allNames(label: string, names: Names | null | undefined): string[] {
  return [label, ...Object.values(names ?? {}).filter((n): n is string => typeof n === "string")];
}

/**
 * Checks a stored map (create, import): an object whose keys are UI languages and values non-empty strings of at most
 * MAX_NAME_LENGTH characters, trimmed. Returns the problem, or null.
 */
export function namesProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "names must be an object of language: name";
  for (const [language, name] of Object.entries(value)) {
    if (!(UI_LANGUAGES as readonly string[]).includes(language)) return `"${language}" is not a language Coreline has (${UI_LANGUAGES.join(", ")})`;
    if (typeof name !== "string" || !name.trim()) return `the ${language} name must be a non-empty string`;
    if (name.trim().length > MAX_NAME_LENGTH) return `the ${language} name is longer than ${MAX_NAME_LENGTH} characters`;
  }
  return null;
}

/** A checked map with trimmed values and languages in UI_LANGUAGES order (stable for comparisons and the journal). */
export function cleanNames(value: unknown): Names {
  const out: Names = {};
  if (typeof value !== "object" || value === null) return out;
  for (const language of UI_LANGUAGES) {
    const name = (value as Record<string, unknown>)[language];
    if (typeof name === "string" && name.trim()) out[language] = name.trim();
  }
  return out;
}

/**
 * Checks a patch to a map (edit routes): like a stored map, but a language may be null or "" to remove it.
 * Returns the problem, or null.
 */
export function namesPatchProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "names must be an object of language: name";
  const set: Record<string, unknown> = {};
  for (const [language, name] of Object.entries(value)) {
    if (name === null || name === "") {
      if (!(UI_LANGUAGES as readonly string[]).includes(language)) return `"${language}" is not a language Coreline has (${UI_LANGUAGES.join(", ")})`;
    } else set[language] = name;
  }
  return namesProblem(set);
}

/** A map after a patch: strings set (trimmed), null or "" removes, other languages stay. */
export function mergeNames(before: Names | null | undefined, patch: Record<string, string | null>): Names {
  const merged: Record<string, unknown> = { ...(before ?? {}) };
  for (const [language, name] of Object.entries(patch)) {
    if (name === null || (typeof name === "string" && !name.trim())) delete merged[language];
    else merged[language] = name;
  }
  return cleanNames(merged);
}

/** Languages `extra` has and `held` lacks (additive import): never replaces a translation `held` has. */
export function missingNames(held: Names | null | undefined, extra: Names | null | undefined): Names {
  const out: Names = {};
  for (const language of UI_LANGUAGES) {
    const name = extra?.[language];
    if (name && !held?.[language]) out[language] = name;
  }
  return out;
}

/** Whether a map holds any translation. */
export function hasNames(names: Names | null | undefined): names is Names {
  return !!names && Object.keys(names).length > 0;
}

/**
 * The UI language a request reads (ADR-0119): the account's choice, else the best `Accept-Language` match ("en-GB" is
 * English; "*" and unknown tags count as none, quality 0 is refused), else English.
 */
export function readerLanguage(chosen: UiLanguage | null | undefined, acceptLanguage: string | null | undefined): UiLanguage {
  if (chosen && (UI_LANGUAGES as readonly string[]).includes(chosen)) return chosen;
  return acceptedLanguage(acceptLanguage) ?? "en";
}

/** The best UI language of an `Accept-Language` header, or null when it names none. */
export function acceptedLanguage(header: string | null | undefined): UiLanguage | null {
  if (!header) return null;
  const ranked = header
    .split(",")
    .map((part, i) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([0-9.]+)\s*$/.exec(p)?.[1]).find((x) => x !== undefined);
      return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q), i };
    })
    .filter((x) => x.tag && x.tag !== "*" && Number.isFinite(x.q) && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  for (const { tag } of ranked) {
    const base = tag.split("-")[0] ?? "";
    if ((UI_LANGUAGES as readonly string[]).includes(base)) return base as UiLanguage;
  }
  return null;
}

/** A built-in display name: the primary (English) label and its translations (ADR-0122). */
export interface BuiltinName {
  label: string;
  names: Names;
}

/**
 * Names of the schema items the server makes itself (ADR-0122): the project type and its name field, the thumbnail
 * field of every new type, the client-site flag, and the system columns of every type. The project column has no
 * entry: it reads the project type's names until an administrator renames it.
 */
export const BUILTIN_NAMES = {
  projectType: { label: "Project", names: { ru: "Проект" } },
  projectTypePlural: { label: "Projects", names: { ru: "Проекты" } },
  projectName: { label: "Name", names: { ru: "Название" } },
  thumbnail: { label: "Thumbnail", names: { ru: "Превью" } },
  clientFlag: { label: "Show on client site", names: { ru: "Показывать на сайте клиента" } },
  id: { label: "ID", names: {} },
  created_at: { label: "Created", names: { ru: "Создано" } },
  updated_at: { label: "Updated", names: { ru: "Обновлено" } },
} as const satisfies Record<string, BuiltinName>;

/** The system columns every entity type has; `project` only on project-scoped types (ADR-0122). */
export const SYSTEM_FIELDS = ["id", "created_at", "updated_at", "project"] as const;
export type SystemField = (typeof SYSTEM_FIELDS)[number];

/** Whether a field key is a system column. */
export function isSystemField(key: string): key is SystemField {
  return (SYSTEM_FIELDS as readonly string[]).includes(key);
}
