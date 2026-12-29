// Provider sign-in handed off to Deck and the CLI (ADR-0117), against the local fake OIDC provider: the loopback flow
// (PKCE and redirect binding, single use, expiry, wrong port, refused sign-ins sent back), the device flow (polling
// answers and limits, denial, expiry, PKCE), the sign-in policy, and that no token reaches a URL or the journal.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { FakeOidcProvider } from "../auth/testing-oidc.ts";
import { clientName, DEVICE_MAX_POLLS, loopbackRedirect, normalizeUserCode, pkceMatches } from "../auth/handoff.ts";

const SECRET = "test-session-secret-for-handoff";
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

test("loopback redirect URIs: http to an IP loopback literal on an unprivileged port, nothing else", () => {
  for (const ok of ["http://127.0.0.1:53117/callback", "http://[::1]:1024/cb", "http://127.0.0.1:65535/"]) assert.equal(loopbackRedirect(ok), ok, ok);
  for (const bad of [
    "http://localhost:53117/callback",
    "https://127.0.0.1:53117/callback",
    "http://127.0.0.1/callback",
    "http://127.0.0.1:80/callback",
    "http://127.0.0.1:53117/callback?x=1",
    "http://127.0.0.1:53117/callback#x",
    "http://user@127.0.0.1:53117/callback",
    "http://127.0.0.2:53117/callback",
    "http://evil.example.com:53117/callback",
    "http://127.0.0.1:53117/../x",
    "http://127.0.0.1:053117/callback",
    "javascript:alert(1)",
    5,
  ]) assert.equal(loopbackRedirect(bad), null, String(bad));
});

test("user codes are typed case-insensitively with or without the dash; PKCE is S256 only", () => {
  assert.equal(normalizeUserCode("bcdf-ghjk"), "BCDFGHJK");
  assert.equal(normalizeUserCode(" BCDF GHJK "), "BCDFGHJK");
  for (const bad of ["BCDF-GHJ", "ABCD-EFGH", "BCDF-GHJK-L", 12345678, ""]) assert.equal(normalizeUserCode(bad), null, String(bad));
  const p = pkce();
  assert.equal(pkceMatches(p.verifier, p.challenge), true);
  assert.equal(pkceMatches(pkce().verifier, p.challenge), false);
  assert.equal(pkceMatches(p.challenge, p.challenge), false, "plain is not accepted");
  assert.equal(pkceMatches("short", p.challenge), false);
  assert.equal(clientName("  render-07\u0000\n "), "render-07");
  assert.equal(clientName("x".repeat(300))!.length, 100);
});

