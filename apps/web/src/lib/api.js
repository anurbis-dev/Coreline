// JSON calls to the server's /api on the same origin; the session is the HttpOnly cookie (docs/API.md).

import { currentLanguage } from "../i18n/index.js";

/** Fired on `window` when a call outside /auth answers 401: the session expired or was revoked. */
export const UNAUTHORIZED_EVENT = "ct-unauthorized";
/** Fired on `window` when the server says this session must set a new password first (ADR-0054). */
export const PASSWORD_CHANGE_EVENT = "ct-password-change";
/** The error code of that answer (403). */
export const PASSWORD_CHANGE_REQUIRED = "password_change_required";
/** The error code when the session must set up a second factor first (ADR-0114); the same event is fired. */
export const TWO_FACTOR_SETUP_REQUIRED = "two_factor_setup_required";

/** An error answer from the API (`{ error: { code, message } }`) or a network failure (`code` "network"). */
export class ApiError extends Error {
  /**
   * @param {number} status HTTP status, 0 for a network failure
   * @param {string} code
   * @param {string} message
   * @param {any} [details] `error.details`, for example the conflicts of an undo
   */
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details ?? null;
  }
}

/**
 * @param {string} method
 * @param {string} path below /api, for example "/auth/me"
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
export async function api(method, path, body) {
  /** @type {Record<string, string>} */
  // The page's language, so names the server writes (schema names, CSV headers) are the page's (ADR-0119).
  const headers = { accept: "application/json", "accept-language": currentLanguage() };
  /** @type {RequestInit} */
  const init = { method, credentials: "same-origin", headers };
  // The automation rules an undo settles count dates in the reader's zone, as a batch's do (ADR-0087).
  if (path === "/undo" && body && typeof body === "object" && !("timeZone" in body)) body = { ...body, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  if (body instanceof Blob) {
    // Raw bytes (a client's flattened drawing): sent as they are, typed by the blob.
    headers["content-type"] = body.type || "application/octet-stream";
    init.body = body;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`/api${path}`, init);
  } catch (e) {
    throw new ApiError(0, "network", e instanceof Error ? e.message : String(e));
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && !path.startsWith("/auth/")) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  if (!res.ok) {
    const error = data?.error ?? {};
    if (res.status === 403 && (error.code === PASSWORD_CHANGE_REQUIRED || error.code === TWO_FACTOR_SETUP_REQUIRED)) window.dispatchEvent(new Event(PASSWORD_CHANGE_EVENT));
    throw new ApiError(res.status, String(error.code ?? "internal"), String(error.message ?? res.statusText), error.details);
  }
  return data;
}

/**
 * The translation key for an error shown to a person.
 * @param {unknown} error
 */
export function errorMessageKey(error) {
  if (!(error instanceof ApiError)) return "error.unknown";
  switch (error.code) {
    case "network":
      return "error.network";
    case "too_many_attempts":
      return "error.tooManyAttempts";
    case "wrong_password":
      return "error.wrongPassword";
    case "password_change_required":
      return "error.passwordChangeRequired";
    case "temporary_password_expired":
      return "error.temporaryPasswordExpired";
    case "invalid":
      return "error.invalid";
    case "forbidden":
      return "error.forbidden";
    case "not_found":
      return "error.notFound";
    case "conflict":
      return "error.conflict";
    default:
      return "error.unknown";
  }
}
