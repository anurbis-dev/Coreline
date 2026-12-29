// Provider sign-in handed off to Deck and the CLI (ADR-0117). A program waits while the system browser signs in at the
// identity provider (ADR-0114); the result comes back to it through a loopback redirect (RFC 8252) or a device code it
// polls for (RFC 8628). Every code is random, stored hashed, short-lived and single-use, and bound to the program's
// PKCE verifier. The program receives an ordinary SSO session in a response body, never in a URL.

import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { inTransaction } from "../journal.ts";
import { journalUser, newToken, sha256, USER_COLUMNS, type AuthService, type SignedIn } from "./auth.ts";

/** How long a program waits for the browser, start to finish. */
export const HANDOFF_MINUTES = 10;
/** How long the loopback code works after the browser sign-in. */
export const HANDOFF_CODE_SECONDS = 60;
/** RFC 8628: the first polling interval, what slow_down adds, and how many polls one request gets. */
export const DEVICE_INTERVAL_SECONDS = 5;
export const DEVICE_SLOW_DOWN_SECONDS = 5;
export const DEVICE_MAX_POLLS = 150;
/** User codes: eight consonants, no vowels (no words) and no look-alikes (RFC 8628 §6.1). */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

export const HANDOFF_CLIENTS = ["cli", "deck"] as const;
export type HandoffClient = (typeof HANDOFF_CLIENTS)[number];
export type HandoffFlow = "loopback" | "device";

const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const STATE_RE = /^[A-Za-z0-9._~-]{16,128}$/;
const NAME_MAX = 100;

export class HandoffError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = (m: string) => new HandoffError(400, "invalid", m);
/** One answer for every refused exchange, as OAuth's invalid_grant: nothing tells which check failed. */
const invalidGrant = () => new HandoffError(400, "invalid_grant", "this sign-in code is unknown, used, expired, or not for this program");

/**
 * A loopback redirect URI as RFC 8252 §7.3 has it: plain http to an IP loopback literal on any unprivileged port. Not
 * `localhost` (a hosts file or resolver can point it elsewhere), no user info, query or fragment, a short path.
 */
export function loopbackRedirect(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]")) return null;
  if (url.username || url.password || url.search || url.hash || value.includes("#") || value.includes("?")) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  if (!/^\/[A-Za-z0-9/_-]{0,63}$/.test(url.pathname)) return null;
  // The stored form is the one compared at the exchange, so it must be exactly what the program sent.
  return url.toString() === value ? value : null;
}

/** A computer name to show the person: printable, trimmed, at most 100 characters; anything else is dropped. */
export function clientName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, NAME_MAX);
  return clean || null;
}

/** A user code in its stored form: letters of the alphabet only, upper case, without the dash. */
export function normalizeUserCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 20) return null;
  const code = value.toUpperCase().replace(/[\s-]+/g, "");
  if (code.length !== 8 || [...code].some((c) => !USER_CODE_ALPHABET.includes(c))) return null;
  return code;
}

export function newUserCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return code;
}

export const formatUserCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** RFC 7636 S256, compared in constant time. */
export function pkceMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== "string" || !VERIFIER_RE.test(verifier)) return false;
  const got = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const want = Buffer.from(challenge);
  return got.length === want.length && timingSafeEqual(got, want);
}

function checkChallenge(challenge: unknown, method: unknown): string {
  if (method !== "S256") throw invalid('code_challenge_method must be "S256"');
  if (typeof challenge !== "string" || !CHALLENGE_RE.test(challenge)) throw invalid("code_challenge must be a base64url SHA-256 (43 characters)");
  return challenge;
}

function checkClient(client: unknown): HandoffClient {
  if (!HANDOFF_CLIENTS.includes(client as HandoffClient)) throw invalid('client must be "cli" or "deck"');
  return client as HandoffClient;
}

const CLIENT_LABEL: Record<HandoffClient, string> = { cli: "Coreline CLI", deck: "Coreline Deck" };

/** What the device page shows before the person signs in, so they can tell whether they asked for it. */
export interface DeviceRequest {
  client: HandoffClient;
  clientName: string | null;
  createdAt: string;
  expiresAt: string;
}

