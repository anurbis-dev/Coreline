// JSON calls to the server's /api on the same origin; the session is the HttpOnly cookie (docs/API.md).

/** Fired on `window` when a call outside /auth answers 401: the session expired or was revoked. */
export const UNAUTHORIZED_EVENT = "ct-unauthorized";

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
  const headers = { accept: "application/json" };
  /** @type {RequestInit} */
  const init = { method, credentials: "same-origin", headers };
  if (body !== undefined) {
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
