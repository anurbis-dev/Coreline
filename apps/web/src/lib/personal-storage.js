// Personal settings kept in this browser (ADR-0034): view settings, record layouts, the theme, panel widths, recent
// colors. Their keys carry the signed-in user's id, so two accounts on a shared workstation never see each other's.
// The browser already keeps storage per origin, so one server's settings never mix with another's.
// Keys start with `coreline-`. Before the rename (ADR-0035) they started with `ct-`; such a value moves to its new
// key the first time it is read, so nobody loses a theme or a layout.

/** Prefix of every key this client stores. */
export const KEY_PREFIX = "coreline-";
const LEGACY_PREFIX = "ct-";

/** The user the last session in this browser belonged to: lets the theme apply before the session is confirmed. */
const LAST_USER = `${KEY_PREFIX}last-user`;
const LEGACY_LAST_USER = `${LEGACY_PREFIX}last-user`;

/**
 * The key a base had before the rename, or null.
 * @param {string} base
 */
const legacyKey = (base) => (base.startsWith(KEY_PREFIX) ? LEGACY_PREFIX + base.slice(KEY_PREFIX.length) : null);

/** @typedef {Pick<Storage, "getItem" | "setItem" | "removeItem">} StorageLike */

/** @returns {StorageLike | null} */
function browserStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** @type {number | null} */
let owner = null;
{
  const storage = browserStorage();
  const last = Number(safeGet(storage, LAST_USER) ?? safeGet(storage, LEGACY_LAST_USER));
  owner = Number.isInteger(last) && last > 0 ? last : null;
}

/**
 * @param {StorageLike | null} storage
 * @param {string} key
 */
function safeGet(storage, key) {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/**
 * Whose settings are read and written from now on; the session calls it when the user changes.
 * @param {number | null} userId
 */
export function setStorageOwner(userId) {
  owner = userId;
  try {
    const storage = browserStorage();
    if (userId === null) storage?.removeItem(LAST_USER);
    else storage?.setItem(LAST_USER, String(userId));
    storage?.removeItem(LEGACY_LAST_USER);
  } catch {
    // Without storage nothing is kept anyway.
  }
}

/**
 * @param {string} base
 * @param {number} userId
 */
export const personalKey = (base, userId) => `${base}@${userId}`;

/**
 * A personal value. A value stored under the key from before the rename moves to the new key. A value stored under
 * the bare key, from before keys carried the user, moves to the first user who reads it, so it is kept once and never
 * shared.
 * @param {string} base
 * @param {{ storage?: StorageLike | null, userId?: number | null }} [options] for tests
 * @returns {string | null} null when nothing is stored, nobody is signed in, or storage is refused
 */
export function readPersonal(base, options = {}) {
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const userId = options.userId === undefined ? owner : options.userId;
  if (!storage || userId === null) return null;
  try {
    const key = personalKey(base, userId);
    const own = storage.getItem(key);
    if (own !== null) return own;
    const old = legacyKey(base);
    for (const from of old ? [personalKey(old, userId), base, old] : [base]) {
      const value = storage.getItem(from);
      if (value === null) continue;
      storage.setItem(key, value);
      storage.removeItem(from);
      return value;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Stores a personal value; without a signed-in user nothing is stored.
 * @param {string} base
 * @param {string} value
 * @param {{ storage?: StorageLike | null, userId?: number | null }} [options] for tests
 */
export function writePersonal(base, value, options = {}) {
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const userId = options.userId === undefined ? owner : options.userId;
  if (!storage || userId === null) return;
  try {
    storage.setItem(personalKey(base, userId), value);
  } catch {
    // Private windows may refuse storage; the setting then lasts for this page only.
  }
}