/** Where the browser goes once the provider sign-in is done (ADR-0117). */
export type HandoffOutcome =
  | { flow: "loopback"; client: HandoffClient; location: string }
  | { flow: "device"; client: HandoffClient };

/** An RFC 8628 polling answer that is not a session. */
export type DevicePending = "authorization_pending" | "slow_down" | "access_denied" | "expired_token";

export class HandoffService {
  private readonly pool: pg.Pool;
  private readonly auth: AuthService;
  private readonly now: () => number;

  constructor(pool: pg.Pool, auth: AuthService, options: { now?: () => number } = {}) {
    this.pool = pool;
    this.auth = auth;
    this.now = options.now ?? Date.now;
  }

  /** A program asks for a loopback sign-in; the id is given to the provider sign-in that follows. */
  async startLoopback(input: { client: unknown; name?: unknown; redirectUri: unknown; codeChallenge: unknown; codeChallengeMethod: unknown; state: unknown }): Promise<number> {
    const client = checkClient(input.client);
    const redirect = loopbackRedirect(input.redirectUri);
    if (!redirect) throw invalid("redirect_uri must be http://127.0.0.1:PORT/PATH or http://[::1]:PORT/PATH with a port from 1024");
    const challenge = checkChallenge(input.codeChallenge, input.codeChallengeMethod);
    if (typeof input.state !== "string" || !STATE_RE.test(input.state)) throw invalid("state must be 16 to 128 URL-safe characters");
    const r = await this.pool.query(
      `WITH gone AS (DELETE FROM auth_handoffs WHERE expires_at <= now())
       INSERT INTO auth_handoffs (flow, client, client_name, code_challenge, redirect_uri, app_state, expires_at)
       VALUES ('loopback', $1, $2, $3, $4, $5, now() + make_interval(mins => $6)) RETURNING id`,
      [client, clientName(input.name), challenge, redirect, input.state, HANDOFF_MINUTES],
    );
    return Number(r.rows[0].id);
  }

  /** A program asks for a device sign-in: the code it polls with and the code the person types. */
  async startDevice(input: { client: unknown; name?: unknown; codeChallenge: unknown; codeChallengeMethod: unknown }): Promise<{ deviceCode: string; userCode: string; expiresIn: number; interval: number }> {
    const client = checkClient(input.client);
    const challenge = checkChallenge(input.codeChallenge, input.codeChallengeMethod);
    const deviceCode = newToken("cthd");
    for (let attempt = 0; ; attempt++) {
      const userCode = newUserCode();
      try {
        await this.pool.query(
          `WITH gone AS (DELETE FROM auth_handoffs WHERE expires_at <= now())
           INSERT INTO auth_handoffs (flow, client, client_name, code_challenge, device_code_hash, user_code_hash, interval_seconds, expires_at)
           VALUES ('device', $1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7))`,
          [client, clientName(input.name), challenge, sha256(deviceCode), sha256(userCode), DEVICE_INTERVAL_SECONDS, HANDOFF_MINUTES],
        );
        return { deviceCode, userCode: formatUserCode(userCode), expiresIn: HANDOFF_MINUTES * 60, interval: DEVICE_INTERVAL_SECONDS };
      } catch (e) {
        // A user code that is already waiting (one in 2.5e10): draw another.
        if ((e as { code?: string }).code !== "23505" || attempt >= 3) throw e;
      }
    }
  }

  /**
   * The waiting device request a typed code names, or null (unknown, expired, already answered). With `browser`, the
   * request remembers this browser as the one that saw it (ADR-0117): only that browser may then continue.
   */
  async lookupDevice(userCode: unknown, browser?: string): Promise<(DeviceRequest & { id: number }) | null> {
    const code = normalizeUserCode(userCode);
    if (!code) return null;
    const r = await this.pool.query(
      `UPDATE auth_handoffs SET confirm_hash = COALESCE($2, confirm_hash)
       WHERE user_code_hash = $1 AND flow = 'device' AND status = 'pending' AND expires_at > now()
       RETURNING id, client, client_name, created_at, expires_at`,
      [sha256(code), browser ? sha256(browser) : null],
    );
    const row = r.rows[0];
    if (!row) return null;
    return { id: Number(row.id), client: row.client, clientName: row.client_name, createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString() };
  }

