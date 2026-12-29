// Single sign-on through OpenID Connect providers (ADR-0114): provider settings, the sign-in round trip, and linking
// a provider's subject to a Coreline account (explicit link, verified email, or just-in-time provisioning).
// The client secret is sealed and never returned or journaled.

import type pg from "pg";
import { normalizeLogin } from "@coreline/shared";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { openSecret, sealSecret } from "../webhooks/secrets.ts";
import { loadSettings } from "../settings.ts";
import { iso, journalUser, rowToUser, sha256, USER_COLUMNS, type AuthService } from "./auth.ts";
import { isAllowedEndpoint, OidcClient, OidcError, pkcePair, randomToken } from "./oidc.ts";
import { authSecretKey } from "./totp.ts";

/** Journal type of identity provider changes; the entity id is the provider. */
export const PROVIDER_EVENT = "_identity_provider";
export const OIDC_LOGIN_MINUTES = 10;
const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const CLAIM_RE = /^[A-Za-z_][A-Za-z0-9_:.\/-]{0,99}$/;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const GROUP_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const DEFAULT_CLAIMS = { email: "email", name: "name", login: "preferred_username" } as const;
export type ClaimMap = { email: string; name: string; login: string };

export class SsoError extends Error {
  readonly status: number;
  readonly code: string;
  /** Set when the refused sign-in was started for a waiting program (ADR-0117): the error goes back to it. */
  handoffId: number | null = null;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A provider as administrators see it: never the secret, only whether there is one. */
export interface Provider {
  id: number;
  key: string;
  name: string;
  issuer: string;
  clientId: string;
  hasSecret: boolean;
  scopes: string;
  claims: ClaimMap;
  enabled: boolean;
  jit: boolean;
  newUserGroups: string[];
  newUserAdmin: boolean;
  allowedDomains: string[];
  trustEmail: boolean;
  linkedAccounts: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderInput {
  key?: string;
  name?: string;
  issuer?: string;
  clientId?: string;
  /** Write-only: a string sets it, null clears it (a public client), omitted keeps it. */
  clientSecret?: string | null;
  scopes?: string;
  claims?: Partial<ClaimMap>;
  enabled?: boolean;
  jit?: boolean;
  newUserGroups?: string[];
  newUserAdmin?: boolean;
  allowedDomains?: string[];
  trustEmail?: boolean;
}

const EDITABLE = ["name", "issuer", "clientId", "scopes", "claims", "enabled", "jit", "newUserGroups", "newUserAdmin", "allowedDomains", "trustEmail"] as const;

function rowToProvider(r: Record<string, any>): Provider {
  return {
    id: Number(r.id),
    key: r.key,
    name: r.name,
    issuer: r.issuer,
    clientId: r.client_id,
    hasSecret: r.client_secret !== null,
    scopes: r.scopes,
    claims: { ...DEFAULT_CLAIMS, ...(r.claims ?? {}) },
    enabled: r.enabled,
    jit: r.jit,
    newUserGroups: r.new_user_groups ?? [],
    newUserAdmin: r.new_user_admin,
    allowedDomains: r.allowed_domains ?? [],
    trustEmail: r.trust_email,
    linkedAccounts: Number(r.linked ?? 0),
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

/** Checks an input's values; `full` asks for everything a new provider needs. */
function checkInput(input: ProviderInput, full: boolean): void {
  const bad = (m: string): never => {
    throw new SsoError(400, "invalid", m);
  };
  if (full) for (const k of ["key", "name", "issuer", "clientId"] as const) if (input[k] === undefined) bad(`${k} is required`);
  if (input.key !== undefined && !KEY_RE.test(input.key)) bad("key must be lowercase letters, digits or _, starting with a letter, at most 40");
  if (input.name !== undefined && (!input.name.trim() || input.name.length > 100)) bad("name must have 1 to 100 characters");
  if (input.issuer !== undefined && (input.issuer.length > 500 || !isAllowedEndpoint(input.issuer))) bad("issuer must be an https URL (http only for localhost)");
  if (input.clientId !== undefined && (!input.clientId.trim() || input.clientId.length > 500)) bad("clientId must have 1 to 500 characters");
  if (input.clientSecret !== undefined && input.clientSecret !== null && (!input.clientSecret || input.clientSecret.length > 2000)) bad("clientSecret must have 1 to 2000 characters");
  if (input.scopes !== undefined) {
    const scopes = input.scopes.split(/\s+/).filter(Boolean);
    if (!scopes.includes("openid") || scopes.length > 20 || scopes.some((x) => !/^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/.test(x))) bad('scopes must be space-separated and include "openid"');
  }
  if (input.claims !== undefined) {
    if (!input.claims || typeof input.claims !== "object" || Array.isArray(input.claims)) bad("claims must be an object");
    for (const [k, v] of Object.entries(input.claims)) {
      if (!(k in DEFAULT_CLAIMS)) bad(`unknown claim mapping "${k}" (email, name, login)`);
      if (typeof v !== "string" || !CLAIM_RE.test(v)) bad(`claims.${k} must be a claim name`);
    }
  }
  if (input.newUserGroups !== undefined && (!Array.isArray(input.newUserGroups) || input.newUserGroups.length > 20 || input.newUserGroups.some((g) => typeof g !== "string" || !GROUP_RE.test(g)))) bad("newUserGroups must be up to 20 group keys");
  if (input.allowedDomains !== undefined && (!Array.isArray(input.allowedDomains) || input.allowedDomains.length > 50 || input.allowedDomains.some((d) => typeof d !== "string" || !DOMAIN_RE.test(d)))) bad("allowedDomains must be up to 50 domains in lower case, like studio.com");
  for (const k of ["enabled", "jit", "newUserAdmin", "trustEmail"] as const) if (input[k] !== undefined && typeof input[k] !== "boolean") bad(`${k} must be true or false`);
}

/** A login made from a claim or an email: lowercase, allowed characters only, never empty. */
export function loginBase(value: string | null | undefined): string {
  const local = (value ?? "").split("@")[0] ?? "";
  const clean = normalizeLogin(local)
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+/, "")
    .slice(0, 56)
    .replace(/[._-]+$/, "");
  return clean || "user";
}

/** The path after sign-in: same-origin and not the sign-in page; anything else is "/". */
export function safeNextPath(next: unknown): string {
  if (typeof next !== "string" || next.length > 1000 || !next.startsWith("/") || next.startsWith("//") || next.includes("\\") || /[\u0000-\u001f]/.test(next)) return "/";
  if (next.startsWith("/login") || next.startsWith("/api/")) return "/";
  return next;
}

/** A provider sign-in that proved who the person is, before anything is opened for them. */
export interface ProviderSignIn {
  /** The account's users row, selected with USER_COLUMNS. */
  row: Record<string, any>;
  next: string;
  /** How the account was found: an existing link, a new link by verified email, or a new account. */
  via: "identity" | "email" | "provisioned";
  provider: string;
  /** The waiting program this sign-in was started for (ADR-0117), or null for the browser itself. */
  handoffId: number | null;
}

export class SsoService {
  private readonly pool: pg.Pool;
  private readonly auth: AuthService;
  private readonly sealKey: Buffer | null;
  readonly oidc: OidcClient;

  constructor(pool: pg.Pool, auth: AuthService, sessionSecret: string | undefined, oidc = new OidcClient()) {
    this.pool = pool;
    this.auth = auth;
    this.sealKey = sessionSecret ? authSecretKey(sessionSecret) : null;
    this.oidc = oidc;
  }

  private seal(): Buffer {
    if (!this.sealKey) throw new SsoError(503, "unavailable", "single sign-on needs SESSION_SECRET; the server was started without it");
    return this.sealKey;
  }

  /** Enabled providers for the sign-in page: key and button label only. */
  async publicProviders(): Promise<Array<{ key: string; name: string }>> {
    const r = await this.pool.query("SELECT key, name FROM identity_providers WHERE enabled ORDER BY name, key");
    return r.rows.map((p) => ({ key: p.key, name: p.name }));
  }

  async list(): Promise<Provider[]> {
    const r = await this.pool.query(
      `SELECT p.*, (SELECT count(*) FROM user_identities i WHERE i.provider_id = p.id) AS linked FROM identity_providers p ORDER BY p.key`,
    );
    return r.rows.map(rowToProvider);
  }

  async get(key: string): Promise<Provider | null> {
    const r = await this.pool.query(
      `SELECT p.*, (SELECT count(*) FROM user_identities i WHERE i.provider_id = p.id) AS linked FROM identity_providers p WHERE p.key = $1`,
      [key],
    );
    return r.rows[0] ? rowToProvider(r.rows[0]) : null;
  }

  async create(actorId: number | null, input: ProviderInput): Promise<Provider> {
    checkInput(input, true);
    const secret = input.clientSecret ? sealSecret(this.seal(), input.clientSecret) : null;
    try {
      const id = await inTransaction(this.pool, async (c) => {
        const r = await c.query(
          `INSERT INTO identity_providers (key, name, issuer, client_id, client_secret, scopes, claims, enabled, jit, new_user_groups, new_user_admin, allowed_domains, trust_email)
           VALUES ($1, $2, $3, $4, $5, COALESCE($6, 'openid email profile'), $7, COALESCE($8, true), COALESCE($9, false), COALESCE($10, '{}'::text[]), COALESCE($11, false), COALESCE($12, '{}'::text[]), COALESCE($13, false))
           RETURNING *`,
          [
            input.key,
            input.name!.trim(),
            input.issuer,
            input.clientId!.trim(),
            secret,
            input.scopes ?? null,
            JSON.stringify(input.claims ?? {}),
            input.enabled ?? null,
            input.jit ?? null,
            input.newUserGroups ?? null,
            input.newUserAdmin ?? null,
            input.allowedDomains ?? null,
            input.trustEmail ?? null,
          ],
        );
        const p = rowToProvider(r.rows[0]);
        const changes: Record<string, unknown> = { key: [null, p.key] };
        for (const k of EDITABLE) changes[k] = [null, p[k]];
        if (secret) changes.clientSecret = "set";
        await this.journal(c, actorId, p.id, "create", changes);
        return p.id;
      });
      return (await this.getById(id))!;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new SsoError(409, "conflict", `a provider with key "${input.key}" exists`);
      throw e;
    }
  }

  async update(actorId: number | null, key: string, input: ProviderInput): Promise<Provider> {
    if (input.key !== undefined && input.key !== key) throw new SsoError(400, "invalid", "a provider's key cannot change (it is in the redirect and in linked identities)");
    checkInput(input, false);
    const secret = typeof input.clientSecret === "string" ? sealSecret(this.seal(), input.clientSecret) : null;
    const id = await inTransaction(this.pool, async (c) => {
      const before = (await c.query("SELECT * FROM identity_providers WHERE key = $1 FOR UPDATE", [key])).rows[0];
      if (!before) throw new SsoError(404, "not_found", `no provider "${key}"`);
      const r = await c.query(
        `UPDATE identity_providers SET name = COALESCE($2, name), issuer = COALESCE($3, issuer), client_id = COALESCE($4, client_id),
           client_secret = CASE WHEN $5::boolean THEN $6 ELSE client_secret END, scopes = COALESCE($7, scopes),
           claims = COALESCE($8, claims), enabled = COALESCE($9, enabled), jit = COALESCE($10, jit),
           new_user_groups = COALESCE($11, new_user_groups), new_user_admin = COALESCE($12, new_user_admin),
           allowed_domains = COALESCE($13, allowed_domains), trust_email = COALESCE($14, trust_email), updated_at = now()
         WHERE key = $1 RETURNING *`,
        [
          key,
          input.name?.trim() ?? null,
          input.issuer ?? null,
          input.clientId?.trim() ?? null,
          input.clientSecret !== undefined,
          secret,
          input.scopes ?? null,
          input.claims !== undefined ? JSON.stringify(input.claims) : null,
          input.enabled ?? null,
          input.jit ?? null,
          input.newUserGroups ?? null,
          input.newUserAdmin ?? null,
          input.allowedDomains ?? null,
          input.trustEmail ?? null,
        ],
      );
      const [a, b] = [rowToProvider(before), rowToProvider(r.rows[0])];
      const changes: Record<string, unknown> = {};
      for (const k of EDITABLE) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) changes[k] = [a[k], b[k]];
      if (input.clientSecret !== undefined) changes.clientSecret = input.clientSecret === null ? "cleared" : "set";
      if (Object.keys(changes).length) await this.journal(c, actorId, b.id, "update", changes);
      if (a.issuer !== b.issuer) this.oidc.forget(a.issuer);
      if (a.enabled && !b.enabled) await this.keepAProvider(c);
      return b.id;
    });
    return (await this.getById(id))!;
  }

  /** Removes a provider and its linked identities; accounts stay (they sign in another way or are linked again). */
  async remove(actorId: number | null, key: string): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      const r = await c.query("DELETE FROM identity_providers WHERE key = $1 RETURNING id, issuer", [key]);
      if (!r.rowCount) throw new SsoError(404, "not_found", `no provider "${key}"`);
      await this.journal(c, actorId, Number(r.rows[0].id), "delete", { key: [key, null] });
      this.oidc.forget(r.rows[0].issuer);
      await this.keepAProvider(c);
    });
  }

  /** While SSO is required, the last enabled provider cannot go: only break-glass logins could sign in. */
  private async keepAProvider(c: pg.ClientBase): Promise<void> {
    const required = (await loadSettings(c))["auth.ssoRequired"];
    if (!required) return;
    const left = await c.query("SELECT 1 FROM identity_providers WHERE enabled LIMIT 1");
    if (!left.rowCount) throw new SsoError(409, "sso_required", "single sign-on is required: turn that off first, or keep another provider enabled");
  }

  private async getById(id: number): Promise<Provider | null> {
    const r = await this.pool.query(`SELECT p.*, (SELECT count(*) FROM user_identities i WHERE i.provider_id = p.id) AS linked FROM identity_providers p WHERE p.id = $1`, [id]);
    return r.rows[0] ? rowToProvider(r.rows[0]) : null;
  }

  private async journal(c: pg.ClientBase, actorId: number | null, id: number, op: "create" | "update" | "delete", changes: Record<string, unknown>): Promise<void> {
    const { last } = await appendEvents(c, actorId, [{ entityType: PROVIDER_EVENT, entityId: id, op, projectId: null, changes }]);
    await notifyEvents(c, last);
  }

  /** Starts a sign-in: the provider's authorization URL; the sign-in waits in oidc_logins for the callback. */
  async start(key: string, options: { redirectUri: string; browser: string; next: unknown; handoffId?: number | null }): Promise<string> {
    const row = (await this.pool.query("SELECT * FROM identity_providers WHERE key = $1 AND enabled", [key])).rows[0];
    if (!row) throw new SsoError(404, "not_found", `no enabled provider "${key}"`);
    const doc = await this.oidc.discover(row.issuer);
    const state = randomToken();
    const nonce = randomToken();
    const { verifier, challenge } = pkcePair();
    await this.pool.query(
      `WITH gone AS (DELETE FROM oidc_logins WHERE expires_at <= now())
       INSERT INTO oidc_logins (state_hash, provider_id, browser_hash, nonce, code_verifier, redirect_uri, next_path, expires_at, handoff_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(mins => $8), $9)`,
      [sha256(state), row.id, sha256(options.browser), nonce, verifier, options.redirectUri, safeNextPath(options.next), OIDC_LOGIN_MINUTES, options.handoffId ?? null],
    );
    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", row.client_id);
    url.searchParams.set("redirect_uri", options.redirectUri);
    url.searchParams.set("scope", row.scopes);
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  /**
   * Checks a provider's answer and finds the account. The waiting sign-in is taken (deleted) in the same statement that
   * finds it, so a callback replayed with the same state and code is refused; it must also come from the browser that
   * started it. Errors after the waiting sign-in is known carry its hand-off, so a waiting program hears of them.
   */
  async finish(query: { state?: string; code?: string; error?: string }, browser: string | undefined): Promise<ProviderSignIn> {
    if (!query.state) throw new SsoError(400, "invalid_state", "the provider sent no state");
    const taken = (
      await this.pool.query(
        `DELETE FROM oidc_logins l USING identity_providers p WHERE l.state_hash = $1 AND p.id = l.provider_id RETURNING l.*, p.key, p.issuer, p.client_id, p.client_secret, p.enabled, p.claims, p.jit, p.new_user_groups, p.new_user_admin, p.allowed_domains, p.trust_email, p.id AS pid`,
        [sha256(query.state)],
      )
    ).rows[0];
    if (!taken || new Date(taken.expires_at).getTime() <= Date.now()) throw new SsoError(400, "invalid_state", "this sign-in is unknown, already used or expired; start again");
    // Another browser's callback learns nothing about the hand-off: its error goes to that browser only.
    if (!browser || !sha256(browser).equals(taken.browser_hash)) throw new SsoError(400, "invalid_state", "this sign-in was started in another browser");
    const handoffId = taken.handoff_id === null || taken.handoff_id === undefined ? null : Number(taken.handoff_id);
    try {
      return { ...(await this.verifyAndResolve(taken, query)), handoffId };
    } catch (e) {
      if (e instanceof SsoError) e.handoffId = handoffId;
      throw e;
    }
  }

  private async verifyAndResolve(taken: Record<string, any>, query: { code?: string; error?: string }): Promise<Omit<ProviderSignIn, "handoffId">> {
    if (query.error) throw new SsoError(400, "provider_denied", `the provider refused the sign-in (${query.error.slice(0, 100)})`);
    if (!query.code) throw new SsoError(400, "invalid_state", "the provider sent no code");
    if (!taken.enabled) throw new SsoError(400, "provider_disabled", "this provider was switched off");
    let secret: string | null = null;
    if (taken.client_secret) {
      secret = openSecret(this.seal(), taken.client_secret);
      if (secret === null) throw new SsoError(503, "provider_misconfigured", "the provider's client secret cannot be read (SESSION_SECRET changed?); enter it again");
    }
    let claims: Record<string, unknown>;
    try {
      const doc = await this.oidc.discover(taken.issuer);
      const idToken = await this.oidc.exchangeCode(doc, { clientId: taken.client_id, clientSecret: secret }, query.code, taken.code_verifier, taken.redirect_uri);
      claims = await this.oidc.verifyIdToken(idToken, { issuer: taken.issuer, clientId: taken.client_id, nonce: taken.nonce, jwksUri: doc.jwks_uri });
    } catch (e) {
      if (e instanceof OidcError) throw new SsoError(e.code === "provider_unreachable" ? 502 : 400, e.code, e.message);
      throw e;
    }
    const map: ClaimMap = { ...DEFAULT_CLAIMS, ...(taken.claims ?? {}) };
    const str = (k: string) => (typeof claims[k] === "string" && (claims[k] as string).trim() ? (claims[k] as string).trim() : null);
    const subject = claims.sub as string;
    const email = str(map.email);
    const emailVerified = claims.email_verified === true || claims.email_verified === "true" || (taken.trust_email && claims.email_verified === undefined);
    const provider = { id: Number(taken.pid), key: taken.key as string };
    const { userId, via } = await this.resolveAccount(provider, subject, {
      email,
      emailVerified,
      name: str(map.name),
      login: str(map.login),
      jit: taken.jit,
      groups: taken.new_user_groups ?? [],
      admin: taken.new_user_admin,
      domains: taken.allowed_domains ?? [],
    });
    const row = (await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [userId])).rows[0];
    return { row, next: taken.next_path, via, provider: provider.key };
  }

  /** The account an identity signs in: linked, linked now by verified email, or provisioned (ADR-0114). */
  private async resolveAccount(
    provider: { id: number; key: string },
    subject: string,
    p: { email: string | null; emailVerified: boolean; name: string | null; login: string | null; jit: boolean; groups: string[]; admin: boolean; domains: string[] },
  ): Promise<{ userId: number; via: ProviderSignIn["via"] }> {
    const linked = (
      await this.pool.query(
        `UPDATE user_identities i SET last_used_at = now(), email = COALESCE($3, i.email) FROM users u
         WHERE i.provider_id = $1 AND i.subject = $2 AND u.id = i.user_id RETURNING u.id, u.active, u.kind`,
        [provider.id, subject, p.email],
      )
    ).rows[0];
    if (linked) {
      if (!linked.active || linked.kind !== "studio") throw new SsoError(403, "account_inactive", "the Coreline account linked to this sign-in is deactivated");
      return { userId: Number(linked.id), via: "identity" };
    }
    const domainOk = (email: string) => !p.domains.length || p.domains.includes(email.split("@").pop()!.toLowerCase());
    // Allowed domains limit who is linked by email or created; a link that exists (made after this check, or by an
    // administrator for a subject) keeps signing in.
    if (p.email && p.emailVerified && !domainOk(p.email)) throw new SsoError(403, "domain_not_allowed", "this email domain may not sign in here");
    if (p.email && p.emailVerified) {
      const found = await inTransaction(this.pool, async (c) => {
        const r = await c.query(`SELECT u.id FROM users u WHERE lower(u.email) = lower($1) AND u.active AND u.kind = 'studio' FOR UPDATE`, [p.email]);
        if (r.rowCount !== 1) return null;
        const userId = Number(r.rows[0].id);
        // An account already linked to another subject at this provider is someone else's address reused: no link.
        const other = await c.query("SELECT 1 FROM user_identities WHERE user_id = $1 AND provider_id = $2", [userId, provider.id]);
        if (other.rowCount) throw new SsoError(403, "no_account", "the account with this email is linked to another identity at this provider");
        await this.link(c, null, userId, provider, subject, p.email, "email");
        return userId;
      });
      if (found !== null) return { userId: found, via: "email" };
    }
    if (!p.jit) throw new SsoError(403, "no_account", "no Coreline account for this sign-in; ask an administrator to add or link one");
    if (!p.email || !p.emailVerified) throw new SsoError(403, "no_account", "new accounts need a verified email from the provider");
    if (!domainOk(p.email)) throw new SsoError(403, "domain_not_allowed", "this email domain may not sign in here");
    return { userId: await this.provision(provider, subject, p), via: "provisioned" };
  }

  private async provision(provider: { id: number; key: string }, subject: string, p: { email: string | null; name: string | null; login: string | null; groups: string[]; admin: boolean }): Promise<number> {
    const base = loginBase(p.login ?? p.email);
    for (let attempt = 0; attempt < 5; attempt++) {
      const taken = new Set(
        (await this.pool.query("SELECT login FROM users WHERE login = $1 OR login ~ ('^' || $2 || '-[0-9]+$')", [base, base.replace(/[.]/g, "\\.")])).rows.map((r) => r.login as string),
      );
      let login = base;
      for (let n = 2; taken.has(login); n++) login = `${base}-${n}`;
      try {
        const user = await this.auth.createUser({ login, name: p.name ?? login, email: p.email, isAdmin: p.admin }, null, async (c, u) => {
          if (p.groups.length) {
            await c.query("INSERT INTO group_members (group_id, user_id) SELECT id, $2 FROM groups WHERE key = ANY($1) ON CONFLICT DO NOTHING", [p.groups, u.id]);
            await c.query("UPDATE permissions_version SET version = version + 1");
          }
          await this.link(c, null, u.id, provider, subject, p.email, "provisioned", p.groups);
        });
        return user.id;
      } catch (e) {
        // Another sign-in took the login or linked the subject at the same moment: look again.
        if (!/is taken/.test((e as Error).message) && (e as { code?: string }).code !== "23505") throw e;
        const now = await this.pool.query("SELECT user_id FROM user_identities WHERE provider_id = $1 AND subject = $2", [provider.id, subject]);
        if (now.rowCount) return Number(now.rows[0].user_id);
      }
    }
    throw new SsoError(409, "conflict", "could not choose a login for the new account; try again");
  }

  private async link(c: pg.ClientBase, actorId: number | null, userId: number, provider: { id: number; key: string }, subject: string, email: string | null, how: string, groups?: string[]): Promise<void> {
    await c.query("INSERT INTO user_identities (user_id, provider_id, subject, email, last_used_at) VALUES ($1, $2, $3, $4, now())", [userId, provider.id, subject, email]);
    await journalUser(c, actorId, userId, "update", { identityLinked: { provider: provider.key, subject, by: how }, ...(groups?.length ? { groupsJoined: groups } : {}) });
  }

  /** An administrator links an account to a provider's subject. */
  async adminLink(actorId: number, userId: number, providerKey: string, subject: string): Promise<void> {
    if (!subject || subject.length > 255) throw new SsoError(400, "invalid", "subject must have 1 to 255 characters");
    try {
      await inTransaction(this.pool, async (c) => {
        const user = (await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [userId])).rows[0];
        if (!user) throw new SsoError(404, "not_found", `user ${userId} does not exist`);
        if (rowToUser(user).kind !== "studio") throw new SsoError(400, "invalid", "client accounts sign in with their invite, not a provider");
        const p = (await c.query("SELECT id, key FROM identity_providers WHERE key = $1", [providerKey])).rows[0];
        if (!p) throw new SsoError(404, "not_found", `no provider "${providerKey}"`);
        await this.link(c, actorId, userId, { id: Number(p.id), key: p.key }, subject, null, "administrator");
      });
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new SsoError(409, "conflict", "this subject is already linked to an account");
      throw e;
    }
  }

  async adminUnlink(actorId: number, userId: number, identityId: number): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      const r = await c.query(
        "DELETE FROM user_identities i USING identity_providers p WHERE i.id = $1 AND i.user_id = $2 AND p.id = i.provider_id RETURNING p.key, i.subject",
        [identityId, userId],
      );
      if (!r.rowCount) throw new SsoError(404, "not_found", "no such linked identity");
      await journalUser(c, actorId, userId, "update", { identityUnlinked: { provider: r.rows[0].key, subject: r.rows[0].subject } });
    });
  }
}
