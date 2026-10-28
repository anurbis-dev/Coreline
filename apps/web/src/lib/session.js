// The signed-in user, shared by the shell and the pages.

import { ApiError, api } from "./api.js";

/**
 * @typedef {{ id: number, login: string, name: string, email: string | null, isAdmin: boolean,
 *   person: { type: string, id: number } | null }} User
 */

/** @type {User | null} */
let current = null;

export function currentUser() {
  return current;
}

/** @param {User | null} user */
function setUser(user) {
  current = user;
}

/** Forgets the user after the server said the session is gone. */
export function forgetSession() {
  setUser(null);
}

/** Asks the server who is signed in; `null` when nobody is. Other errors are thrown. */
export async function loadSession() {
  try {
    const { user } = await api("GET", "/auth/me");
    setUser(user);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) throw e;
    setUser(null);
  }
  return current;
}

/**
 * @param {string} login
 * @param {string} password
 */
export async function signIn(login, password) {
  const { user } = await api("POST", "/auth/login", { login, password });
  setUser(user);
  return /** @type {User} */ (user);
}

export async function signOut() {
  await api("POST", "/auth/logout");
  setUser(null);
}