  /** The waiting device request for a typed code, only for the browser that looked it up on the /device page. */
  async confirmedDevice(userCode: unknown, browser: string | undefined): Promise<{ id: number; client: HandoffClient } | null> {
    const code = normalizeUserCode(userCode);
    if (!code || !browser) return null;
    const r = await this.pool.query(
      "SELECT id, client, confirm_hash FROM auth_handoffs WHERE user_code_hash = $1 AND flow = 'device' AND status = 'pending' AND expires_at > now()",
      [sha256(code)],
    );
    const row = r.rows[0];
    if (!row?.confirm_hash) return null;
    const want = row.confirm_hash as Buffer;
    const got = sha256(browser);
    return want.length === got.length && timingSafeEqual(want, got) ? { id: Number(row.id), client: row.client } : null;
  }

  /** The person says they did not ask for this: the program's next poll gets access_denied. */
  async denyDevice(userCode: unknown): Promise<boolean> {
    const code = normalizeUserCode(userCode);
    if (!code) return false;
    const r = await this.pool.query("UPDATE auth_handoffs SET status = 'denied' WHERE user_code_hash = $1 AND flow = 'device' AND status = 'pending' AND expires_at > now()", [sha256(code)]);
    return r.rowCount === 1;
  }

  /**
   * The provider sign-in for a hand-off succeeded: the hand-off is approved for the account in the same transaction as
   * its journal event. A loopback hand-off gets its one-time code and the address that delivers it.
   */
  async approve(handoffId: number, userId: number, provider: string): Promise<HandoffOutcome> {
    const code = newToken("cthc");
    return inTransaction(this.pool, async (c) => {
      const r = await c.query(
        `UPDATE auth_handoffs SET status = 'approved', user_id = $2, provider_key = $3,
           code_hash = CASE WHEN flow = 'loopback' THEN $4::bytea END,
           code_expires_at = CASE WHEN flow = 'loopback' THEN now() + make_interval(secs => $5) END
         WHERE id = $1 AND status = 'pending' AND expires_at > now()
         RETURNING flow, client, redirect_uri, app_state`,
        [handoffId, userId, provider, sha256(code), HANDOFF_CODE_SECONDS],
      );
      const row = r.rows[0];
      if (!row) throw new HandoffError(400, "expired_token", "the program stopped waiting for this sign-in; start again");
      await journalUser(c, null, userId, "update", { appSignIn: { client: row.client, flow: row.flow, provider } });
      if (row.flow === "device") return { flow: "device", client: row.client };
      const url = new URL(row.redirect_uri);
      url.searchParams.set("code", code);
      url.searchParams.set("state", row.app_state);
      return { flow: "loopback", client: row.client, location: url.toString() };
    });
  }

  /**
   * Where a refused provider sign-in sends the browser: back to a waiting loopback program with the error (it stops
   * waiting), and the hand-off is removed. Null for a device hand-off: the device page shows the error, the program
   * keeps polling until the person tries again or it expires.
   */
  async refuse(handoffId: number, code: string): Promise<{ client: HandoffClient; location: string | null } | null> {
    const r = await this.pool.query("SELECT flow, client, redirect_uri, app_state FROM auth_handoffs WHERE id = $1 AND status = 'pending'", [handoffId]);
    const row = r.rows[0];
    if (!row) return null;
    if (row.flow === "device") return { client: row.client, location: null };
    await this.pool.query("DELETE FROM auth_handoffs WHERE id = $1", [handoffId]);
    const url = new URL(row.redirect_uri);
    url.searchParams.set("error", code);
    url.searchParams.set("state", row.app_state);
    return { client: row.client, location: url.toString() };
  }

