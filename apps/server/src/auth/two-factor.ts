// Two-factor authentication with TOTP and recovery codes (ADR-0114). Secrets are sealed under a key derived from
// SESSION_SECRET and never leave the server after enrolment; the journal records only what changed ("enabled",
// "disabled", "reset"), never a secret or a code.

import type pg from "pg";
import { inTransaction } from "../journal.ts";
import { loadSettings } from "../settings.ts";
import { openSecret, sealSecret } from "../webhooks/secrets.ts";
import { AuthError, CHALLENGE_ATTEMPTS, journalUser, rowToUser, sha256, twoFactorRequiredFor, USER_COLUMNS, type AuthService, type SessionMeta, type SignedIn } from "./auth.ts";
import { LoginLimiter } from "./limiter.ts";
import { verifyPassword } from "./password.ts";
import {
  authSecretKey,
  hashRecoveryCode,
  matchTotp,
  newRecoveryCode,
  newTotpSecret,
  otpauthUri,
  RECOVERY_CODE_COUNT,
  recoveryKey,
} from "./totp.ts";

/** How long a secret shown for enrolment waits for its first code. */
export const PENDING_MINUTES = 15;

export class TwoFactorError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A code from the authenticator app, or one of the recovery codes. */
export interface SecondFactor {
  code?: string | undefined;
  recoveryCode?: string | undefined;
}

export type ChallengeOutcome =
  | { ok: true; session: SignedIn }
  /** No such challenge, or it expired or ran out of attempts: sign in again. */
  | { ok: false; reason: "invalid_challenge" }
  | { ok: false; reason: "wrong_code"; attemptsLeft: number }
  | { ok: false; reason: "too_many_attempts" };

export class TwoFactorService {
  private readonly pool: pg.Pool;
  private readonly auth: AuthService;
  private readonly sealKey: Buffer | null;
  private readonly codeKey: Buffer | null;
  /** Wrong second factors per account, across challenges and account actions: new challenges do not reset it. */
  readonly limiter = new LoginLimiter(10);

  constructor(pool: pg.Pool, auth: AuthService, sessionSecret: string | undefined) {
    this.pool = pool;
    this.auth = auth;
    this.sealKey = sessionSecret ? authSecretKey(sessionSecret) : null;
    this.codeKey = sessionSecret ? recoveryKey(sessionSecret) : null;
  }

  private keys(): { seal: Buffer; code: Buffer } {
    if (!this.sealKey || !this.codeKey) throw new TwoFactorError(503, "unavailable", "two-factor authentication needs SESSION_SECRET; the server was started without it");
    return { seal: this.sealKey, code: this.codeKey };
  }

