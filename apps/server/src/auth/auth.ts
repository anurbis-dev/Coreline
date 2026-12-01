// Accounts, sessions, and API keys (ADR-0009). Raw tokens leave the server once and are stored only as SHA-256 hashes.

import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { DUMMY_HASH_PROMISE, hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from "./password.ts";

export interface User {
  id: number;
  login: string;
  name: string;
  email: string | null;
  isAdmin: boolean;
  active: boolean;
  /** Production record that "me" stands for in permission rules and filters. */
  person: { type: string; id: number } | null;
}

export interface Authenticated {
  user: User;
  via: "session" | "api_key";
}

export class AuthError extends Error {}

/** Key of the built-in Administrator role (ADR-0044). */
export const ADMIN_ROLE = "admin";

export const SESSION_DAYS = 30;
const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LAST_SEEN_EVERY_MS = 5 * 60 * 1000;

/** User columns plus whether the user is an administrator (the built-in role, ADR-0044); the users table is `u`. */
export const USER_COLUMNS = "u.*, user_is_admin(u.id) AS is_admin";

const sha256 = (token: string) => createHash("sha256").update(token).digest();
const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

export function rowToUser(r: Record<string, unknown>): User {
  return {
    id: r.id as number,
    login: r.login as string,
    name: r.name as string,
    email: (r.email as string | null) ?? null,
    isAdmin: r.is_admin as boolean,
    active: r.active as boolean,
    person: r.person_type ? { type: r.person_type as string, id: r.person_id as number } : null,
  };
}

export interface NewUser {
  login: string;
  name: string;
  email?: string | null;
  password?: string | null;
  isAdmin?: boolean;
  person?: { type: string; id: number } | null;
}

export class AuthService {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async createUser(input: NewUser): Promise<User> {
    const login = input.login.trim().toLowerCase();
    if (!LOGIN_RE.test(login)) throw new AuthError("login must be lowercase letters, digits, dot, dash or underscore, at most 64 characters");
    if (!input.name.trim()) throw new AuthError("name is required");
    const hash = input.password ? await this.checkedHash(input.password) : null;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query(
        `INSERT INTO users (login, name, email, password_hash, person_type, person_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [login, input.name.trim(), input.email ?? null, hash, input.person?.type ?? null, input.person?.id ?? null],
      );
      const id = Number(r.rows[0].id);
      if (input.isAdmin) {
        await client.query(
          `INSERT INTO role_assignments (role_id, user_id) SELECT id, $1 FROM roles WHERE key = $2`,
          [id, ADMIN_ROLE],
        );
        await client.query("UPDATE permissions_version SET version = version + 1");
      }
      const user = await client.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [id]);
      await client.query("COMMIT");
      return rowToUser(user.rows[0]);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      if ((e as { code?: string }).code === "23505") throw new AuthError(`login "${login}" is taken`);
      throw e;
    } finally {
      client.release();
    }
  }

  async setPassword(userId: number, password: string): Promise<void> {
    const hash = await this.checkedHash(password);
    await this.pool.query("UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1", [userId, hash]);
    // A new password ends every existing session.
    await this.pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
  }

  /** Returns a new session token, or null for a wrong login or password (indistinguishable to the caller). */
  async login(login: string, password: string): Promise<{ token: string; user: User; expiresAt: string } | null> {
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.login = $1`, [login.trim().toLowerCase()]);
    const row = r.rows[0];
    const stored: string | null = row?.password_hash ?? null;
    // Always run one hash so an unknown login takes as long as a wrong password.
    const ok = await verifyPassword(password, stored ?? (await DUMMY_HASH_PROMISE));
    if (!row || !stored || !ok || !row.active) return null;
    return this.startSession(row);
  }

  /** A session for an active user without a password: local sign-in on a developer's machine (ADR-0029). */
  async localSession(login: string): Promise<{ token: string; user: User; expiresAt: string } | null> {
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.login = $1 AND u.active`, [login.trim().toLowerCase()]);
    return r.rows[0] ? this.startSession(r.rows[0]) : null;
  }

  private async startSession(row: Record<string, any>): Promise<{ token: string; user: User; expiresAt: string }> {
    const token = newToken("cts");
    const s = await this.pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3)) RETURNING expires_at`,
      [sha256(token), row.id, SESSION_DAYS],
    );
    return { token, user: rowToUser(row), expiresAt: s.rows[0].expires_at };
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
        `SELECT ${USER_COLUMNS}, s.last_seen_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`,
        [hash],
      );
      const row = r.rows[0];
      if (!row) return null;
      if (Date.now() - Date.parse(row.last_seen_at) > LAST_SEEN_EVERY_MS) {
        await this.pool.query("UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1", [hash]);
      }
      return { user: rowToUser(row), via: "session" };
    }
    if (token.startsWith("ctk_")) {
      const r = await this.pool.query(
        `UPDATE api_keys k SET last_used_at = now() FROM users u
         WHERE k.token_hash = $1 AND u.id = k.user_id AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND u.active
         RETURNING ${USER_COLUMNS}`,
        [hash],
      );
      return r.rows[0] ? { user: rowToUser(r.rows[0]), via: "api_key" } : null;
    }
    return null;
  }

  async createApiKey(userId: number, name: string, expiresAt?: string | null): Promise<{ id: number; token: string }> {
    if (!name.trim()) throw new AuthError("API key name is required");
    const token = newToken("ctk");
    const r = await this.pool.query(`INSERT INTO api_keys (token_hash, user_id, name, expires_at) VALUES ($1, $2, $3, $4) RETURNING id`, [
      sha256(token),
      userId,
      name.trim(),
      expiresAt ?? null,
    ]);
    return { id: r.rows[0].id, token };
  }

  async listApiKeys(userId: number) {
    const r = await this.pool.query(
      `SELECT id, name, created_at, last_used_at, expires_at, revoked_at FROM api_keys WHERE user_id = $1 ORDER BY id`,
      [userId],
    );
    return r.rows.map((k) => ({ id: k.id, name: k.name, createdAt: k.created_at, lastUsedAt: k.last_used_at, expiresAt: k.expires_at, revoked: k.revoked_at !== null }));
  }

  async revokeApiKey(userId: number, keyId: number): Promise<boolean> {
    const r = await this.pool.query(`UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`, [keyId, userId]);
    return r.rowCount === 1;
  }

  async getUser(id: number): Promise<User | null> {
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [id]);
    return r.rows[0] ? rowToUser(r.rows[0]) : null;
  }

  async countUsers(): Promise<number> {
    return Number((await this.pool.query("SELECT count(*) AS n FROM users")).rows[0].n);
  }

  private async checkedHash(password: string): Promise<string> {
    if (password.length < MIN_PASSWORD_LENGTH) throw new AuthError(`password must have at least ${MIN_PASSWORD_LENGTH} characters`);
    return hashPassword(password);
  }
}
