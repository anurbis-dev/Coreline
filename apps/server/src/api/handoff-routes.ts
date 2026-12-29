// Provider sign-in for Deck and the CLI (ADR-0117): the loopback redirect (RFC 8252) and the device code (RFC 8628).
// The browser legs start the ADR-0114 provider sign-in for a waiting program; the program legs exchange a one-time code
// with its PKCE verifier for a session, which only ever travels in a response body.

import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LoginLimiter } from "../auth/limiter.ts";
import { OidcError } from "../auth/oidc.ts";
import { HandoffError, type HandoffService } from "../auth/handoff.ts";
import { SsoError, type SsoService } from "../auth/sso.ts";
import { readCookie, signedInBody } from "./auth-routes.ts";
import { appSignedInPage, browserBinding, oidcCookieHeader, redirectUri } from "./sso-routes.ts";

export interface HandoffDeps {
  sso: SsoService;
  handoffs: HandoffService;
  secureCookies: boolean;
  publicUrl?: string | undefined;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
/**
 * The browser that looked a device code up on the /device page (ADR-0117). SameSite=Strict: a link from elsewhere to
 * the start route does not carry it, so nobody can send a person a one-click link that approves their own code.
 */
const DEVICE_COOKIE = "coreline_device";
const DEVICE_PATH = "/api/auth/handoff/device";
const CLIENT = { type: "string", enum: ["cli", "deck"] } as const;
const SHORT = (max: number) => ({ type: "string", maxLength: max }) as const;

/** The public origin, for the verification address the CLI prints. */
function origin(req: FastifyRequest, publicUrl: string | undefined): string {
  return publicUrl ? publicUrl.replace(/\/+$/, "") : `${req.protocol}://${req.host}`;
}

export function registerHandoffRoutes(api: FastifyInstance, deps: HandoffDeps): void {
  // Hand-offs started per address: each waits in the database for ten minutes. A whole studio often shares one public
  // address and signs in at the same hour, so this matches the browser's provider sign-in limit.
  const startLimiter = new LoginLimiter(200, 15 * 60 * 1000, 200);
  // Wrong user codes and denials per address: user codes are short (~34 bits), so guessing must stay slow; a studio
  // sharing one address still has room for typos.
  const codeLimiter = new LoginLimiter(100, 15 * 60 * 1000, 100);
  // Refused code exchanges and device polls per address.
  const grantLimiter = new LoginLimiter(30, 15 * 60 * 1000, 30);
  const sendErr = (reply: FastifyReply, status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
    reply.code(status).send({ error: { code, message, ...extra } });
  const limited = (reply: FastifyReply) => sendErr(reply, 429, "too_many_attempts", "too many attempts from this address, try again later");

  /** Starts the provider sign-in for a hand-off in this browser; a failure goes to the result page. */
  const toProvider = async (req: FastifyRequest, reply: FastifyReply, provider: string, handoffId: number, client: string) => {
    const browser = browserBinding(req);
    try {
      const url = await deps.sso.start(provider, { redirectUri: redirectUri(req, deps.publicUrl), browser, next: "/", handoffId });
      reply.header("set-cookie", oidcCookieHeader(browser, 600, deps.secureCookies));
      return reply.redirect(url, 303);
    } catch (e) {
      if (!(e instanceof SsoError) && !(e instanceof OidcError)) throw e;
      console.warn(`app sign-in could not start: ${e.code}: ${e.message}`);
      return reply.redirect(appSignedInPage(client, { error: e.code }), 303);
    }
  };

  // --- Loopback (browser leg) ----------------------------------------------------------------------

  api.get(
    "/auth/handoff/authorize",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["provider", "client", "redirect_uri", "code_challenge", "code_challenge_method", "state"],
          properties: {
            provider: KEY,
            client: CLIENT,
            name: SHORT(200),
            redirect_uri: SHORT(200),
            code_challenge: SHORT(100),
            code_challenge_method: SHORT(10),
            state: SHORT(200),
          },
        },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
      const q = req.query as Record<string, string>;
      const keys = [`ip:${req.ip}`];
      if (startLimiter.blocked(keys)) return reply.redirect(appSignedInPage(q.client ?? null, { error: "too_many_attempts" }), 303);
      startLimiter.fail(keys);
      let id: number;
      try {
        id = await deps.handoffs.startLoopback({
          client: q.client,
          name: q.name,
          redirectUri: q.redirect_uri,
          codeChallenge: q.code_challenge,
          codeChallengeMethod: q.code_challenge_method,
          state: q.state,
        });
      } catch (e) {
        // A bad redirect URI is never followed: the error is shown on this server's own page.
        if (e instanceof HandoffError) return reply.redirect(appSignedInPage(q.client ?? null, { error: e.code }), 303);
        throw e;
      }
      return toProvider(req, reply, q.provider!, id, q.client!);
    },
  );

  // --- Loopback (program leg) ----------------------------------------------------------------------

