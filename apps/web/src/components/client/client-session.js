// The client review site's session (ADR-0098): who is signed in, sign-in, sign-out and invite accept. Separate from the
// studio app's lib/session.js on purpose: the client site keeps no browser store (IndexedDB) and loads no studio state.

import { ApiError, api } from "../../lib/api.js";
import { adoptLanguage } from "../../i18n/index.js";

/** @typedef {{ id: number, login: string, name: string, kind?: string, language?: string | null }} ClientUser */

/** @type {ClientUser | null} */
let current = null;
let mustChange = false;

export const currentClient = () => current;
/** Whether the session must set a new password before anything else (ADR-0054). */
export const clientMustChangePassword = () => mustChange;

/** @type {Set<() => void>} */
const resets = new Set();

/**
 * Registers a function that drops per-account state (cached lists) whenever the signed-in account changes, so nothing
 * read for one account is shown to the next one in the same tab (AGENTS.md rule 3).
 * @param {() => void} fn
 */
export function onClientChange(fn) {
  resets.add(fn);
}

/** @param {{ user: ClientUser | null, passwordChangeRequired?: boolean }} body */
function adopt(body) {
  const changed = (current?.id ?? null) !== (body.user?.id ?? null);
  current = body.user ?? null;
  if (changed) for (const fn of resets) fn();
  mustChange = Boolean(current && body.passwordChangeRequired);
  // A client account's language follows it too (ADR-0115); another one than the page's reloads once.
  if (current) adoptLanguage(current.language);
  return current;
}

/**
 * Stores the client's interface language (ADR-0115): a language code, or null for the browser's. Resolves to whether
 * the page reloads to show it.
 * @param {string | null} language
 */
export async function changeClientLanguage(language) {
  const { user } = await api("PUT", "/auth/language", { language });
  if (current && user) current = { ...current, language: user.language };
  return adoptLanguage(user?.language ?? null);
}

/** Asks the server who is signed in; null when nobody is. Other failures are thrown (the shell offers Retry). */
export async function loadClientSession() {
  try {
    return adopt(await api("GET", "/auth/me"));
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return adopt({ user: null });
    throw e;
  }
}

/** @param {string} login @param {string} password */
export async function clientSignIn(login, password) {
  return adopt(await api("POST", "/auth/login", { login, password }));
}

/** Uses up the invite link and starts the session (POST /api/client/invite/accept). @param {string} token @param {string} password */
export async function acceptInvite(token, password) {
  return adopt(await api("POST", "/client/invite/accept", { token, password }));
}

/** @param {string} currentPassword @param {string} newPassword */
export async function clientChangePassword(currentPassword, newPassword) {
  await api("POST", "/auth/password", { currentPassword, newPassword, signOutOthers: true });
  return loadClientSession();
}

export async function clientSignOut() {
  await api("POST", "/auth/logout");
  adopt({ user: null });
}

/** The server said the session is gone (a 401 elsewhere). */
export function forgetClient() {
  adopt({ user: null });
}
