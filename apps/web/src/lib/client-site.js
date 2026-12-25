// The client review site's pure logic (ADR-0098): its routes, the invite link, safe return paths, record names and
// the fields a page shows. No DOM, so it is tested without a browser. The pages are components/client/*.

import { formatValue } from "./format.js";

/** Where the client site lives; every page path starts with it. */
export const CLIENT_BASE = "/client";

/**
 * The client site's pages, first match wins. `public` pages are shown without a signed-in client.
 * @type {{ path: string, page: "home" | "container" | "review" | "invite" | "signIn", public?: boolean }[]}
 */
export const CLIENT_ROUTES = [
  { path: "/client", page: "home" },
  { path: "/client/invite", page: "invite", public: true },
  { path: "/client/login", page: "signIn", public: true },
  { path: "/client/:type/:id", page: "container" },
  { path: "/client/:type/:id/review/:item", page: "review" },
];

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * The page for a path, with its parameters checked (type keys and positive ids), or null for an unknown page.
 * @param {string} pathname
 * @returns {{ page: (typeof CLIENT_ROUTES)[number]["page"], public: boolean, params: { type?: string, id?: number, item?: number } } | null}
 */
export function resolveClientRoute(pathname) {
  const got = pathname.split("/").filter(Boolean);
  for (const route of CLIENT_ROUTES) {
    const want = route.path.split("/").filter(Boolean);
    if (want.length !== got.length) continue;
    /** @type {Record<string, string>} */
    const raw = {};
    let ok = true;
    for (let i = 0; i < want.length && ok; i++) {
      const w = /** @type {string} */ (want[i]);
      const g = /** @type {string} */ (got[i]);
      if (w.startsWith(":")) raw[w.slice(1)] = g;
      else ok = w === g;
    }
    if (!ok) continue;
    /** @type {{ type?: string, id?: number, item?: number }} */
    const params = {};
    if (raw.type !== undefined) {
      // "invite" and "login" are pages of their own; a type key never collides with them in two segments.
      if (!KEY_RE.test(raw.type)) return null;
      params.type = raw.type;
    }
    for (const name of /** @type {const} */ (["id", "item"])) {
      if (raw[name] === undefined) continue;
      const n = Number(raw[name]);
      if (!/^[1-9][0-9]{0,15}$/.test(raw[name]) || !Number.isSafeInteger(n)) return null;
      params[name] = n;
    }
    return { page: route.page, public: Boolean(route.public), params };
  }
  return null;
}

/** Links between the client site's pages. */
export const clientHref = {
  home: () => CLIENT_BASE,
  /** @param {string} type @param {number} id */
  container: (type, id) => `${CLIENT_BASE}/${type}/${id}`,
  /** @param {string} type @param {number} id @param {number} item */
  review: (type, id, item) => `${CLIENT_BASE}/${type}/${id}/review/${item}`,
  /** @param {string} [next] where to go after signing in */
  signIn: (next) => (next && next !== CLIENT_BASE ? `${CLIENT_BASE}/login?next=${encodeURIComponent(next)}` : `${CLIENT_BASE}/login`),
};

/**
 * A client-site path that is safe to return to after signing in, or the client home. Only pages of the client site
 * qualify: never a studio page, another origin, the sign-in page itself or the invite page.
 * @param {string | null | undefined} next
 */
