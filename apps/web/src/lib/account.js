// Account pages' logic (ADR-0054): how a password stands, which device a session is, the problem with a new password.
// Pure, so it is tested without a browser.

/**
 * @typedef {{ set: boolean, mustChange: boolean, changedAt: string | null, expiresAt?: string | null }} PasswordState
 * @typedef {{ id: number, createdAt: string, lastSeenAt: string, expiresAt: string, local: boolean, method?: string, userAgent: string | null, current: boolean }} Session
 * @typedef {{ id: number, name: string, createdAt: string, lastUsedAt: string | null, expiresAt: string | null, revoked: boolean }} ApiKey
 * @typedef {import("./session.js").User & { active: boolean }} AccountUser
 * @typedef {{ enabled: boolean, enabledAt: string | null, recoveryCodesLeft: number, required: boolean }} TwoFactorState
 * @typedef {{ id: number, provider: string, providerName: string, subject: string, email: string | null, createdAt: string, lastUsedAt: string | null }} Identity
 * @typedef {{ user: AccountUser, createdAt: string, lastSignInAt: string | null, password: PasswordState, twoFactor: TwoFactorState, identities: Identity[], sessions: Session[], apiKeys: ApiKey[] }} Account
 */

/**
 * The translation key for how the password stands.
 * @param {PasswordState} p
 */
export function passwordStateKey(p) {
  if (!p.set) return "account.passwordNotSet";
  return p.mustChange ? "account.passwordMustChange" : "account.passwordSet";
}

/**
 * When a temporary password (from a reset, ADR-0054) stops working: the translation key and the moment, or null for a
 * password that does not expire.
 * @param {PasswordState} p
 * @param {number} [now]
 * @returns {{ key: string, at: string } | null}
 */
export function temporaryExpiry(p, now = Date.now()) {
  if (!p.set || !p.expiresAt) return null;
  return { key: Date.parse(p.expiresAt) <= now ? "account.temporaryExpired" : "account.temporaryExpires", at: p.expiresAt };
}

/** @type {[string, string][]} */
const BROWSERS = [
  ["Edg/", "Edge"],
  ["OPR/", "Opera"],
  ["Firefox/", "Firefox"],
  ["Chrome/", "Chrome"],
  ["Safari/", "Safari"],
  ["Electron/", "Coreline Deck"],
  ["node", "Script"],
];
/** @type {[string, string][]} */
const SYSTEMS = [
  ["Windows", "Windows"],
  ["iPhone", "iPhone"],
  ["iPad", "iPad"],
  ["Android", "Android"],
  ["Mac OS X", "macOS"],
  ["Linux", "Linux"],
];

/**
 * A short name for the program behind a session, from its User-Agent: "Chrome · Windows"; null when unknown.
 * @param {string | null} userAgent
 */
export function deviceName(userAgent) {
  if (!userAgent) return null;
  // The Deck is Electron, which also says Chrome: look for it first.
  const browser = userAgent.includes("Electron/") ? "Coreline Deck" : BROWSERS.find(([needle]) => userAgent.includes(needle))?.[1];
  const system = SYSTEMS.find(([needle]) => userAgent.includes(needle))?.[1];
  const parts = [browser, system].filter(Boolean);
  return parts.length ? parts.join(" · ") : userAgent.slice(0, 60);
}

/**
 * The translation key for a problem with a new password, checked as the server does (packages/shared/src/accounts.ts),
 * plus the confirmation; null when it may be sent.
 * @param {string | null} problem from passwordProblem()
 * @param {string} password
 * @param {string} confirm
 */
export function newPasswordError(problem, password, confirm) {
  if (problem === "too_short") return "account.ruleTooShort";
  if (problem === "too_long") return "account.ruleTooLong";
  if (problem === "same_as_login") return "account.ruleSameAsLogin";
  if (password !== confirm) return "account.confirmMismatch";
  return null;
}
