// Accounts, sessions, and API keys (ADR-0009, ADR-0054). Raw tokens leave the server once and are stored only as
// SHA-256 hashes. Account changes are journaled as "_user" events; no password or hash ever goes into an event.

import { createHash, randomBytes, randomInt } from "node:crypto";
import type pg from "pg";
import { LOGIN_PATTERN, normalizeLogin, passwordProblem, uiLanguageOf, type UiLanguage } from "@coreline/shared";
import { appendEvents, inTransaction, notifyEvents, type EventOp } from "../journal.ts";
import { DUMMY_HASH_PROMISE, hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from "./password.ts";
import { loadSettings, type Settings } from "../settings.ts";

export interface User {
  id: number;
  login: string;
  name: string;
  email: string | null;
  isAdmin: boolean;
  active: boolean;
  /** Production record that "me" stands for in permission rules and filters. */
  person: { type: string; id: number } | null;
  /** The account must set a new password at its next interactive sign-in (ADR-0054). */
  mustChangePassword: boolean;
  /** A studio account, or a client account that sees only what is shared with its client groups (ADR-0098). */
  kind: UserKind;
  /** The interface language the user chose (ADR-0115), or null to follow the browser. */
  language: UiLanguage | null;
}

export const USER_KINDS = ["studio", "client"] as const;
export type UserKind = (typeof USER_KINDS)[number];

export interface Authenticated {
  user: User;
  via: "session" | "api_key";
  /** The session's id; null for an API key. */
  sessionId: number | null;
  /**
   * This session may only set a new password and sign out (ADR-0054): the account must change its password and the
   * session was not started by local sign-in. Never true for API keys.
   */
  passwordChangeRequired: boolean;
  /**
   * This session may only enrol a second factor and sign out (ADR-0114): the policy asked for one when it started with
   * a password and the account still has none. Never true for API keys.
   */
  twoFactorSetupRequired: boolean;
}

/** How a session started (ADR-0114). */
export type SessionMethod = "password" | "password_totp" | "password_recovery" | "sso" | "local";

export interface SessionInfo {
  id: number;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  local: boolean;
  method: SessionMethod;
  userAgent: string | null;
  /** The session making the request. */
  current: boolean;
}

export interface PasswordState {
  set: boolean;
  mustChange: boolean;
  changedAt: string | null;
  /** When a temporary password (from a reset) stops working; null for passwords that do not expire. */
  expiresAt: string | null;
}

/** An account as an administrator (or its owner) sees it; never the hash. */
export interface Account {
  user: User;
  createdAt: string;
  lastSignInAt: string | null;
  password: PasswordState;
  /** The second factor (ADR-0114); never the secret. `required`: the policy asks this account for one. */
  twoFactor: { enabled: boolean; enabledAt: string | null; recoveryCodesLeft: number; required: boolean };
  /** Provider identities linked to the account (ADR-0114). */
  identities: Array<{ id: number; provider: string; providerName: string; subject: string; email: string | null; createdAt: string; lastUsedAt: string | null }>;
  sessions: SessionInfo[];
  apiKeys: Awaited<ReturnType<AuthService["listApiKeys"]>>;
}

export interface SignedIn {
  token: string;
  user: User;
  expiresAt: string;
  passwordChangeRequired: boolean;
  twoFactorSetupRequired: boolean;
}

/** A right password on an account with a second factor (ADR-0114): the code is asked with this challenge. */
export interface TwoFactorChallenge {
  challenge: string;
  expiresAt: string;
}

/** What a password sign-in gives: a session, a second-factor challenge, or null for a wrong login or password. */
export type LoginResult = { session: SignedIn } | { challenge: TwoFactorChallenge } | null;

/** The studio signs in through its identity provider (ADR-0114); this login is not a break-glass account. */
export class SsoRequiredError extends Error {
  constructor() {
    super("this studio signs in through its identity provider");
  }
}

export class AuthError extends Error {}

/** The right temporary password, but older than TEMPORARY_PASSWORD_HOURS: an administrator must reset it again. */
export class TemporaryPasswordExpiredError extends Error {
  constructor() {
    super("this temporary password has expired; ask an administrator for a new one");
  }
}

/** How long a temporary password from a reset works (ADR-0054). */
export const TEMPORARY_PASSWORD_HOURS = 72;

/** Key of the built-in Administrator role (ADR-0044). */
export const ADMIN_ROLE = "admin";
/** Journal type of account changes (ADR-0054); the entity id is the user. */
export const USER_EVENT = "_user";

/** The default session lifetime; the setting auth.sessionDays changes it (ADR-0114). */
export const SESSION_DAYS = 30;
/** How long a second-factor challenge waits for its code, and how many wrong codes it takes (ADR-0114). */
export const CHALLENGE_MINUTES = 5;
export const CHALLENGE_ATTEMPTS = 5;
/** Minutes a session restricted to enrolling a second factor works before the person must sign in again. */
export const SETUP_SESSION_MINUTES = 30;
const LAST_SEEN_EVERY_MS = 5 * 60 * 1000;
const USER_AGENT_MAX = 200;
/** Temporary passwords: 16 characters from 31 that are hard to confuse (no 0/o, 1/l/i), in groups of four: ~79 bits. */
const TEMP_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** User columns plus whether the user is an administrator (the built-in role, ADR-0044); the users table is `u`. */
export const USER_COLUMNS = "u.*, user_is_admin(u.id) AS is_admin";

export const sha256 = (token: string) => createHash("sha256").update(token).digest();
export const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;
export const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).toISOString());

