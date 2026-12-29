// Single sign-on and two-factor routes (ADR-0114): the second step of a password sign-in, enrolment, the OIDC round
// trip, identity providers, linked identities, and the sign-in policy. Secrets are write-only: no answer carries a
// client secret or a TOTP seed after enrolment.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Authenticated, AuthService } from "../auth/auth.ts";
import { LoginLimiter } from "../auth/limiter.ts";
import { OidcError } from "../auth/oidc.ts";
import { SsoError, SsoService, type ProviderInput } from "../auth/sso.ts";
import { HandoffError, type HandoffService } from "../auth/handoff.ts";
import { TwoFactorError, TwoFactorService } from "../auth/two-factor.ts";
import { inTransaction } from "../journal.ts";
import { AUTH_SETTINGS, loadSettings, SETTINGS, SettingsError, updateSettingsIn } from "../settings.ts";
import { maxAge, readCookie, sessionCookieHeaders, signedInBody } from "./auth-routes.ts";

/** The browser that started a provider sign-in (ADR-0114); only sent to the OIDC routes. */
export const OIDC_COOKIE = "coreline_oidc";
const OIDC_PATH = "/api/auth/oidc";
const ID = { type: "integer", minimum: 1 } as const;
const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const CODE = { type: "string", minLength: 1, maxLength: 20 } as const;
const RECOVERY = { type: "string", minLength: 1, maxLength: 40 } as const;
const PASSWORD = { type: "string", minLength: 1, maxLength: 1000 } as const;
const STRINGS = (max: number) => ({ type: "array", maxItems: max, items: { type: "string", maxLength: 253 } }) as const;
const PROVIDER_PROPS = {
  key: KEY,
  name: { type: "string", minLength: 1, maxLength: 100 },
  issuer: { type: "string", minLength: 1, maxLength: 500 },
  clientId: { type: "string", minLength: 1, maxLength: 500 },
  clientSecret: { type: ["string", "null"], maxLength: 2000 },
  scopes: { type: "string", minLength: 1, maxLength: 1000 },
  claims: { type: "object", additionalProperties: false, properties: { email: { type: "string" }, name: { type: "string" }, login: { type: "string" } } },
  enabled: { type: "boolean" },
  jit: { type: "boolean" },
  newUserGroups: STRINGS(20),
  newUserAdmin: { type: "boolean" },
  allowedDomains: STRINGS(50),
  trustEmail: { type: "boolean" },
} as const;

export interface SsoDeps {
  pool: pg.Pool;
  auth: AuthService;
  sso: SsoService;
  /** Provider sign-ins started for Deck and the CLI (ADR-0117). */
  handoffs: HandoffService;
  twoFactor: TwoFactorService;
  secureCookies: boolean;
  /** PUBLIC_URL: the origin people reach the server at; the redirect URI is built from it (else from the request). */
  publicUrl?: string | undefined;
  signedIn(req: FastifyRequest): Authenticated;
  requireAdmin(req: FastifyRequest): number;
}

const sendErr = (reply: FastifyReply, status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });

/** The cookie that binds a provider sign-in to the browser that started it (ADR-0114). */
export function oidcCookieHeader(value: string, age: number, secure: boolean): string {
  return `${OIDC_COOKIE}=${value}; Path=${OIDC_PATH}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

/** The browser's binding value: kept while it is valid, so two tabs signing in at once both finish. */
export function browserBinding(req: FastifyRequest): string {
  const existing = readCookie(req.headers.cookie, OIDC_COOKIE);
  return existing && /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : randomBrowserToken();
}

/** The web page that tells a person, in their language, that the program waiting for them is signed in (ADR-0117). */
export function appSignedInPage(client: string | null, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({ ...(client ? { app: client } : {}), ...extra });
  return `/app-signed-in?${q.toString()}`;
}

/** Where the provider sends the person back: one URI per server, registered at the provider. */
export function redirectUri(req: FastifyRequest, publicUrl: string | undefined): string {
  const origin = publicUrl ? publicUrl.replace(/\/+$/, "") : `${req.protocol}://${req.host}`;
  return `${origin}${OIDC_PATH}/callback`;
}