  /** The loopback exchange: a code works once, before it expires, for the same redirect URI and PKCE verifier. */
  async exchangeLoopback(input: { code: unknown; codeVerifier: unknown; redirectUri: unknown }): Promise<SignedIn> {
    if (typeof input.code !== "string" || !input.code.startsWith("cthc_") || input.code.length > 100) throw invalidGrant();
    // Taken (deleted) by the statement that finds it: a second exchange of the same code finds nothing, whatever the
    // first one's outcome.
    const r = await this.pool.query("DELETE FROM auth_handoffs WHERE code_hash = $1 AND flow = 'loopback' AND status = 'approved' RETURNING *", [sha256(input.code)]);
    const row = r.rows[0];
    if (!row) throw invalidGrant();
    if (new Date(row.code_expires_at).getTime() <= this.now()) throw invalidGrant();
    if (input.redirectUri !== row.redirect_uri) throw invalidGrant();
    if (!pkceMatches(input.codeVerifier, row.code_challenge)) throw invalidGrant();
    return this.openFor(row);
  }

  /** One RFC 8628 poll: a pending answer, or the session once the person signed in (then the request is gone). */
  async pollDevice(input: { deviceCode: unknown; codeVerifier: unknown }): Promise<{ session: SignedIn } | { pending: DevicePending; interval: number }> {
    if (typeof input.deviceCode !== "string" || !input.deviceCode.startsWith("cthd_") || input.deviceCode.length > 100) throw invalidGrant();
    const hash = sha256(input.deviceCode);
    const outcome = await inTransaction(this.pool, async (c) => {
      const row = (await c.query("SELECT * FROM auth_handoffs WHERE device_code_hash = $1 AND flow = 'device' FOR UPDATE", [hash])).rows[0];
      if (!row) return { error: invalidGrant() };
      const gone = async () => void (await c.query("DELETE FROM auth_handoffs WHERE id = $1", [row.id]));
      // A wrong verifier ends the request: whoever holds the device code without the verifier gets one try.
      if (!pkceMatches(input.codeVerifier, row.code_challenge)) {
        await gone();
        return { error: invalidGrant() };
      }
      const now = this.now();
      if (new Date(row.expires_at).getTime() <= now || row.polls + 1 > DEVICE_MAX_POLLS) {
        await gone();
        return { pending: "expired_token" as const, interval: row.interval_seconds };
      }
      if (row.status === "denied") {
        await gone();
        return { pending: "access_denied" as const, interval: row.interval_seconds };
      }
      if (row.status === "approved") {
        await gone();
        return { approved: row };
      }
      // Faster than the interval: slow_down, and the interval grows (RFC 8628 §3.5). A small tolerance for timer jitter.
      const tooSoon = row.last_polled_at && now - new Date(row.last_polled_at).getTime() < row.interval_seconds * 1000 - 500;
      const interval = tooSoon ? row.interval_seconds + DEVICE_SLOW_DOWN_SECONDS : row.interval_seconds;
      await c.query("UPDATE auth_handoffs SET polls = polls + 1, last_polled_at = to_timestamp($2 / 1000.0), interval_seconds = $3 WHERE id = $1", [row.id, now, interval]);
      return { pending: (tooSoon ? "slow_down" : "authorization_pending") as DevicePending, interval };
    });
    if ("error" in outcome) throw outcome.error;
    if ("approved" in outcome) return { session: await this.openFor(outcome.approved) };
    return outcome;
  }

  /**
   * The session handed to the program: an ordinary SSO session of the policy's lifetime (ADR-0114), for an account that
   * is still an active studio account. Never restricted to enrolment or a password change.
   */
  private async openFor(row: Record<string, any>): Promise<SignedIn> {
    const user = (await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1 AND u.active AND u.kind = 'studio'`, [row.user_id])).rows[0];
    if (!user) throw new HandoffError(403, "account_inactive", "the Coreline account for this sign-in is deactivated");
    // The program is named in the session list, so the person recognises it there.
    const label = `${CLIENT_LABEL[row.client as HandoffClient]}${row.client_name ? ` (${row.client_name})` : ""}`;
    const session = await this.auth.openSession(user, "sso", { userAgent: label });
    if (session.passwordChangeRequired || session.twoFactorSetupRequired) {
      // Cannot happen for an SSO session; refused all the same rather than hand a restricted session to a program.
      await this.auth.logout(session.token);
      throw new HandoffError(403, "restricted_session", "this account must finish setting up in the browser first");
    }
    return session;
  }
}
