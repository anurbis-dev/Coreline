// Outgoing webhooks in the admin panel (ADR-0091): what a hook's state and a delivery's state say, where a server
// error points in the editor, and the receiver's host. Pure functions, so they are tested without a browser.

/**
 * @typedef {"create" | "update" | "delete" | "restore" | "purge"} HookOp
 * @typedef {{ types: string[], ops: HookOp[], fields?: string[] | null, filter?: Record<string, any> | null, projects?: number[] | null, include_record?: boolean }} HookDefinition
 * @typedef {"disabled" | "secret_unreadable" | "broken" | "failing" | "active"} HookState
 * @typedef {"manual" | "failing" | "gone" | "backlog" | "run_as"} DisabledReason
 * @typedef {{ id: number, key: string, name: string, description: string, url: string,
 *   runAs: { id: number, login: string, name: string, admin: boolean, active: boolean } | null,
 *   definition: HookDefinition, enabled: boolean, disabledReason: DisabledReason | null, state: HookState, broken: string | null,
 *   secretUnreadable: boolean, rotation: { until: string } | null, failingSince: string | null, consecutiveFailures: number,
 *   version: number, createdAt: string, updatedAt: string }} Hook
 * @typedef {{ at: string, ms: number, status?: number, error?: string, detail?: string, body?: string, retryAfter?: number }} Attempt
 * @typedef {"pending" | "delivered" | "failed" | "expired" | "skipped" | "cancelled"} DeliveryState
 * @typedef {{ id: string, hook: string, seq: number | null, type: string | null, recordId: number | null, op: string, state: DeliveryState,
 *   attempts: number, nextAttemptAt: string | null, last: Attempt | null, createdAt: string, updatedAt: string }} Delivery
 * @typedef {Delivery & { log: Attempt[], request: string | null }} DeliveryDetail
 * @typedef {{ ms: number, status?: number, body?: string, retryAfter?: number, error?: string, detail?: string }} TestResult
 */

/** The event kinds a hook can watch, in the server's order. @type {HookOp[]} */
export const HOOK_OPS = ["create", "update", "delete", "restore", "purge"];

/** The states a delivery can be in, as the log filters them. @type {DeliveryState[]} */
export const DELIVERY_STATES = ["pending", "delivered", "failed", "expired", "skipped", "cancelled"];

/** How many attempts a delivery gets before it fails (ADR-0091 "Retries"). */
export const MAX_ATTEMPTS = 8;

/**
 * The worker's sweep starts senders every minute: a pending delivery due for longer than this has not been picked
 * up, which means the worker is not running (or is far behind). Two sweeps and the sender's one-minute lease.
 */
export const WORKER_GRACE_MS = 3 * 60_000;

/** A definition for a new hook: no type chosen yet, created and updated records, the record in the payload. @returns {HookDefinition} */
export function emptyHookDefinition() {
  return { types: [], ops: ["create", "update"], fields: null, filter: null, projects: null, include_record: true };
}

/**
 * The host a hook sends to, for the list (the host name and a port); the text as given when it is not a URL.
 * @param {string} url
 */
export function urlHost(url) {
  try {
    const u = new URL(url);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return url;
  }
}

/**
 * What the list and the hook's page say about its state: the badge (an i18n key and its tone) and, when something
 * is wrong, the line that says why and what to do (an i18n key with its values). Most pressing first, as the server
 * orders `state`.
 * @param {Hook} hook
 * @returns {{ badge: string, tone: "on" | "danger" | "off", why: { key: string, params?: Record<string, string | number> } | null }}
 */
export function hookStatus(hook) {
  switch (hook.state) {
    case "disabled": {
      const reason = hook.disabledReason ?? "manual";
      if (reason === "manual") return { badge: "webhooks.state.disabled", tone: "off", why: null };
      return { badge: "webhooks.state.autoDisabled", tone: "danger", why: { key: `webhooks.disabledWhy.${reason}` } };
    }
    case "secret_unreadable":
      return { badge: "webhooks.state.secretUnreadable", tone: "danger", why: { key: "webhooks.secretUnreadableWhy" } };
    case "broken":
      return { badge: "webhooks.state.broken", tone: "danger", why: { key: "webhooks.brokenWhy", params: { reason: hook.broken ?? "" } } };
    case "failing":
      return {
        badge: "webhooks.state.failing",
        tone: "danger",
        why: { key: "webhooks.failingWhy", params: { since: hook.failingSince ?? "", count: hook.consecutiveFailures } },
      };
    default:
      return { badge: "webhooks.state.active", tone: "on", why: null };
  }
}

/**
 * Whether a pending delivery has waited past its due time for longer than the worker's sweep takes: the worker is
 * then not running, and the log says "Waiting for the worker" rather than counting down to a time already gone.
 * A turned-off hook's deliveries wait on purpose (the sender skips them), so they never count.
 * @param {Pick<Delivery, "state" | "nextAttemptAt">} d
 * @param {number} now
 * @param {boolean} [hookOn] whether the hook is turned on
 */
export function waitingForWorker(d, now, hookOn = true) {
  if (!hookOn || d.state !== "pending" || !d.nextAttemptAt) return false;
  return now - new Date(d.nextAttemptAt).getTime() > WORKER_GRACE_MS;
}