const isExpired = (v: unknown) => v !== null && v !== undefined && new Date(v as string).getTime() <= Date.now();

/** How a users row's password stands (`has_password` selected next to the row); never the hash. */
export function passwordState(row: Record<string, unknown>): PasswordState {
  return {
    set: Boolean(row.has_password),
    mustChange: Boolean(row.must_change_password),
    changedAt: iso(row.password_changed_at),
    expiresAt: row.has_password ? iso(row.password_expires_at) : null,
  };
}

export function rowToUser(r: Record<string, unknown>): User {
  const kind: UserKind = r.kind === "client" ? "client" : "studio";
  return {
    id: Number(r.id),
    login: r.login as string,
    name: r.name as string,
    email: (r.email as string | null) ?? null,
    // A client account is never an administrator (ADR-0098); user_is_admin() says so too.
    isAdmin: kind === "studio" && (r.is_admin as boolean),
    active: r.active as boolean,
    person: r.person_type ? { type: r.person_type as string, id: Number(r.person_id) } : null,
    mustChangePassword: Boolean(r.must_change_password),
    kind,
    language: uiLanguageOf(r.language),
  };
}

/** Whether the sign-in policy asks this account for a second factor: studio accounts with a password only. */
export function twoFactorRequiredFor(policy: Settings["auth.twoFactor"], user: Pick<User, "isAdmin" | "kind">, hasPassword: boolean): boolean {
  if (user.kind !== "studio" || !hasPassword) return false;
  return policy === "everyone" || (policy === "admins" && user.isAdmin);
}

/** Whether a password sign-in by this login is refused because the studio requires SSO (ADR-0114). */
export function ssoBlocksPassword(settings: Pick<Settings, "auth.ssoRequired" | "auth.breakGlass">, login: string, kind: UserKind | null): boolean {
  if (!settings["auth.ssoRequired"]) return false;
  // Client accounts are outside the studio's directory (ADR-0098); unknown logins answer like studio ones.
  if (kind === "client") return false;
  return !settings["auth.breakGlass"].includes(login);
}

