// Account rules shared by the server, the web client and the CLI (ADR-0009, ADR-0054): logins and the password rule.
// Pure, so the browser shows the same rule the server enforces.

/** Lowercase letters, digits, dot, dash or underscore, starting with a letter or digit, at most 64 characters. */
export const LOGIN_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 1000;

export type PasswordProblem = "too_short" | "too_long" | "same_as_login";

/** What is wrong with a new password, or null when it may be used. */
export function passwordProblem(password: string, login: string | null): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "too_short";
  if (password.length > MAX_PASSWORD_LENGTH) return "too_long";
  if (login && password.trim().toLowerCase() === login.trim().toLowerCase()) return "same_as_login";
  return null;
}

/** The login as stored: trimmed and lowercase. */
export function normalizeLogin(login: string): string {
  return login.trim().toLowerCase();
}

/**
 * Languages the web client has a translation for (ADR-0115), English first: the primary language and the fallback.
 * A user's stored preference is one of these, or null for "the browser's language".
 */
export const UI_LANGUAGES = ["en", "ru"] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];

/** The value as a known UI language, or null. */
export function uiLanguageOf(value: unknown): UiLanguage | null {
  return typeof value === "string" && (UI_LANGUAGES as readonly string[]).includes(value) ? (value as UiLanguage) : null;
}