export function safeClientNext(next) {
  if (!next || next.includes("\\") || next.startsWith("//")) return CLIENT_BASE;
  const path = next.split(/[?#]/)[0] ?? "";
  const route = resolveClientRoute(path);
  if (!route || route.public) return CLIENT_BASE;
  return next;
}

/**
 * Where a client account that reached the studio app goes: the client page it is on or asked for (the studio sign-in
 * navigates to `next` before the shell sees the account, so the address may already be a client page), else the client
 * home. Never a studio page.
 * @param {string} here `location.pathname + location.search`
 * @param {string | null} next the `next` parameter, when the address is the sign-in page
 */
export function clientLanding(here, next) {
  return here === "/client" || here.startsWith("/client/") || here.startsWith("/client?") ? safeClientNext(here) : safeClientNext(next);
}

/**
 * The invite token from the link's fragment (`/client/invite#<token>`), or null when there is none or it cannot be one.
 * The token never leaves the fragment except in the accept call's body.
 * @param {string} hash `location.hash`
 */
export function inviteToken(hash) {
  const token = String(hash ?? "").replace(/^#/, "").trim();
  return /^[A-Za-z0-9_-]{8,200}$/.test(token) ? token : null;
}

/**
 * What an invite page shows after a failed accept.
 * - `invalid`: the link was used, has expired or was replaced (the server cannot say which, by design);
 * - `password`: the password breaks the rule; the link still works;
 * - `busy`: too many attempts from here;
 * - `network`: the server could not be reached; trying again is safe;
 * - `unknown`: anything else.
 * @param {unknown} error an ApiError
 * @returns {"invalid" | "password" | "busy" | "network" | "unknown"}
 */
export function inviteFailure(error) {
  const e = /** @type {{ status?: number, code?: string }} */ (error ?? {});
  if (e.code === "invite_invalid" || e.status === 404) return "invalid";
  if (e.code === "too_many_attempts" || e.status === 429) return "busy";
  if (e.code === "network" || e.status === 0) return "network";
  if (e.status === 400) return "password";
  return "unknown";
}

/**
 * @typedef {{ key: string, label: string, type: string }} ClientField
 * @typedef {{ label: string, labelPlural: string, displayField: string | null, fields: ClientField[] }} ClientType
 * @typedef {Record<string, ClientType>} ClientTypes
 */

/**
 * A record's name: its display field when the client may see it, else the type's label and the id ("Version 12").
 * @param {ClientTypes | undefined} types
 * @param {string} type
 * @param {{ id: number, fields?: Record<string, unknown> | null }} record
 */
export function recordName(types, type, record) {
  const t = types?.[type];
  const value = t?.displayField ? record.fields?.[t.displayField] : null;
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number") return String(value);
  return `${t?.label ?? type} ${record.id}`;
}

/** Field types a client page never prints as text: files play, pictures show, lists of records are the page itself. */
const NOT_TEXT = new Set(["file", "image", "multi_entity", "entity"]);

/**
 * The fields a page prints for a record, in schema order: every visible field with a value, except the display field
 * (it is the title), the ones in `skip`, files, pictures and links.
 * @param {ClientTypes | undefined} types
 * @param {string} type
 * @param {Record<string, unknown> | null | undefined} fields
 * @param {{ skip?: string[], locale?: string }} [options]
 * @returns {{ key: string, label: string, type: string, text: string }[]}
 */
export function shownFields(types, type, fields, options = {}) {
  const t = types?.[type];
  if (!t || !fields) return [];
  const skip = new Set([t.displayField ?? "", ...(options.skip ?? [])]);
  return t.fields
    .filter((f) => !skip.has(f.key) && !NOT_TEXT.has(f.type))
    .map((f) => ({ key: f.key, label: f.label, type: f.type, text: formatValue(/** @type {any} */ ({ key: f.key, type: f.type, settings: {} }), fields[f.key], options.locale ? { locale: options.locale } : {}) }))
    .filter((f) => f.text !== "");
}

/**
 * The field an item plays: its first visible file field, else its first visible image field (as the studio's
 * screening picks the item's first file field, ADR-0043). Null when the client may see none.
 * @param {ClientTypes | undefined} types
 * @param {string} type
 */
export function mediaFieldOf(types, type) {
  const fields = types?.[type]?.fields ?? [];
  return fields.find((f) => f.type === "file")?.key ?? fields.find((f) => f.type === "image")?.key ?? null;
}

/**
 * Where an item is in its list, and its neighbours.
 * @template {{ id: number }} T
 * @param {T[]} items
 * @param {number} id
 * @returns {{ index: number, prev: T | null, next: T | null }}
 */
export function neighbours(items, id) {
  const index = items.findIndex((i) => i.id === id);
  if (index < 0) return { index: -1, prev: null, next: null };
  return { index, prev: items[index - 1] ?? null, next: items[index + 1] ?? null };
}

/**
 * Whether an account belongs on the client site rather than in the studio app.
 * @param {{ kind?: string } | null | undefined} user
 */
export function isClientAccount(user) {
  return user?.kind === "client";
}

/**
 * Threads in order: each root note, then its replies (a reply to a reply stays under the root it belongs to).
 * @param {{ id: number, replyTo: number | null }[]} notes
 */
export function threads(notes) {
  const byId = new Map(notes.map((n) => [n.id, n]));
  const rootOf = (/** @type {{ id: number, replyTo: number | null }} */ n) => {
    let at = n;
    for (let i = 0; i < 50 && at.replyTo !== null && byId.has(at.replyTo); i++) at = /** @type {any} */ (byId.get(at.replyTo));
    return at.id;
  };
  /** @type {Map<number, any[]>} */
  const replies = new Map();
  const roots = [];
  for (const n of notes) {
    const root = rootOf(n);
    if (root === n.id) roots.push(n);
    else replies.set(root, [...(replies.get(root) ?? []), n]);
  }
  return roots.map((r) => ({ root: r, replies: replies.get(r.id) ?? [] }));
}