/** A one-time password an administrator hands over: `abcd-efgh-jkmn-pqrs`. */
export function temporaryPassword(): string {
  const chars = Array.from({ length: 16 }, () => TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

/** Writes one account event in the caller's transaction and wakes realtime listeners at commit. */
export async function journalUser(c: pg.ClientBase, actorId: number | null, userId: number, op: EventOp, changes: Record<string, unknown>): Promise<void> {
  const { last } = await appendEvents(c, actorId, [{ entityType: USER_EVENT, entityId: userId, op, projectId: null, changes }]);
  await notifyEvents(c, last);
}

export interface NewUser {
  login: string;
  name: string;
  email?: string | null;
  password?: string | null;
  isAdmin?: boolean;
  person?: { type: string; id: number } | null;
  /** The user must set a new password at the first sign-in. */
  mustChangePassword?: boolean;
  /** Default "studio"; a client account cannot be an administrator or have a person link (ADR-0098). */
  kind?: UserKind;
}

export interface SessionMeta {
  userAgent?: string | undefined;
}

export interface PasswordOptions {
  /** Who does it, for the journal; null for system tools. */
  actorId?: number | null;
  /** Set the "must change at next sign-in" flag (default false: the password is final). */
  mustChange?: boolean;
  /** End the user's sessions (default true), except `keepSessionId`. */
  revokeSessions?: boolean;
  keepSessionId?: number | null;
  /** How the journal names it. */
  kind?: "set" | "reset" | "changed";
  /** The password stops working after this many hours (temporary passwords); unset: it does not expire. */
  expiresInHours?: number;
}

export class AuthService {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  /** `inSameTransaction` writes more in the account's own transaction (a client's first invite, ADR-0098). */
  async createUser(input: NewUser, actorId: number | null = null, inSameTransaction?: (c: pg.PoolClient, user: User) => Promise<void>): Promise<User> {
    const login = checkedLogin(input.login);
    if (!input.name.trim()) throw new AuthError("name is required");
    const email = checkedEmail(input.email);
    const hash = input.password ? await this.checkedHash(input.password, login) : null;
    const kind = input.kind ?? "studio";
    if (kind === "client" && (input.isAdmin || input.person)) throw new AuthError("a client account cannot be an administrator or be linked to a person");
    try {
      return await inTransaction(this.pool, async (client) => {
        const r = await client.query(
          `INSERT INTO users (login, name, email, password_hash, person_type, person_id, password_changed_at, must_change_password, kind)
           VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END, $7, $8) RETURNING id`,
          [login, input.name.trim(), email, hash, input.person?.type ?? null, input.person?.id ?? null, Boolean(input.mustChangePassword && hash), kind],
        );
        const id = Number(r.rows[0].id);
        if (input.isAdmin) {
          await client.query(`INSERT INTO role_assignments (role_id, user_id) SELECT id, $1 FROM roles WHERE key = $2`, [id, ADMIN_ROLE]);
          await client.query("UPDATE permissions_version SET version = version + 1");
        }
        const user = rowToUser((await client.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [id])).rows[0]);
        await journalUser(client, actorId, id, "create", {
          login: [null, user.login],
          name: [null, user.name],
          ...(user.email ? { email: [null, user.email] } : {}),
          ...(user.isAdmin ? { isAdmin: [null, true] } : {}),
          ...(user.person ? { person: [null, user.person] } : {}),
          ...(hash ? { password: "set" } : {}),
          ...(user.mustChangePassword ? { mustChangePassword: [null, true] } : {}),
          ...(kind === "client" ? { kind: [null, kind] } : {}),
        });
        if (inSameTransaction) await inSameTransaction(client, user);
        return user;
      });
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new AuthError(`login "${login}" is taken`);
      throw e;
    }
  }

  /**
   * Sets a user's password (an administrator, a system tool, or the user through `changeOwnPassword`). Ends the
   * user's other sessions unless told not to. Returns how many sessions ended.
   */
  async setPassword(userId: number, password: string, options: PasswordOptions = {}): Promise<{ sessionsRevoked: number }> {
    const user = await this.getUser(userId);
    if (!user) throw new AuthError(`user ${userId} does not exist`);
    const hash = await this.checkedHash(password, user.login);
    const mustChange = options.mustChange ?? false;
    return inTransaction(this.pool, async (c) => {
      await c.query(
        `UPDATE users SET password_hash = $2, password_changed_at = now(), must_change_password = $3, updated_at = now(),
           password_expires_at = CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(hours => $4::int) END
         WHERE id = $1`,
        [userId, hash, mustChange, options.expiresInHours ?? null],
      );
      const sessionsRevoked = options.revokeSessions === false ? 0 : await deleteSessions(c, userId, options.keepSessionId ?? null);
      await journalUser(c, options.actorId ?? null, userId, "update", {
        password: options.kind ?? "set",
        ...(user.mustChangePassword !== mustChange ? { mustChangePassword: [user.mustChangePassword, mustChange] } : {}),
        ...(sessionsRevoked ? { sessionsRevoked } : {}),
      });
      return { sessionsRevoked };
    });
  }

  /** A generated one-time password; the user must replace it at the next sign-in. The caller shows it once. */
  async resetPassword(userId: number, options: Omit<PasswordOptions, "mustChange" | "kind"> = {}): Promise<{ temporaryPassword: string; sessionsRevoked: number }> {
    const password = temporaryPassword();
    const { sessionsRevoked } = await this.setPassword(userId, password, { ...options, mustChange: true, kind: "reset", expiresInHours: TEMPORARY_PASSWORD_HOURS });
    return { temporaryPassword: password, sessionsRevoked };
  }

  /**
   * The user's interface language (ADR-0115): one the web client has a translation for, or null for the browser's.
   * Journaled like other account changes; a repeat of the stored value writes nothing.
   */
  async setLanguage(userId: number, language: UiLanguage | null, actorId: number | null = userId): Promise<User> {
    return inTransaction(this.pool, async (c) => {
      const before = await c.query("SELECT language FROM users WHERE id = $1 FOR UPDATE", [userId]);
      if (!before.rowCount) throw new AuthError(`user ${userId} does not exist`);
      const was = (before.rows[0].language as string | null) ?? null;
      if (was !== language) {
        await c.query("UPDATE users SET language = $2, updated_at = now() WHERE id = $1", [userId, language]);
        await journalUser(c, actorId, userId, "update", { language: [was, language] });
      }
      return rowToUser((await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [userId])).rows[0]);
    });
  }

  /** Sets or clears "must change the password at next sign-in" without touching the password. */
  async requirePasswordChange(userId: number, required: boolean, actorId: number | null = null): Promise<User> {
    return inTransaction(this.pool, async (c) => {
      const before = await c.query("SELECT must_change_password, password_hash IS NOT NULL AS has_password FROM users WHERE id = $1 FOR UPDATE", [userId]);
      if (!before.rowCount) throw new AuthError(`user ${userId} does not exist`);
      // Without a password there is nothing to change at sign-in; reset or set one instead.
      if (required && !before.rows[0].has_password) throw new AuthError("the user has no password; set or reset one instead");
      const was = before.rows[0].must_change_password as boolean;
      if (was !== required) {
        await c.query("UPDATE users SET must_change_password = $2, updated_at = now() WHERE id = $1", [userId, required]);
        await journalUser(c, actorId, userId, "update", { mustChangePassword: [was, required] });
      }
      return rowToUser((await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [userId])).rows[0]);
    });
  }

  /**
   * The user replaces their own password. `current` is checked when the account has one (constant time, and a hash
   * runs either way); false means it was wrong. Clears the "must change" flag; other sessions end unless told not to.
   */
  async changeOwnPassword(
    userId: number,
    current: string | null,
    next: string,
    options: { keepSessionId: number | null; signOutOthers?: boolean; skipCurrent?: boolean },
  ): Promise<{ ok: false } | { ok: true; sessionsRevoked: number }> {
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1 AND u.active`, [userId]);
    const row = r.rows[0];
    if (!row) throw new AuthError("no such active user");
    // Administrators can already set any account's password, their own included, without it (ADR-0054), so the
    // current one proves nothing for them and is not asked.
    const stored: string | null = options.skipCurrent ? null : (row.password_hash ?? null);
    if (stored) {
      const ok = await verifyPassword(current ?? "", stored);
      if (!ok) return { ok: false };
      if (isExpired(row.password_expires_at)) throw new TemporaryPasswordExpiredError();
    }
    if (stored && current === next) throw new AuthError("the new password must differ from the current one");
    const { sessionsRevoked } = await this.setPassword(userId, next, {
      actorId: userId,
      mustChange: false,
      revokeSessions: options.signOutOthers !== false,
      keepSessionId: options.keepSessionId,
      kind: "changed",
    });
    return { ok: true, sessionsRevoked };
  }

  /**
   * Returns a new session, or null for a wrong login or password (indistinguishable to the caller). The right
   * temporary password after it expired throws TemporaryPasswordExpiredError.
   */
  async login(login: string, password: string, meta: SessionMeta = {}): Promise<SignedIn | null> {
    const r = await this.passwordSignIn(login, password, meta);
    if (r && "challenge" in r) throw new AuthError("this account signs in with a second factor; use passwordSignIn");
    return r ? r.session : null;
  }

  /**
   * A password sign-in (ADR-0114): a session, a challenge for the second factor when the account has one, or null for a
   * wrong login or password. Throws SsoRequiredError and TemporaryPasswordExpiredError.
   */
  async passwordSignIn(login: string, password: string, meta: SessionMeta = {}): Promise<LoginResult> {
    const normalized = normalizeLogin(login);
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.login = $1`, [normalized]);
    const row = r.rows[0];
    const settings = await loadSettings(this.pool);
    // SSO required (ADR-0114): refused before the password is looked at, so the answer says nothing about it; one hash
    // still runs so timing does not tell break-glass logins apart.
    if (ssoBlocksPassword(settings, normalized, row ? (row.kind as UserKind) : null)) {
      await verifyPassword(password, await DUMMY_HASH_PROMISE);
      throw new SsoRequiredError();
    }
    const stored: string | null = row?.password_hash ?? null;
    // Always run one hash so an unknown login takes as long as a wrong password.
    const ok = await verifyPassword(password, stored ?? (await DUMMY_HASH_PROMISE));
    if (!row || !stored || !ok || !row.active) {
      // A break-glass login with a wrong password answers like every other login while SSO is required, so the answer
      // never tells which logins are break-glass accounts.
      if (settings["auth.ssoRequired"] && (!row || row.kind === "studio")) throw new SsoRequiredError();
      return null;
    }
    if (isExpired(row.password_expires_at)) throw new TemporaryPasswordExpiredError();
    if (row.totp_enabled_at) return { challenge: await this.createChallenge(Number(row.id), meta) };
    const user = rowToUser(row);
    const setup = twoFactorRequiredFor(settings["auth.twoFactor"], user, true);
    return { session: await this.openSession(row, "password", meta, { twoFactorSetup: setup, sessionDays: settings["auth.sessionDays"] }) };
  }

  /** A second-factor challenge for a user whose password was right; older challenges of the user are dropped. */
  private async createChallenge(userId: number, meta: SessionMeta): Promise<TwoFactorChallenge> {
    const challenge = newToken("ctc");
    const userAgent = meta.userAgent ? meta.userAgent.slice(0, USER_AGENT_MAX) : null;
    const r = await this.pool.query(
      `WITH gone AS (DELETE FROM auth_challenges WHERE user_id = $2 OR expires_at <= now())
       INSERT INTO auth_challenges (token_hash, user_id, user_agent, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4)) RETURNING expires_at`,
      [sha256(challenge), userId, userAgent, CHALLENGE_MINUTES],
    );
    return { challenge, expiresAt: iso(r.rows[0].expires_at)! };
  }

  /** A session for an active user without a password: local sign-in on a developer's machine (ADR-0029). */
  async localSession(login: string, meta: SessionMeta = {}): Promise<SignedIn | null> {
    // Never a client account (ADR-0098): local sign-in is a developer's shortcut into the studio app.
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.login = $1 AND u.active AND u.kind = 'studio'`, [normalizeLogin(login)]);
    return r.rows[0] ? this.openSession(r.rows[0], "local", meta) : null;
  }

  /**
   * Starts a session for a users row (selected with USER_COLUMNS) once the person proved who they are: a password, a
   * password and a second factor, a provider (ADR-0114), or local sign-in.
   */
  async openSession(
    row: Record<string, any>,
    method: SessionMethod,
    meta: SessionMeta,
    options: { twoFactorSetup?: boolean; sessionDays?: number } = {},
  ): Promise<SignedIn> {
    const token = newToken("cts");
    const userAgent = meta.userAgent ? meta.userAgent.slice(0, USER_AGENT_MAX) : null;
    const local = method === "local";
    const days = options.sessionDays ?? (await loadSettings(this.pool))["auth.sessionDays"];
    const twoFactorSetup = Boolean(options.twoFactorSetup) && !row.totp_enabled_at;
    const s = await this.pool.query(
      `WITH s AS (
         INSERT INTO sessions (token_hash, user_id, expires_at, local, user_agent, method, two_factor_setup)
         VALUES ($1, $2, now() + make_interval(days => $3), $4, $5, $6, $7)
         RETURNING expires_at
       ), u AS (UPDATE users SET last_sign_in_at = now() WHERE id = $2)
       SELECT expires_at FROM s`,
      [sha256(token), row.id, days, local, userAgent, method, twoFactorSetup],
    );
    const user = rowToUser(row);
    // A provider or this machine proved the person; a password they must change is the password sign-in's business.
    const passwordChangeRequired = user.mustChangePassword && (method === "password" || method === "password_totp" || method === "password_recovery");
    return { token, user, expiresAt: iso(s.rows[0].expires_at)!, passwordChangeRequired, twoFactorSetupRequired: twoFactorSetup };
  }

  async logout(token: string): Promise<void> {
    await this.pool.query("DELETE FROM sessions WHERE token_hash = $1", [sha256(token)]);
  }

  /** Resolves a session token or an API key to an active user. */
  async authenticate(token: string): Promise<Authenticated | null> {
    if (!token) return null;
    const hash = sha256(token);
    if (token.startsWith("cts_")) {
      const r = await this.pool.query(
        `SELECT ${USER_COLUMNS}, s.id AS session_id, s.local AS session_local, s.method AS session_method, s.two_factor_setup, s.last_seen_at
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active
           AND NOT (s.two_factor_setup AND u.totp_enabled_at IS NULL AND s.created_at < now() - make_interval(mins => $2))`,
        // A session that may only enrol a second factor (ADR-0114) skips the password at enrolment, so it lasts minutes,
        // not days; once the second factor is on it is an ordinary session with its full lifetime.
        [hash, SETUP_SESSION_MINUTES],
      );
      const row = r.rows[0];
      if (!row) return null;
      if (Date.now() - Date.parse(row.last_seen_at) > LAST_SEEN_EVERY_MS) {
        await this.pool.query("UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1", [hash]);
      }
      // `id` in the row is the user's; the session's own id comes as session_id.
      const user = rowToUser(row);
      const passwordSession = ["password", "password_totp", "password_recovery"].includes(row.session_method);
      return {
        user,
        via: "session",
        sessionId: Number(row.session_id),
        passwordChangeRequired: user.mustChangePassword && passwordSession,
        twoFactorSetupRequired: Boolean(row.two_factor_setup) && !row.totp_enabled_at,
      };
    }
    if (token.startsWith("ctk_")) {
      const r = await this.pool.query(
        `UPDATE api_keys k SET last_used_at = now() FROM users u
         WHERE k.token_hash = $1 AND u.id = k.user_id AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND u.active
           AND u.kind = 'studio'
         RETURNING ${USER_COLUMNS}`,
        [hash],
      );
      // API keys belong to scripts and Decks, which cannot answer a password prompt: they keep working (ADR-0054).
      return r.rows[0] ? { user: rowToUser(r.rows[0]), via: "api_key", sessionId: null, passwordChangeRequired: false, twoFactorSetupRequired: false } : null;
    }
    return null;
  }

  async createApiKey(userId: number, name: string, expiresAt?: string | null, actorId: number | null = userId): Promise<{ id: number; token: string }> {
    if (!name.trim()) throw new AuthError("API key name is required");
    // Scripts and Decks are studio tools: a client's key would never authenticate (ADR-0098), so none is made.
    const kind = (await this.pool.query("SELECT kind FROM users WHERE id = $1", [userId])).rows[0]?.kind;
    if (kind === "client") throw new AuthError("client accounts have no API keys");
    const token = newToken("ctk");
    return inTransaction(this.pool, async (c) => {
      const r = await c.query(`INSERT INTO api_keys (token_hash, user_id, name, expires_at) VALUES ($1, $2, $3, $4) RETURNING id`, [
        sha256(token),
        userId,
        name.trim(),
        expiresAt ?? null,
      ]);
      const id = Number(r.rows[0].id);
      await journalUser(c, actorId, userId, "update", { apiKeyCreated: { id, name: name.trim() } });
      return { id, token };
    });
  }

  async listApiKeys(userId: number) {
    const r = await this.pool.query(
      `SELECT id, name, created_at, last_used_at, expires_at, revoked_at FROM api_keys WHERE user_id = $1 ORDER BY id`,
      [userId],
    );
    return r.rows.map((k) => ({
      id: Number(k.id),
      name: k.name as string,
      createdAt: iso(k.created_at)!,
      lastUsedAt: iso(k.last_used_at),
      expiresAt: iso(k.expires_at),
      revoked: k.revoked_at !== null,
    }));
  }

  async revokeApiKey(userId: number, keyId: number, actorId: number | null = userId): Promise<boolean> {
    return inTransaction(this.pool, async (c) => {
      const r = await c.query(`UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING name`, [keyId, userId]);
      if (r.rowCount !== 1) return false;
      await journalUser(c, actorId, userId, "update", { apiKeyRevoked: { id: keyId, name: r.rows[0].name } });
      return true;
    });
  }

  /** The user's sessions that have not expired, newest first; `currentId` marks the one asking. */
  async listSessions(userId: number, currentId: number | null = null): Promise<SessionInfo[]> {
    const r = await this.pool.query(
      `SELECT id, created_at, last_seen_at, expires_at, local, method, user_agent FROM sessions
       WHERE user_id = $1 AND expires_at > now() ORDER BY last_seen_at DESC, id DESC`,
      [userId],
    );
    return r.rows.map((s) => ({
      id: Number(s.id),
      createdAt: iso(s.created_at)!,
      lastSeenAt: iso(s.last_seen_at)!,
      expiresAt: iso(s.expires_at)!,
      local: s.local as boolean,
      method: s.method as SessionMethod,
      userAgent: (s.user_agent as string | null) ?? null,
      current: Number(s.id) === currentId,
    }));
  }

  /** Ends every session of the user except `keepSessionId`; returns how many ended. */
  async revokeSessions(userId: number, options: { actorId?: number | null; keepSessionId?: number | null } = {}): Promise<number> {
    return inTransaction(this.pool, async (c) => {
      const n = await deleteSessions(c, userId, options.keepSessionId ?? null);
      if (n) await journalUser(c, options.actorId ?? null, userId, "update", { sessionsRevoked: n });
      return n;
    });
  }

  /** Ends one session of the user; false when there is no such session. */
  async revokeSession(userId: number, sessionId: number, actorId: number | null = null): Promise<boolean> {
    return inTransaction(this.pool, async (c) => {
      const r = await c.query("DELETE FROM sessions WHERE id = $1 AND user_id = $2", [sessionId, userId]);
      if (r.rowCount !== 1) return false;
      await journalUser(c, actorId, userId, "update", { sessionsRevoked: 1 });
      return true;
    });
  }

  /** Everything about an account except secrets, for the admin account page and "My account". */
  async account(userId: number, currentSessionId: number | null = null): Promise<Account | null> {
    const r = await this.pool.query(
      `SELECT ${USER_COLUMNS}, u.password_hash IS NOT NULL AS has_password FROM users u WHERE u.id = $1`,
      [userId],
    );
    const row = r.rows[0];
    if (!row) return null;
    const [sessions, apiKeys, codes, identities, settings] = await Promise.all([
      this.listSessions(userId, currentSessionId),
      this.listApiKeys(userId),
      this.pool.query("SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL", [userId]),
      this.pool.query(
        `SELECT i.id, p.key, p.name, i.subject, i.email, i.created_at, i.last_used_at FROM user_identities i
         JOIN identity_providers p ON p.id = i.provider_id WHERE i.user_id = $1 ORDER BY i.id`,
        [userId],
      ),
      loadSettings(this.pool),
    ]);
    const user = rowToUser(row);
    return {
      user,
      createdAt: iso(row.created_at)!,
      lastSignInAt: iso(row.last_sign_in_at),
      password: passwordState(row),
      twoFactor: {
        enabled: row.totp_enabled_at !== null,
        enabledAt: iso(row.totp_enabled_at),
        recoveryCodesLeft: row.totp_enabled_at !== null ? Number(codes.rows[0].n) : 0,
        required: twoFactorRequiredFor(settings["auth.twoFactor"], user, Boolean(row.has_password)),
      },
      identities: identities.rows.map((i) => ({
        id: Number(i.id),
        provider: i.key as string,
        providerName: i.name as string,
        subject: i.subject as string,
        email: (i.email as string | null) ?? null,
        createdAt: iso(i.created_at)!,
        lastUsedAt: iso(i.last_used_at),
      })),
      sessions,
      apiKeys,
    };
  }

  async getUser(id: number): Promise<User | null> {
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [id]);
    return r.rows[0] ? rowToUser(r.rows[0]) : null;
  }

  async countUsers(): Promise<number> {
    return Number((await this.pool.query("SELECT count(*) AS n FROM users")).rows[0].n);
  }

  private async checkedHash(password: string, login: string): Promise<string> {
    const problem = passwordProblem(password, login);
    if (problem === "too_short") throw new AuthError(`password must have at least ${MIN_PASSWORD_LENGTH} characters`);
    if (problem === "too_long") throw new AuthError("password is too long");
    if (problem === "same_as_login") throw new AuthError("password must not be the login");
    return hashPassword(password);
  }
}

/** Ends the user's sessions except one; returns how many ended. */
async function deleteSessions(c: pg.ClientBase, userId: number, keepSessionId: number | null): Promise<number> {
  const r = await c.query("DELETE FROM sessions WHERE user_id = $1 AND ($2::bigint IS NULL OR id <> $2)", [userId, keepSessionId]);
  return r.rowCount ?? 0;
}

/** A valid, normalized login, or an AuthError. */
export function checkedLogin(login: string): string {
  const normalized = normalizeLogin(login);
  if (!LOGIN_PATTERN.test(normalized)) throw new AuthError("login must be lowercase letters, digits, dot, dash or underscore, at most 64 characters");
  return normalized;
}

/** Null for no email; otherwise something with one "@" and no spaces, at most 320 characters. */
export function checkedEmail(email: string | null | undefined): string | null {
  const v = email?.trim() ?? "";
  if (!v) return null;
  if (v.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(v)) throw new AuthError("email must look like name@example.com");
  return v;
}