  api.post(
    "/auth/handoff/token",
    {
      schema: {
        body: {
          type: "object",
          required: ["code", "codeVerifier", "redirectUri"],
          additionalProperties: false,
          properties: { code: SHORT(200), codeVerifier: SHORT(200), redirectUri: SHORT(200) },
        },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const keys = [`ip:${req.ip}`];
      if (grantLimiter.blocked(keys)) return limited(reply);
      try {
        const session = await deps.handoffs.exchangeLoopback(req.body as { code: string; codeVerifier: string; redirectUri: string });
        return signedInBody(session, true);
      } catch (e) {
        if (!(e instanceof HandoffError)) throw e;
        grantLimiter.fail(keys);
        return sendErr(reply, e.status, e.code, e.message);
      }
    },
  );

  // --- Device code (program legs) ------------------------------------------------------------------

  api.post(
    "/auth/handoff/device",
    {
      schema: {
        body: {
          type: "object",
          required: ["client", "codeChallenge", "codeChallengeMethod"],
          additionalProperties: false,
          properties: { client: CLIENT, name: SHORT(200), codeChallenge: SHORT(100), codeChallengeMethod: SHORT(10) },
        },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const keys = [`ip:${req.ip}`];
      if (startLimiter.blocked(keys)) return limited(reply);
      startLimiter.fail(keys);
      if (!(await deps.sso.publicProviders()).length) return sendErr(reply, 404, "no_provider", "this server has no identity provider to sign in with");
      try {
        const out = await deps.handoffs.startDevice(req.body as { client: string; name?: string; codeChallenge: string; codeChallengeMethod: string });
        return { ...out, verificationUri: `${origin(req, deps.publicUrl)}/device` };
      } catch (e) {
        if (e instanceof HandoffError) return sendErr(reply, e.status, e.code, e.message);
        throw e;
      }
    },
  );

  api.post(
    "/auth/handoff/device/token",
    {
      schema: {
        body: { type: "object", required: ["deviceCode", "codeVerifier"], additionalProperties: false, properties: { deviceCode: SHORT(200), codeVerifier: SHORT(200) } },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const keys = [`ip:${req.ip}`];
      if (grantLimiter.blocked(keys)) return limited(reply);
      try {
        const out = await deps.handoffs.pollDevice(req.body as { deviceCode: string; codeVerifier: string });
        if ("session" in out) return signedInBody(out.session, true);
        const messages = {
          authorization_pending: "waiting for the sign-in in the browser",
          slow_down: "polling too fast; wait longer between requests",
          access_denied: "the sign-in was refused in the browser",
          expired_token: "this sign-in request expired; start again",
        } as const;
        return sendErr(reply, 400, out.pending, messages[out.pending], { interval: out.interval });
      } catch (e) {
        if (!(e instanceof HandoffError)) throw e;
        grantLimiter.fail(keys);
        return sendErr(reply, e.status, e.code, e.message);
      }
    },
  );

  // --- Device code (browser legs, from the /device page) ---------------------------------------------

  const USER_CODE_BODY = { body: { type: "object", required: ["userCode"], additionalProperties: false, properties: { userCode: SHORT(20) } } } as const;

  api.post("/auth/handoff/device/lookup", { schema: USER_CODE_BODY }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const keys = [`ip:${req.ip}`];
    if (codeLimiter.blocked(keys)) return limited(reply);
    const existing = readCookie(req.headers.cookie, DEVICE_COOKIE);
    const browser = existing && /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : randomBytes(32).toString("base64url");
    const found = await deps.handoffs.lookupDevice((req.body as { userCode: string }).userCode, browser);
    if (!found) {
      codeLimiter.fail(keys);
      return sendErr(reply, 404, "unknown_code", "no sign-in request is waiting for this code; check it, or start again in the program");
    }
    reply.header("set-cookie", `${DEVICE_COOKIE}=${browser}; Path=${DEVICE_PATH}; HttpOnly; SameSite=Strict; Max-Age=900${deps.secureCookies ? "; Secure" : ""}`);
    const { id: _id, ...request } = found;
    return { request, providers: await deps.sso.publicProviders() };
  });

  api.post("/auth/handoff/device/deny", { schema: USER_CODE_BODY }, async (req, reply) => {
    const keys = [`ip:${req.ip}`];
    if (codeLimiter.blocked(keys)) return limited(reply);
    if (!(await deps.handoffs.denyDevice((req.body as { userCode: string }).userCode))) {
      codeLimiter.fail(keys);
      return sendErr(reply, 404, "unknown_code", "no sign-in request is waiting for this code");
    }
    return { ok: true };
  });

  api.get(
    "/auth/handoff/device/start",
    { schema: { querystring: { type: "object", required: ["user_code", "provider"], properties: { user_code: SHORT(20), provider: KEY } } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
      const q = req.query as { user_code: string; provider: string };
      const keys = [`ip:${req.ip}`];
      if (codeLimiter.blocked(keys)) return reply.redirect(`/device?error=too_many_attempts`, 303);
      // Only from the /device page in this browser, after the person saw what is asking.
      const found = await deps.handoffs.confirmedDevice(q.user_code, readCookie(req.headers.cookie, DEVICE_COOKIE));
      if (!found) {
        codeLimiter.fail(keys);
        return reply.redirect(`/device?error=unknown_code`, 303);
      }
      return toProvider(req, reply, q.provider, found.id, found.client);
    },
  );
}