export function registerSsoRoutes(api: FastifyInstance, deps: SsoDeps): void {
  const handle = (reply: FastifyReply, e: unknown) => {
    if (e instanceof TwoFactorError || e instanceof SsoError) return sendErr(reply, e.status, e.code, e.message);
    throw e;
  };
  // Provider sign-ins started per address: each waits in the database for ten minutes.
  const startLimiter = new LoginLimiter(200, 15 * 60 * 1000, 200);
  const oidcCookie = (value: string, age: number) => oidcCookieHeader(value, age, deps.secureCookies);

  // --- Second step of a password sign-in --------------------------------------------------------

  api.post(
    "/auth/login/2fa",
    {
      schema: {
        body: {
          type: "object",
          required: ["challenge"],
          additionalProperties: false,
          properties: { challenge: { type: "string", minLength: 1, maxLength: 200 }, code: CODE, recoveryCode: RECOVERY, returnToken: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { challenge: string; code?: string; recoveryCode?: string; returnToken?: boolean };
      if (!body.code === !body.recoveryCode) return sendErr(reply, 400, "invalid", "give either code or recoveryCode");
      try {
        const out = await deps.twoFactor.completeChallenge(body.challenge, { code: body.code, recoveryCode: body.recoveryCode }, { userAgent: req.headers["user-agent"] });
        if (!out.ok) {
          if (out.reason === "invalid_challenge") return sendErr(reply, 401, "invalid_challenge", "this sign-in expired or had too many wrong codes; sign in again");
          if (out.reason === "too_many_attempts") return sendErr(reply, 429, "too_many_attempts", "too many wrong codes, try again later");
          return reply.code(400).send({ error: { code: "wrong_code", message: "the code is wrong", attemptsLeft: out.attemptsLeft } });
        }
        reply.header("set-cookie", sessionCookieHeaders(out.session.token, maxAge(out.session.expiresAt), deps.secureCookies));
        return signedInBody(out.session, body.returnToken);
      } catch (e) {
        return handle(reply, e);
      }
    },
  );

  // --- Enrolment and the account's own second factor ---------------------------------------------

  api.post(
    "/auth/2fa/setup",
    { schema: { body: { type: ["object", "null"], additionalProperties: false, properties: { password: PASSWORD } } } },
    async (req, reply) => {
      const a = deps.signedIn(req);
      if (a.via !== "session") return sendErr(reply, 403, "forbidden", "enrol a second factor from a signed-in browser or the CLI, not with an API key");
      try {
        // A session restricted to enrolment was started with the password at most SETUP_SESSION_MINUTES ago (it stops
        // working after that): it is not asked again.
        const password = (req.body as { password?: string } | null)?.password ?? null;
        reply.header("cache-control", "no-store");
        return await deps.twoFactor.setup(a.user.id, password, { skipPassword: a.twoFactorSetupRequired });
      } catch (e) {
        return handle(reply, e);
      }
    },
  );

  api.post("/auth/2fa/enable", { schema: { body: { type: "object", required: ["code"], additionalProperties: false, properties: { code: CODE } } } }, async (req, reply) => {
    const a = deps.signedIn(req);
    if (a.via !== "session") return sendErr(reply, 403, "forbidden", "enrol a second factor from a signed-in session");
    try {
      reply.header("cache-control", "no-store");
      return await deps.twoFactor.enable(a.user.id, (req.body as { code: string }).code);
    } catch (e) {
      return handle(reply, e);
    }
  });

  api.post(
    "/auth/2fa/disable",
    { schema: { body: { type: "object", additionalProperties: false, properties: { password: PASSWORD, code: CODE, recoveryCode: RECOVERY } } } },
    async (req, reply) => {
      const a = deps.signedIn(req);
      if (a.via !== "session") return sendErr(reply, 403, "forbidden", "turn the second factor off from a signed-in session");
      // The password is checked by the service when the account has one; an SSO-only account has none.
      const b = req.body as { password?: string; code?: string; recoveryCode?: string };
      if (!b.code === !b.recoveryCode) return sendErr(reply, 400, "invalid", "give either code or recoveryCode");
      try {
        await deps.twoFactor.disable(a.user.id, b.password ?? null, { code: b.code, recoveryCode: b.recoveryCode });
        return { ok: true };
      } catch (e) {
        return handle(reply, e);
      }
    },
  );

  api.post("/auth/2fa/recovery-codes", { schema: { body: { type: "object", required: ["code"], additionalProperties: false, properties: { code: CODE } } } }, async (req, reply) => {
    const a = deps.signedIn(req);
    if (a.via !== "session") return sendErr(reply, 403, "forbidden", "replace recovery codes from a signed-in session");
    try {
      reply.header("cache-control", "no-store");
      return await deps.twoFactor.regenerateRecoveryCodes(a.user.id, (req.body as { code: string }).code);
    } catch (e) {
      return handle(reply, e);
    }
  });

  api.delete("/admin/users/:id/2fa", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req, reply) => {
    const actor = deps.requireAdmin(req);
    try {
      return { ok: true, ...(await deps.twoFactor.reset(actor, (req.params as { id: number }).id)) };
    } catch (e) {
      return handle(reply, e);
    }
  });

  // --- Provider sign-in ---------------------------------------------------------------------------

  // Public: the sign-in page draws its buttons from it.
  api.get("/auth/providers", async () => {
    const settings = await loadSettings(deps.pool);
    return { providers: await deps.sso.publicProviders(), ssoRequired: settings["auth.ssoRequired"] };
  });

  api.get(
    "/auth/oidc/:key/start",
    { schema: { params: { type: "object", properties: { key: KEY } }, querystring: { type: "object", properties: { next: { type: "string", maxLength: 1000 } } } } },
    async (req, reply) => {
      const keys = [`ip:${req.ip}`];
      if (startLimiter.blocked(keys)) return reply.redirect(`/login?sso_error=too_many_attempts`, 303);
      startLimiter.fail(keys);
      const browser = browserBinding(req);
      try {
        const url = await deps.sso.start((req.params as { key: string }).key, {
          redirectUri: redirectUri(req, deps.publicUrl),
          browser,
          next: (req.query as { next?: string }).next,
        });
        reply.header("set-cookie", oidcCookie(browser, 600));
        reply.header("cache-control", "no-store");
        return reply.redirect(url, 303);
      } catch (e) {
        if (!(e instanceof SsoError) && !(e instanceof OidcError)) throw e;
        console.warn(`sso sign-in could not start: ${e.code}: ${e.message}`);
        return reply.redirect(`/login?sso_error=${encodeURIComponent(e.code)}`, 303);
      }
    },
  );

  api.get(
    "/auth/oidc/callback",
    { schema: { querystring: { type: "object", properties: { state: { type: "string", maxLength: 500 }, code: { type: "string", maxLength: 4000 }, error: { type: "string", maxLength: 500 } } } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      // The page is not shown to anyone else: its address holds the code (Referrer-Policy keeps it from leaking on).
      reply.header("referrer-policy", "no-referrer");
      try {
        const done = await deps.sso.finish(req.query as { state?: string; code?: string; error?: string }, readCookie(req.headers.cookie, OIDC_COOKIE));
        if (done.handoffId !== null) {
          // Started for Deck or the CLI (ADR-0117): no browser session; the waiting program gets its code.
          const out = await deps.handoffs.approve(done.handoffId, Number(done.row.id), done.provider);
          return reply.redirect(out.flow === "loopback" ? out.location : appSignedInPage(out.client, { flow: "device" }), 303);
        }
        const session = await deps.auth.openSession(done.row, "sso", { userAgent: req.headers["user-agent"] });
        reply.header("set-cookie", sessionCookieHeaders(session.token, maxAge(session.expiresAt), deps.secureCookies));
        return reply.redirect(done.next, 303);
      } catch (e) {
        if (e instanceof SsoError) {
          console.warn(`sso sign-in refused: ${e.code}: ${e.message}`);
          if (e.handoffId !== null) {
            const back = await deps.handoffs.refuse(e.handoffId, e.code);
            if (back?.location) return reply.redirect(back.location, 303);
            return reply.redirect(appSignedInPage(back?.client ?? null, { ...(back ? { flow: "device" } : {}), error: e.code }), 303);
          }
          return reply.redirect(`/login?sso_error=${encodeURIComponent(e.code)}`, 303);
        }
        if (e instanceof HandoffError) return reply.redirect(appSignedInPage(null, { error: e.code }), 303);
        throw e;
      }
    },
  );

  // --- Administration: providers, linked identities, policy --------------------------------------

  api.get("/admin/auth/providers", async (req) => {
    deps.requireAdmin(req);
    return { providers: await deps.sso.list(), redirectUri: redirectUri(req, deps.publicUrl) };
  });

  api.post(
    "/admin/auth/providers",
    { schema: { body: { type: "object", required: ["key", "name", "issuer", "clientId"], additionalProperties: false, properties: PROVIDER_PROPS } } },
    async (req, reply) => {
      const actor = deps.requireAdmin(req);
      try {
        return reply.code(201).send({ provider: await deps.sso.create(actor, req.body as ProviderInput) });
      } catch (e) {
        return handle(reply, e);
      }
    },
  );

  api.patch(
    "/admin/auth/providers/:key",
    { schema: { params: { type: "object", properties: { key: KEY } }, body: { type: "object", minProperties: 1, additionalProperties: false, properties: PROVIDER_PROPS } } },
    async (req, reply) => {
      const actor = deps.requireAdmin(req);
      try {
        return { provider: await deps.sso.update(actor, (req.params as { key: string }).key, req.body as ProviderInput) };
      } catch (e) {
        return handle(reply, e);
      }
    },
  );

  api.delete("/admin/auth/providers/:key", { schema: { params: { type: "object", properties: { key: KEY } } } }, async (req, reply) => {
    const actor = deps.requireAdmin(req);
    try {
      await deps.sso.remove(actor, (req.params as { key: string }).key);
      return { ok: true };
    } catch (e) {
      return handle(reply, e);
    }
  });

  // Checks a provider's discovery document and keys from the server, without signing anyone in.
  api.post("/admin/auth/providers/:key/check", { schema: { params: { type: "object", properties: { key: KEY } } } }, async (req, reply) => {
    deps.requireAdmin(req);
    const p = await deps.sso.get((req.params as { key: string }).key);
    if (!p) return sendErr(reply, 404, "not_found", "no such provider");
    try {
      deps.sso.oidc.forget(p.issuer);
      const doc = await deps.sso.oidc.discover(p.issuer);
      return { ok: true, authorizationEndpoint: doc.authorization_endpoint, tokenEndpoint: doc.token_endpoint, pkce: (doc.code_challenge_methods_supported ?? []).includes("S256") };
    } catch (e) {
      const err = e as { code?: string; message?: string };
      return { ok: false, code: err.code ?? "provider_error", message: err.message ?? "check failed" };
    }
  });

  api.post(
    "/admin/users/:id/identities",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: { type: "object", required: ["provider", "subject"], additionalProperties: false, properties: { provider: KEY, subject: { type: "string", minLength: 1, maxLength: 255 } } },
      },
    },
    async (req, reply) => {
      const actor = deps.requireAdmin(req);
      const b = req.body as { provider: string; subject: string };
      try {
        await deps.sso.adminLink(actor, (req.params as { id: number }).id, b.provider, b.subject);
        return reply.code(201).send({ ok: true });
      } catch (e) {
        return handle(reply, e);
      }
    },
  );

  api.delete("/admin/users/:id/identities/:identity", { schema: { params: { type: "object", properties: { id: ID, identity: ID } } } }, async (req, reply) => {
    const actor = deps.requireAdmin(req);
    const p = req.params as { id: number; identity: number };
    try {
      await deps.sso.adminUnlink(actor, p.id, p.identity);
      return { ok: true };
    } catch (e) {
      return handle(reply, e);
    }
  });

  api.get("/admin/auth/policy", async (req) => {
    deps.requireAdmin(req);
    return { policy: policyOf(await loadSettings(deps.pool)) };
  });

  api.put(
    "/admin/auth/policy",
    {
      schema: {
        body: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          properties: {
            ssoRequired: { type: "boolean" },
            breakGlass: { type: "array", maxItems: 20, items: { type: "string", maxLength: 64 } },
            twoFactor: { enum: ["optional", "admins", "everyone"] },
            sessionDays: { type: "integer" },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = deps.requireAdmin(req);
      const b = req.body as { ssoRequired?: boolean; breakGlass?: string[]; twoFactor?: string; sessionDays?: number };
      const changes: Record<string, unknown> = {};
      if (b.ssoRequired !== undefined) changes["auth.ssoRequired"] = b.ssoRequired;
      if (b.breakGlass !== undefined) changes["auth.breakGlass"] = [...new Set(b.breakGlass.map((l) => l.trim().toLowerCase()).filter(Boolean))];
      if (b.twoFactor !== undefined) changes["auth.twoFactor"] = b.twoFactor;
      if (b.sessionDays !== undefined) changes["auth.sessionDays"] = b.sessionDays;
      for (const [k, v] of Object.entries(changes)) {
        const spec = SETTINGS[k as (typeof AUTH_SETTINGS)[number]];
        if (!spec.check(v)) return sendErr(reply, 400, "invalid", `${k} must be ${spec.hint}`);
      }
      try {
        const settings = await inTransaction(deps.pool, async (c) => {
          await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
          const now = await loadSettings(c);
          const ssoRequired = (changes["auth.ssoRequired"] as boolean | undefined) ?? now["auth.ssoRequired"];
          const breakGlass = (changes["auth.breakGlass"] as string[] | undefined) ?? now["auth.breakGlass"];
          if (ssoRequired) {
            const providers = await c.query("SELECT 1 FROM identity_providers WHERE enabled LIMIT 1");
            if (!providers.rowCount) throw new SsoError(409, "no_provider", "add and enable an identity provider before requiring single sign-on");
            const admins = await c.query(
              "SELECT 1 FROM users u WHERE u.login = ANY($1) AND u.active AND u.kind = 'studio' AND u.password_hash IS NOT NULL AND user_is_admin(u.id) LIMIT 1",
              [breakGlass],
            );
            if (!admins.rowCount) throw new SsoError(409, "no_break_glass", "name at least one active administrator with a password as a break-glass login, so a provider outage cannot lock the studio out");
          }
          return updateSettingsIn(c, actor, changes);
        });
        return { policy: policyOf(settings) };
      } catch (e) {
        if (e instanceof SettingsError) return sendErr(reply, 400, "invalid", e.message);
        return handle(reply, e);
      }
    },
  );
}

function policyOf(s: Awaited<ReturnType<typeof loadSettings>>) {
  return { ssoRequired: s["auth.ssoRequired"], breakGlass: s["auth.breakGlass"], twoFactor: s["auth.twoFactor"], sessionDays: s["auth.sessionDays"] };
}

function randomBrowserToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}