/**
 * What a delivery's state says in the log: an i18n key and its values.
 * @param {Delivery} d
 * @param {number} now
 * @param {boolean} [hookOn] whether the hook is turned on: a turned-off hook's deliveries wait until it is on again
 * @returns {{ key: string, params?: Record<string, string | number>, tone: "on" | "danger" | "off" }}
 */
export function deliveryStatus(d, now, hookOn = true) {
  switch (d.state) {
    case "pending":
      if (!hookOn) return { key: "webhooks.delivery.paused", tone: "off" };
      if (waitingForWorker(d, now)) return { key: "webhooks.delivery.waitingWorker", tone: "off" };
      if (d.attempts === 0) return { key: "webhooks.delivery.queued", tone: "off" };
      return { key: "webhooks.delivery.retrying", params: { at: d.nextAttemptAt ?? "", count: d.attempts }, tone: "danger" };
    case "delivered":
      return { key: "webhooks.delivery.delivered", tone: "on" };
    case "failed":
      return { key: d.op === "ping" ? "webhooks.delivery.testFailed" : "webhooks.delivery.failed", params: { count: d.attempts }, tone: "danger" };
    case "expired":
      return { key: "webhooks.delivery.expired", tone: "off" };
    case "skipped":
      return { key: "webhooks.delivery.skipped", tone: "off" };
    default:
      return { key: "webhooks.delivery.cancelled", tone: "off" };
  }
}

/**
 * The outcome of one attempt or a test send in a few words: the HTTP status, or the kind of failure as an i18n key.
 * @param {Pick<Attempt, "status" | "error">} a
 * @returns {{ text?: string, key?: string, ok: boolean }}
 */
export function attemptOutcome(a) {
  if (typeof a.status === "number") return { text: String(a.status), ok: a.status >= 200 && a.status < 300 };
  return { key: `webhooks.error.${a.error && KNOWN_ERRORS.has(a.error) ? a.error : "other"}`, ok: false };
}

const KNOWN_ERRORS = new Set(["refused_address", "dns", "connect_timeout", "timeout", "tls", "connection", "bad_url", "too_large", "skipped"]);

/**
 * Which part of the editor a server error points at (`details.errors[].at`): `/url` and `/run_as` belong to the hook,
 * the rest to the definition (`/types/1`, `/filter/shot/field`). A filter error names its type, so it shows beside
 * that type's filter.
 * @param {string} at
 * @returns {{ part: "url" | "run_as" | "types" | "ops" | "fields" | "filter" | "projects" | "include_record" | "definition", type?: string }}
 */
export function errorPart(at) {
  const [first = "", second] = at.split("/").slice(1);
  if (first === "filter" && second) return { part: "filter", type: decodePointer(second) };
  if (["url", "run_as", "types", "ops", "fields", "filter", "projects", "include_record"].includes(first)) return { part: /** @type {any} */ (first) };
  return { part: "definition" };
}

/** A JSON pointer segment as written (`~1` is `/`, `~0` is `~`). @param {string} s */
const decodePointer = (s) => s.replace(/~1/g, "/").replace(/~0/g, "~");

/**
 * The errors of a refused save, grouped by the part of the editor they belong to (key `filter:TYPE` for a type's
 * filter). Anything else in the answer (no `errors`) is left to the form's own message.
 * @param {unknown} details `ApiError.details`
 * @returns {Map<string, string[]>}
 */
export function errorsByPart(details) {
  /** @type {Map<string, string[]>} */
  const out = new Map();
  const list = details && typeof details === "object" && Array.isArray(/** @type {any} */ (details).errors) ? /** @type {any[]} */ (/** @type {any} */ (details).errors) : [];
  for (const e of list) {
    if (!e || typeof e.message !== "string") continue;
    const at = typeof e.at === "string" ? e.at : "";
    const { part, type } = errorPart(at);
    const key = part === "filter" && type ? `filter:${type}` : part;
    // Inside a filter the rest of the pointer says which condition (`/and/1/value`); elsewhere the message names it.
    const rest = part === "filter" && type ? at.split("/").slice(3).join("/") : "";
    out.set(key, [...(out.get(key) ?? []), rest ? `${rest}: ${e.message}` : e.message]);
  }
  return out;
}

/**
 * The definition as it is sent: fields only while updates are watched, a filter only for types still listed,
 * empty lists as null.
 * @param {HookDefinition} d
 * @returns {HookDefinition}
 */
export function cleanDefinition(d) {
  const types = [...d.types];
  const ops = HOOK_OPS.filter((o) => d.ops.includes(o));
  const fields = ops.includes("update") && d.fields?.length ? [...d.fields] : null;
  /** @type {Record<string, any> | null} */
  let filter = null;
  for (const [type, f] of Object.entries(d.filter ?? {})) {
    if (!types.includes(type) || f === null || f === undefined) continue;
    (filter ??= {})[type] = f;
  }
  const projects = d.projects?.length ? [...d.projects] : null;
  return { types, ops, fields, filter, projects, include_record: d.include_record !== false };
}

/**
 * A received body pretty-printed when it is JSON; as it came otherwise.
 * @param {string | null | undefined} text
 */
export function prettyBody(text) {
  if (!text) return "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