describe("app sign-in hand-off", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let auth: AuthService;
  let fake: FakeOidcProvider;
  let root = "";
  /** Every address the server sent a browser to, checked for tokens at the end. */
  const locations: string[] = [];
  const handedOut: string[] = [];

  type Res = { status: number; body: Record<string, any>; headers: Record<string, any> };
  const call = async (token: string | null, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, json?: unknown, ip = "127.0.0.1"): Promise<Res> => {
    const res = await app.inject({ method, url, remoteAddress: ip, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(json !== undefined ? { payload: json as object } : {}) });
    let body: Record<string, any> = {};
    try {
      body = res.body ? res.json() : {};
    } catch {
      body = { raw: res.body };
    }
    return { status: res.statusCode, body, headers: res.headers };
  };
  const browserGet = async (url: string, cookie?: string, ip = "127.0.0.1", device?: string) => {
    const cookies = [cookie ? `coreline_oidc=${cookie}` : "", device ? `coreline_device=${device}` : ""].filter(Boolean).join("; ");
    const res = await app.inject({ method: "GET", url, remoteAddress: ip, headers: cookies ? { cookie: cookies } : {} });
    if (res.headers.location) locations.push(String(res.headers.location));
    return res;
  };
  const redirectOf = (res: { statusCode: number; headers: Record<string, unknown> }) => {
    assert.equal(res.statusCode, 303, JSON.stringify(res.headers));
    return new URL(String(res.headers.location), "https://coreline.studio.test");
  };

  /** A program's loopback sign-in up to the code in the loopback redirect. */
  const loopback = async (options: { port?: number; client?: string; cookie?: string; ip?: string } = {}) => {
    const p = pkce();
    const state = randomBytes(16).toString("base64url");
    const redirect = `http://127.0.0.1:${options.port ?? 53117}/callback`;
    const q = new URLSearchParams({ provider: "studio", client: options.client ?? "cli", name: "render-07", redirect_uri: redirect, code_challenge: p.challenge, code_challenge_method: "S256", state });
    const start = await browserGet(`/api/auth/handoff/authorize?${q}`, options.cookie, options.ip);
    const toProvider = redirectOf(start);
    assert.equal(toProvider.origin, fake.issuer, "the browser goes to the provider");
    const cookie = /coreline_oidc=([^;]+)/.exec(String(start.headers["set-cookie"]))?.[1];
    assert.ok(cookie);
    const callback = await fake.authorize(toProvider.toString());
    return { ...p, state, redirect, cookie, callback };
  };
  const finish = (callback: URL, cookie: string) => browserGet(`/api/auth/oidc/callback${callback.search}`, cookie);
  /** Loopback through to the code the program receives. */
  const loopbackCode = async (options: Parameters<typeof loopback>[0] = {}) => {
    const l = await loopback(options);
    const done = await finish(l.callback, l.cookie);
    assert.equal(done.headers["set-cookie"], undefined, "no browser session for a program's sign-in");
    const back = redirectOf(done);
    assert.equal(`${back.origin}${back.pathname}`, l.redirect);
    assert.equal(back.searchParams.get("state"), l.state);
    const code = back.searchParams.get("code");
    assert.match(code ?? "", /^cthc_/);
    return { ...l, code: code! };
  };
  const exchange = (body: Record<string, unknown>, ip?: string) => call(null, "POST", "/api/auth/handoff/token", body, ip);
  const startDevice = async (ip?: string) => {
    const p = pkce();
    const res = await call(null, "POST", "/api/auth/handoff/device", { client: "cli", name: "farm-node-3", codeChallenge: p.challenge, codeChallengeMethod: "S256" }, ip);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return { ...p, deviceCode: res.body.deviceCode as string, userCode: res.body.userCode as string, body: res.body };
  };
  const poll = (deviceCode: string, codeVerifier: string, ip?: string) => call(null, "POST", "/api/auth/handoff/device/token", { deviceCode, codeVerifier }, ip);
  /** The /device page in a browser: looks the code up and keeps the cookie that lets this browser continue. */
  const lookupIn = async (userCode: string) => {
    const res = await app.inject({ method: "POST", url: "/api/auth/handoff/device/lookup", remoteAddress: "127.0.0.1", payload: { userCode } });
    assert.equal(res.statusCode, 200, res.body);
    const cookie = /coreline_device=([^;]+)/.exec(String(res.headers["set-cookie"]));
    assert.match(String(res.headers["set-cookie"]), /SameSite=Strict/);
    return { body: res.json(), device: cookie![1]! };
  };
  const deviceStart = (userCode: string, device?: string) => browserGet(`/api/auth/handoff/device/start?${new URLSearchParams({ user_code: userCode, provider: "studio" })}`, undefined, "127.0.0.1", device);
  /** Lets the next poll come after the interval without waiting for it. */
  const waited = () => db.pool.query("UPDATE auth_handoffs SET last_polled_at = now() - interval '1 hour'");

  before(async () => {
    db = await createTestDb();
    fake = await new FakeOidcProvider().start();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "root", name: "Root", email: "root@studio.test", password: "root-password-1", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", email: "ann@studio.test", password: "ann-password-1" });
    app = buildApp({
      checkDatabase: async () => {},
      version: "test",
      api: { pool: db.pool, meta, auth, perms, secureCookies: false, sessionSecret: SECRET, publicUrl: "https://coreline.studio.test" },
    });
    root = (await call(null, "POST", "/api/auth/login", { login: "root", password: "root-password-1", returnToken: true })).body.token;
    const created = await call(root, "POST", "/api/admin/auth/providers", { key: "studio", name: "Studio SSO", issuer: fake.issuer, clientId: fake.clientId, clientSecret: fake.clientSecret });
    assert.equal(created.status, 201, JSON.stringify(created.body));
  });
  after(async () => {
    await app.close();
    await fake.stop();
    await db.drop();
  });

  test("loopback: the code and the PKCE verifier give an SSO session, listed with the account's sessions", async () => {
    const l = await loopbackCode();
    const res = await exchange({ code: l.code, codeVerifier: l.verifier, redirectUri: l.redirect });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["set-cookie"], undefined);
    assert.match(res.body.token, /^cts_/);
    handedOut.push(res.body.token, l.code, l.verifier);
    assert.equal(res.body.user.login, "ann");
    assert.equal(res.body.twoFactorSetupRequired, false);
    assert.equal(res.body.passwordChangeRequired, false);
    const account = (await call(res.body.token, "GET", "/api/auth/account")).body.account;
    const mine = account.sessions.find((s: { current: boolean }) => s.current);
    assert.equal(mine.method, "sso");
    assert.equal(mine.userAgent, "Coreline CLI (render-07)");
    // Revocable like any session: signing out ends it.
    assert.equal((await call(res.body.token, "POST", "/api/auth/logout")).status, 200);
    assert.equal((await call(res.body.token, "GET", "/api/auth/me")).status, 401);
  });

  test("loopback: a code works once, only with its verifier, only for its redirect URI, and only for a minute", async () => {
    const a = await loopbackCode();
    assert.equal((await exchange({ code: a.code, codeVerifier: a.verifier, redirectUri: a.redirect })).status, 200);
    const replay = await exchange({ code: a.code, codeVerifier: a.verifier, redirectUri: a.redirect });
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error.code, "invalid_grant");

    const b = await loopbackCode();
    assert.equal((await exchange({ code: b.code, codeVerifier: pkce().verifier, redirectUri: b.redirect })).body.error.code, "invalid_grant");
    assert.equal((await exchange({ code: b.code, codeVerifier: b.verifier, redirectUri: b.redirect })).body.error.code, "invalid_grant", "a refused try spends the code");

    const c = await loopbackCode();
    assert.equal((await exchange({ code: c.code, codeVerifier: c.verifier, redirectUri: "http://127.0.0.1:53118/callback" })).body.error.code, "invalid_grant", "another port");
    assert.equal((await exchange({ code: c.code, codeVerifier: c.verifier, redirectUri: c.redirect })).body.error.code, "invalid_grant");

    const d = await loopbackCode();
    await db.pool.query("UPDATE auth_handoffs SET code_expires_at = now() - interval '1 second' WHERE code_expires_at IS NOT NULL");
    assert.equal((await exchange({ code: d.code, codeVerifier: d.verifier, redirectUri: d.redirect })).body.error.code, "invalid_grant", "expired");
    assert.equal((await exchange({ code: "cthc_made-up", codeVerifier: d.verifier, redirectUri: d.redirect })).body.error.code, "invalid_grant");
    assert.equal((await exchange({ code: "cts_not-a-code", codeVerifier: d.verifier, redirectUri: d.redirect })).body.error.code, "invalid_grant");
  });

  test("loopback: bad requests never redirect to the program; the provider's state and browser binding still hold", async () => {
    const p = pkce();
    const base = { provider: "studio", client: "cli", redirect_uri: "http://127.0.0.1:53117/callback", code_challenge: p.challenge, code_challenge_method: "S256", state: randomBytes(16).toString("base64url") };
    for (const bad of [
      { redirect_uri: "http://evil.example.com:53117/callback" },
      { redirect_uri: "http://localhost:53117/callback" },
      { redirect_uri: "http://127.0.0.1:53117/callback?steal=1" },
      { code_challenge_method: "plain" },
      { code_challenge: "short" },
      { state: "x" },
    ]) {
      const res = await browserGet(`/api/auth/handoff/authorize?${new URLSearchParams({ ...base, ...bad })}`);
      const to = redirectOf(res);
      assert.equal(to.origin, "https://coreline.studio.test", JSON.stringify(bad));
      assert.equal(to.pathname, "/app-signed-in");
      assert.equal(to.searchParams.get("error"), "invalid");
    }
    const unknown = redirectOf(await browserGet(`/api/auth/handoff/authorize?${new URLSearchParams({ ...base, provider: "nobody" })}`));
    assert.equal(unknown.searchParams.get("error"), "not_found");
    assert.equal((await browserGet(`/api/auth/handoff/authorize?${new URLSearchParams({ ...base, client: "evil" })}`)).statusCode, 400);

    // The callback in another browser: refused there, and the program is told nothing.
    const l = await loopback();
    const elsewhere = redirectOf(await finish(l.callback, randomBytes(32).toString("base64url")));
    assert.equal(elsewhere.pathname, "/login");
    assert.equal(elsewhere.searchParams.get("sso_error"), "invalid_state");
    // A made-up state: refused.
    const forged = new URL(l.callback);
    forged.searchParams.set("state", "made-up-state");
    assert.equal(redirectOf(await finish(forged, l.cookie)).searchParams.get("sso_error"), "invalid_state");
  });

  test("loopback: a refused provider sign-in goes back to the program with the error, and the hand-off is gone", async () => {
    const saved = fake.person;
    fake.person = { sub: "stranger-1", email: "stranger@elsewhere.test", email_verified: true, name: "Stranger" };
    try {
      const l = await loopback({ client: "deck" });
      const back = redirectOf(await finish(l.callback, l.cookie));
      assert.equal(`${back.origin}${back.pathname}`, l.redirect);
      assert.equal(back.searchParams.get("error"), "no_account");
      assert.equal(back.searchParams.get("state"), l.state);
      assert.equal(back.searchParams.get("code"), null);
      assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM auth_handoffs WHERE flow = 'loopback' AND status = 'pending' AND client = 'deck'")).rows[0].n, 0);
    } finally {
      fake.person = saved;
    }
  });

  test("device: pending, slow_down, then the session once the person signs in; the device code then stops working", async () => {
    const d = await startDevice();
    assert.match(d.userCode, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    assert.match(d.deviceCode, /^cthd_/);
    assert.equal(d.body.verificationUri, "https://coreline.studio.test/device");
    assert.equal(d.body.interval, 5);
    assert.equal(d.body.expiresIn, 600);
    assert.equal(d.body.verificationUriComplete, undefined, "the person types the code");

    const first = await poll(d.deviceCode, d.verifier);
    assert.equal(first.status, 400);
    assert.equal(first.body.error.code, "authorization_pending");
    const fast = await poll(d.deviceCode, d.verifier);
    assert.equal(fast.body.error.code, "slow_down");
    assert.equal(fast.body.error.interval, 10);
    await waited();
    assert.equal((await poll(d.deviceCode, d.verifier)).body.error.code, "authorization_pending");

    // A link straight to the start (someone sends the person their own code) does not reach the provider: only the
    // browser that looked the code up on the /device page continues.
    assert.equal(redirectOf(await deviceStart(d.userCode)).searchParams.get("error"), "unknown_code");
    assert.equal(redirectOf(await deviceStart(d.userCode, randomBytes(32).toString("base64url"))).searchParams.get("error"), "unknown_code");
    const looked = await lookupIn(d.userCode.toLowerCase());
    const lookup = { body: looked.body };
    assert.equal(lookup.body.request.client, "cli");
    assert.equal(lookup.body.request.clientName, "farm-node-3");
    assert.deepEqual(lookup.body.providers, [{ key: "studio", name: "Studio SSO" }]);
    assert.doesNotMatch(JSON.stringify(lookup.body), /cthd_|code_challenge|"id"/);

    const start = await deviceStart(d.userCode, looked.device);
    const toProvider = redirectOf(start);
    assert.equal(toProvider.origin, fake.issuer);
    const cookie = /coreline_oidc=([^;]+)/.exec(String(start.headers["set-cookie"]))![1]!;
    const done = await finish(await fake.authorize(toProvider.toString()), cookie);
    assert.equal(done.headers["set-cookie"], undefined);
    const page = redirectOf(done);
    assert.equal(page.pathname, "/app-signed-in");
    assert.equal(page.searchParams.get("app"), "cli");
    assert.equal(page.searchParams.get("flow"), "device");
    // Approved requests no longer show on the device page.
    assert.equal((await call(null, "POST", "/api/auth/handoff/device/lookup", { userCode: d.userCode })).status, 404);

    await waited();
    const ok = await poll(d.deviceCode, d.verifier);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(ok.body.token, /^cts_/);
    handedOut.push(ok.body.token, d.deviceCode, d.verifier, d.userCode);
    const mine = (await call(ok.body.token, "GET", "/api/auth/account")).body.account.sessions.find((s: { current: boolean }) => s.current);
    assert.equal(mine.method, "sso");
    assert.equal(mine.userAgent, "Coreline CLI (farm-node-3)");
    assert.equal((await poll(d.deviceCode, d.verifier)).body.error.code, "invalid_grant", "used once");
  });

  test("device: a wrong verifier ends the request; denial, expiry and the poll limit end it too", async () => {
    const a = await startDevice();
    assert.equal((await poll(a.deviceCode, pkce().verifier)).body.error.code, "invalid_grant");
    assert.equal((await poll(a.deviceCode, a.verifier)).body.error.code, "invalid_grant", "the request is gone");
    assert.equal((await call(null, "POST", "/api/auth/handoff/device/lookup", { userCode: a.userCode })).status, 404);

    const b = await startDevice();
    assert.equal((await call(null, "POST", "/api/auth/handoff/device/deny", { userCode: b.userCode })).status, 200);
    assert.equal((await call(null, "POST", "/api/auth/handoff/device/lookup", { userCode: b.userCode })).status, 404);
    assert.equal(redirectOf(await deviceStart(b.userCode)).searchParams.get("error"), "unknown_code");
    assert.equal((await poll(b.deviceCode, b.verifier)).body.error.code, "access_denied");
    assert.equal((await poll(b.deviceCode, b.verifier)).body.error.code, "invalid_grant");

    const c = await startDevice();
    await db.pool.query("UPDATE auth_handoffs SET expires_at = now() - interval '1 second' WHERE flow = 'device' AND status = 'pending'");
    assert.equal((await poll(c.deviceCode, c.verifier)).body.error.code, "expired_token");
    assert.equal((await call(null, "POST", "/api/auth/handoff/device/lookup", { userCode: c.userCode })).status, 404);

    const e = await startDevice();
    await db.pool.query("UPDATE auth_handoffs SET polls = $1 WHERE flow = 'device' AND status = 'pending'", [DEVICE_MAX_POLLS]);
    assert.equal((await poll(e.deviceCode, e.verifier)).body.error.code, "expired_token");
    assert.equal((await poll(e.deviceCode, e.verifier)).body.error.code, "invalid_grant");
  });

  test("device: a provider sign-in finished after the program stopped waiting approves nothing", async () => {
    const d = await startDevice();
    const start = await deviceStart(d.userCode, (await lookupIn(d.userCode)).device);
    const cookie = /coreline_oidc=([^;]+)/.exec(String(start.headers["set-cookie"]))![1]!;
    const callback = await fake.authorize(redirectOf(start).toString());
    await call(null, "POST", "/api/auth/handoff/device/deny", { userCode: d.userCode });
    const page = redirectOf(await finish(callback, cookie));
    assert.equal(page.pathname, "/app-signed-in");
    assert.equal(page.searchParams.get("error"), "expired_token");
    assert.equal((await poll(d.deviceCode, d.verifier)).body.error.code, "access_denied");
  });

  test("policy: SSO required and an enforced second factor still give a full session; a deactivated account gets none", async () => {
    assert.equal((await call(root, "PUT", "/api/admin/auth/policy", { ssoRequired: true, breakGlass: ["root"], twoFactor: "everyone", sessionDays: 3 })).status, 200);
    try {
      const l = await loopbackCode({ client: "deck" });
      const res = await exchange({ code: l.code, codeVerifier: l.verifier, redirectUri: l.redirect });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.twoFactorSetupRequired, false, "the provider's MFA counts, as for every SSO sign-in");
      const days = (Date.parse(res.body.expiresAt) - Date.now()) / 86_400_000;
      assert.ok(days > 2.9 && days < 3.1, `session lifetime follows the policy (${days})`);
      // Deck turns the session into its key, as after a password sign-in.
      const key = await call(res.body.token, "POST", "/api/auth/api-keys", { name: "desktop" });
      assert.equal(key.status, 201, JSON.stringify(key.body));
      handedOut.push(res.body.token, key.body.token);

      // Deactivated between the browser sign-in and the exchange: refused.
      const m = await loopbackCode();
      await db.pool.query("UPDATE users SET active = false WHERE login = 'ann'");
      const refused = await exchange({ code: m.code, codeVerifier: m.verifier, redirectUri: m.redirect });
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error.code, "account_inactive");
    } finally {
      await db.pool.query("UPDATE users SET active = true WHERE login = 'ann'");
      assert.equal((await call(root, "PUT", "/api/admin/auth/policy", { ssoRequired: false, twoFactor: "optional", sessionDays: 30 })).status, 200);
    }
  });

  test("approvals are journaled; no code, token or verifier is in a journal event or a redirect", async () => {
    const events = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_user' AND changes ? 'appSignIn'")).rows.map((r) => r.changes.appSignIn);
    assert.ok(events.some((e) => e.client === "cli" && e.flow === "loopback" && e.provider === "studio"));
    assert.ok(events.some((e) => e.client === "cli" && e.flow === "device"));
    assert.ok(events.some((e) => e.client === "deck"));
    const journal = JSON.stringify((await db.pool.query("SELECT changes FROM events")).rows);
    assert.doesNotMatch(journal, /cts_|ctk_|cthc_|cthd_/);
    for (const secret of handedOut) assert.ok(!journal.includes(secret), "secret in the journal");
    assert.ok(locations.length > 10);
    for (const url of locations) {
      assert.doesNotMatch(url, /cts_|ctk_|cthd_/, url);
      for (const secret of handedOut.filter((s) => !s.startsWith("cthc_"))) assert.ok(!url.includes(secret), url);
    }
    // Codes are stored hashed only.
    const raw = JSON.stringify((await db.pool.query("SELECT * FROM auth_handoffs")).rows);
    assert.doesNotMatch(raw, /cthc_|cthd_/);
  });

  test("rate limits: user-code guesses, refused exchanges and starts per address", async () => {
    for (let i = 0; i < 100; i++) assert.equal((await call(null, "POST", "/api/auth/handoff/device/lookup", { userCode: "BCDF-GHJK" }, "10.0.0.1")).status, 404);
    assert.equal((await call(null, "POST", "/api/auth/handoff/device/lookup", { userCode: "BCDF-GHJK" }, "10.0.0.1")).status, 429);
    assert.equal((await call(null, "POST", "/api/auth/handoff/device/deny", { userCode: "BCDF-GHJK" }, "10.0.0.1")).status, 429);
    for (let i = 0; i < 30; i++) await exchange({ code: "cthc_x", codeVerifier: "y".repeat(43), redirectUri: "http://127.0.0.1:53117/callback" }, "10.0.0.2");
    assert.equal((await exchange({ code: "cthc_x", codeVerifier: "y".repeat(43), redirectUri: "http://127.0.0.1:53117/callback" }, "10.0.0.2")).status, 429);
    for (let i = 0; i < 200; i++) await startDevice("10.0.0.3");
    const p = pkce();
    assert.equal((await call(null, "POST", "/api/auth/handoff/device", { client: "cli", codeChallenge: p.challenge, codeChallengeMethod: "S256" }, "10.0.0.3")).status, 429);
  });
});
