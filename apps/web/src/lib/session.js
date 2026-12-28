// The signed-in user, shared by the shell and the pages.

import { ApiError, api } from "./api.js";
import { store, versionsOf } from "./local-store.js";
import { setStorageOwner } from "./personal-storage.js";
import { adoptLanguage } from "../i18n/index.js";

/**
 * @typedef {{ id: number, login: string, name: string, email: string | null, isAdmin: boolean,
 *   person: { type: string, id: number } | null, mustChangePassword?: boolean, kind?: "studio" | "client",
 *   language?: string | null }} User
 */

/** @type {User | null} */
let current = null;
/** This session may only set a new password until it does (ADR-0054). */
let changeRequired = false;
/** This session may only enrol a second factor until it does (ADR-0114). */
let setupRequired = false;

export function currentUser() {
  return current;
}

/** Whether the signed-in session must set a new password before anything else (ADR-0054). */
export function passwordChangeRequired() {
  return changeRequired;
}

/** Whether the signed-in session must set up two-factor authentication before anything else (ADR-0114). */
export function twoFactorSetupRequired() {
  return setupRequired && !changeRequired;
}

/** @type {Set<() => void>} */
const resets = new Set();

/**
 * Registers a function that drops per-user state (the realtime socket, caches) whenever the signed-in user changes,
 * so nothing loaded for one user is shown to the next one in the same tab.
 * @param {() => void} fn
 */
export function onSessionChange(fn) {
  resets.add(fn);
}

/**
 * @param {User | null} user
 * @param {boolean} [mustChange] the session must set a new password first
 * @param {string | null} [cacheEpoch] what the browser's stored data must belong to (ADR-0057), when the server said
 * @param {boolean} [mustEnrol] the session must set up a second factor first (ADR-0114)
 */
function setUser(user, mustChange = false, cacheEpoch = null, mustEnrol = false) {
  const changed = (current?.id ?? null) !== (user?.id ?? null);
  current = user;
  changeRequired = Boolean(user && mustChange);
  setupRequired = Boolean(user && mustEnrol);
  // Personal settings follow the user before anything reloads them.
  setStorageOwner(user?.id ?? null);
  // Stored data is someone else's or the session is gone: cleared before anything reads it (rule 3).
  if (user) void store.adopt(user.id, cacheEpoch);
  else void store.forget();
  if (changed) for (const fn of resets) fn();
  // The user's language follows them across devices (ADR-0115); another one than the page's reloads once.
  if (user) adoptLanguage(user.language);
}

/** Forgets the user after the server said the session is gone. */
export function forgetSession() {
  setUser(null);
}

/** Asks the server who is signed in; `null` when nobody is. Other errors are thrown. */
export async function loadSession() {
  try {
    const me = await api("GET", "/auth/me");
    const { user, passwordChangeRequired, twoFactorSetupRequired, cacheEpoch } = me;
    const epoch = typeof cacheEpoch === "string" && cacheEpoch ? cacheEpoch : null;
    // The first page draws from the store only once it is known to be this person's, at this epoch, without what
    // schema changes since then made old (ADR-0060).
    if (user) await store.adopt(user.id, epoch, versionsOf(me));
    setUser(user, passwordChangeRequired, epoch, twoFactorSetupRequired);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) throw e;
    setUser(null);
  }
  return current;
}

/**
 * A password sign-in: the user, or the challenge of a second factor to answer with `completeSignIn` (ADR-0114).
 * @param {string} login
 * @param {string} password
 * @returns {Promise<{ user: User } | { challenge: string }>}
 */
export async function signIn(login, password) {
  const body = await api("POST", "/auth/login", { login, password });
  if (body.twoFactorRequired) return { challenge: String(body.challenge) };
  setUser(body.user, body.passwordChangeRequired, null, body.twoFactorSetupRequired);
  remember(SIGNED_OUT, null);
  return { user: /** @type {User} */ (body.user) };
}

/**
 * The second step of a password sign-in: an authenticator code or a recovery code (ADR-0114).
 * @param {string} challenge
 * @param {{ code?: string, recoveryCode?: string }} factor
 */
export async function completeSignIn(challenge, factor) {
  const body = await api("POST", "/auth/login/2fa", { challenge, ...factor });
  setUser(body.user, body.passwordChangeRequired, null, body.twoFactorSetupRequired);
  remember(SIGNED_OUT, null);
  return /** @type {User} */ (body.user);
}

/** Sign-in providers for the sign-in page (ADR-0114); an older server or a failure gives none. */
export async function signInProviders() {
  try {
    const body = await api("GET", "/auth/providers");
    return { providers: /** @type {{ key: string, name: string }[]} */ (body.providers ?? []), ssoRequired: Boolean(body.ssoRequired) };
  } catch {
    return { providers: [], ssoRequired: false };
  }
}

export async function signOut() {
  await api("POST", "/auth/logout");
  setUser(null);
  // Local sign-in would bring the person straight back; the sign-in page waits for a click instead.
  remember(SIGNED_OUT, "1");
}

/**
 * Replaces the signed-in user's password (POST /api/auth/password, ADR-0054); the session continues.
 * @param {string | null} currentPassword null when the account has none yet
 * @param {string} newPassword
 * @param {boolean} [signOutOthers] end the account's other sessions (the server's default is yes)
 */
export async function changePassword(currentPassword, newPassword, signOutOthers = true) {
  const result = await api("POST", "/auth/password", { ...(currentPassword !== null ? { currentPassword } : {}), newPassword, signOutOthers });
  await loadSession();
  return /** @type {{ ok: true, sessionsRevoked: number }} */ (result);
}

/**
 * Stores the signed-in user's interface language on the server (ADR-0115): a language code, or null for the browser's.
 * The page reloads when the language shown changes; resolves to whether it does.
 * @param {string | null} language
 */
export async function changeLanguage(language) {
  const { user } = await api("PUT", "/auth/language", { language });
  if (current && user) current = { ...current, language: user.language };
  return adoptLanguage(user?.language ?? null);
}

/** Set in this tab after signing out. */
const SIGNED_OUT = "coreline-signed-out";

/**
 * @param {string} key
 * @param {string | null} value
 */
function remember(key, value) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Storage may be refused (private windows); the page then signs in by itself after a sign-out too.
  }
}

/** Whether the person signed out in this tab. */
export function signedOutHere() {
  try {
    return sessionStorage.getItem(SIGNED_OUT) === "1";
  } catch {
    return false;
  }
}

/**
 * The login this machine may sign in as without a password (ADR-0029), or null.
 * @returns {Promise<string | null>}
 */
export async function localLogin() {
  try {
    return (await api("GET", "/auth/local")).login ?? null;
  } catch {
    return null;
  }
}

/** Signs in without a password from this machine (ADR-0029). */
export async function signInLocally() {
  const { user, passwordChangeRequired, twoFactorSetupRequired } = await api("POST", "/auth/local", {});
  setUser(user, passwordChangeRequired, null, twoFactorSetupRequired);
  remember(SIGNED_OUT, null);
  return /** @type {User} */ (user);
}