  /**
   * Starts enrolment: a new secret, kept pending (sealed) until a code from the app confirms it. The current password
   * is asked unless the session was just started with it and is restricted to enrolment.
   */
  async setup(userId: number, password: string | null, options: { skipPassword: boolean }): Promise<{ secret: string; uri: string; expiresAt: string }> {
    const { seal } = this.keys();
    const row = (await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1 AND u.active`, [userId])).rows[0];
    if (!row) throw new AuthError("no such active user");
    if (row.kind !== "studio") throw new TwoFactorError(400, "invalid", "two-factor authentication is for studio accounts");
    if (!row.password_hash) throw new TwoFactorError(400, "invalid", "a second factor protects password sign-in; this account has no password");
    if (row.totp_enabled_at) throw new TwoFactorError(409, "conflict", "two-factor authentication is already on; turn it off first to enrol another device");
    if (!options.skipPassword) await this.checkPassword(userId, row.password_hash, password);
    const secret = newTotpSecret();
    const r = await this.pool.query(
      "UPDATE users SET totp_pending = $2, totp_pending_at = now() WHERE id = $1 RETURNING totp_pending_at + make_interval(mins => $3) AS expires_at",
      [userId, sealSecret(seal, secret), PENDING_MINUTES],
    );
    return { secret, uri: otpauthUri(secret, row.login as string), expiresAt: new Date(r.rows[0].expires_at).toISOString() };
  }

  /** Confirms enrolment with a code from the app; returns the recovery codes, shown once. */
  async enable(userId: number, code: string): Promise<{ recoveryCodes: string[] }> {
    const { seal, code: codeKey } = this.keys();
    this.checkLimiter(userId);
    const outcome = await inTransaction(this.pool, async (c) => {
      const row = (await c.query("SELECT totp_pending, totp_pending_at, totp_enabled_at FROM users WHERE id = $1 AND active FOR UPDATE", [userId])).rows[0];
      if (!row) throw new AuthError("no such active user");
      if (row.totp_enabled_at) throw new TwoFactorError(409, "conflict", "two-factor authentication is already on");
      const fresh = row.totp_pending && Date.now() - new Date(row.totp_pending_at).getTime() < PENDING_MINUTES * 60_000;
      const secret = fresh ? openSecret(seal, row.totp_pending) : null;
      if (!secret) throw new TwoFactorError(409, "setup_expired", "start the set-up again: the secret was not confirmed in time");
      const step = matchTotp(secret, code);
      if (step === null) return null;
      await c.query(
        `UPDATE users SET totp_secret = totp_pending, totp_enabled_at = now(), totp_last_step = $2, totp_pending = NULL, totp_pending_at = NULL, updated_at = now()
         WHERE id = $1`,
        [userId, step],
      );
      const codes = await this.replaceCodes(c, userId, codeKey);
      await journalUser(c, userId, userId, "update", { twoFactor: "enabled" });
      return codes;
    });
    if (!outcome) {
      this.limiter.fail([`2fa:${userId}`]);
      throw new TwoFactorError(400, "wrong_code", "the code is wrong; check the time on the phone and try the next code");
    }
    return { recoveryCodes: outcome };
  }

  /** Turns the second factor off: the password and a code (or a recovery code); refused while the policy asks for it. */
  async disable(userId: number, password: string | null, factor: SecondFactor): Promise<void> {
    this.keys();
    this.checkLimiter(userId);
    const row = (await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1 AND u.active`, [userId])).rows[0];
    if (!row) throw new AuthError("no such active user");
    if (!row.totp_enabled_at) throw new TwoFactorError(409, "conflict", "two-factor authentication is off");
    const policy = (await loadSettings(this.pool))["auth.twoFactor"];
    if (twoFactorRequiredFor(policy, rowToUser(row), true)) throw new TwoFactorError(403, "two_factor_required", "the studio requires a second factor for this account");
    await this.checkPassword(userId, row.password_hash, password);
    await inTransaction(this.pool, async (c) => {
      if (!(await this.consumeFactor(c, userId, factor))) return this.wrong(userId);
      await c.query("UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, totp_pending = NULL, totp_pending_at = NULL, updated_at = now() WHERE id = $1", [userId]);
      await c.query("DELETE FROM recovery_codes WHERE user_id = $1", [userId]);
      await journalUser(c, userId, userId, "update", { twoFactor: "disabled" });
    });
  }

  /** New recovery codes in place of every old one; needs a current code from the app. */
  async regenerateRecoveryCodes(userId: number, code: string): Promise<{ recoveryCodes: string[] }> {
    const { code: codeKey } = this.keys();
    this.checkLimiter(userId);
    const codes = await inTransaction(this.pool, async (c) => {
      const row = (await c.query("SELECT totp_enabled_at FROM users WHERE id = $1 AND active FOR UPDATE", [userId])).rows[0];
      if (!row?.totp_enabled_at) throw new TwoFactorError(409, "conflict", "two-factor authentication is off");
      if (!(await this.consumeFactor(c, userId, { code }))) return null;
      const fresh = await this.replaceCodes(c, userId, codeKey);
      await journalUser(c, userId, userId, "update", { twoFactor: "recoveryCodesReplaced" });
      return fresh;
    });
    if (!codes) return this.wrong(userId);
    return { recoveryCodes: codes };
  }

  /** An administrator removes a lost second factor: secret and recovery codes go, and the account's sessions end. */
  async reset(actorId: number | null, userId: number): Promise<{ sessionsRevoked: number }> {
    return inTransaction(this.pool, async (c) => {
      const row = (await c.query("SELECT totp_enabled_at FROM users WHERE id = $1 FOR UPDATE", [userId])).rows[0];
      if (!row) throw new TwoFactorError(404, "not_found", `user ${userId} does not exist`);
      if (!row.totp_enabled_at) throw new TwoFactorError(409, "conflict", "this account has no second factor");
      await c.query("UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, totp_pending = NULL, totp_pending_at = NULL, updated_at = now() WHERE id = $1", [userId]);
      await c.query("DELETE FROM recovery_codes WHERE user_id = $1", [userId]);
      await c.query("DELETE FROM auth_challenges WHERE user_id = $1", [userId]);
      const ended = await c.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
      const sessionsRevoked = ended.rowCount ?? 0;
      await journalUser(c, actorId, userId, "update", { twoFactor: "reset", ...(sessionsRevoked ? { sessionsRevoked } : {}) });
      return { sessionsRevoked };
    });
  }

  /** Finishes a password sign-in with its second factor. */
  async completeChallenge(challenge: string, factor: SecondFactor, meta: SessionMeta): Promise<ChallengeOutcome> {
    this.keys();
    const result = await inTransaction(this.pool, async (c): Promise<{ row: Record<string, any>; method: "password_totp" | "password_recovery" } | Exclude<ChallengeOutcome, { ok: true }>> => {
      const ch = (
        await c.query(
          `SELECT ch.id AS challenge_id, ch.attempts, ch.user_id FROM auth_challenges ch JOIN users u ON u.id = ch.user_id
           WHERE ch.token_hash = $1 AND ch.expires_at > now() AND u.active AND u.totp_enabled_at IS NOT NULL FOR UPDATE OF ch`,
          [sha256(challenge)],
        )
      ).rows[0];
      if (!ch) return { ok: false, reason: "invalid_challenge" };
      const userId = Number(ch.user_id);
      if (this.limiter.blocked([`2fa:${userId}`])) return { ok: false, reason: "too_many_attempts" };
      const method = await this.consumeFactor(c, userId, factor);
      if (!method) {
        const attempts = Number(ch.attempts) + 1;
        if (attempts >= CHALLENGE_ATTEMPTS) await c.query("DELETE FROM auth_challenges WHERE id = $1", [ch.challenge_id]);
        else await c.query("UPDATE auth_challenges SET attempts = $2 WHERE id = $1", [ch.challenge_id, attempts]);
        this.limiter.fail([`2fa:${userId}`]);
        return { ok: false, reason: "wrong_code", attemptsLeft: Math.max(0, CHALLENGE_ATTEMPTS - attempts) };
      }
      await c.query("DELETE FROM auth_challenges WHERE id = $1", [ch.challenge_id]);
      const row = (await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [userId])).rows[0];
      return { row, method };
    });
    if ("reason" in result) return result;
    this.limiter.clear(`2fa:${Number(result.row.id)}`);
    return { ok: true, session: await this.auth.openSession(result.row, result.method, meta) };
  }

  /**
   * Checks and uses up a second factor in the caller's transaction: a TOTP code for a step after the last accepted one
   * (recorded atomically, so two requests cannot both use it), or an unused recovery code (then marked used).
   */
  private async consumeFactor(c: pg.ClientBase, userId: number, factor: SecondFactor): Promise<"password_totp" | "password_recovery" | null> {
    const { seal, code: codeKey } = this.keys();
    if (factor.recoveryCode) {
      const used = await c.query("UPDATE recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id", [
        userId,
        hashRecoveryCode(codeKey, factor.recoveryCode),
      ]);
      if (used.rowCount !== 1) return null;
      const left = Number((await c.query("SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL", [userId])).rows[0].n);
      await journalUser(c, userId, userId, "update", { twoFactor: "recoveryCodeUsed", recoveryCodesLeft: left });
      return "password_recovery";
    }
    if (!factor.code) return null;
    const row = (await c.query("SELECT totp_secret, totp_last_step FROM users WHERE id = $1", [userId])).rows[0];
    const secret = row?.totp_secret ? openSecret(seal, row.totp_secret) : null;
    if (!secret) throw new TwoFactorError(503, "unavailable", "the second factor cannot be read (SESSION_SECRET changed?); ask an administrator to reset it");
    const step = matchTotp(secret, factor.code, { after: row.totp_last_step === null ? null : Number(row.totp_last_step) });
    if (step === null) return null;
    const took = await c.query("UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id", [userId, step]);
    return took.rowCount === 1 ? "password_totp" : null;
  }

  private async replaceCodes(c: pg.ClientBase, userId: number, codeKey: Buffer): Promise<string[]> {
    await c.query("DELETE FROM recovery_codes WHERE user_id = $1", [userId]);
    const codes = new Set<string>();
    while (codes.size < RECOVERY_CODE_COUNT) codes.add(newRecoveryCode());
    const list = [...codes];
    await c.query("INSERT INTO recovery_codes (user_id, code_hash) SELECT $1, unnest($2::bytea[])", [userId, list.map((code) => hashRecoveryCode(codeKey, code))]);
    return list;
  }

  private async checkPassword(userId: number, hash: string | null, password: string | null): Promise<void> {
    this.checkLimiter(userId);
    // An account without a password (signs in only through its provider) proves itself with the second factor alone.
    if (hash === null) return;
    if (!password || !(await verifyPassword(password, hash))) {
      this.limiter.fail([`2fa:${userId}`]);
      throw new TwoFactorError(400, "wrong_password", "the current password is wrong");
    }
  }

  private checkLimiter(userId: number): void {
    if (this.limiter.blocked([`2fa:${userId}`])) throw new TwoFactorError(429, "too_many_attempts", "too many attempts, try again later");
  }

  private wrong(userId: number): never {
    this.limiter.fail([`2fa:${userId}`]);
    throw new TwoFactorError(400, "wrong_code", "the code is wrong");
  }
}
