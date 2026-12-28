// Single sign-on and two-factor authentication over HTTP (ADR-0114), against a local fake OIDC provider: enrolment,
// the second sign-in step with its window, replay and rate limits, recovery codes, the policy (2FA enforced, SSO
// required with break-glass), provider sign-in with state, browser binding, replay, linking and provisioning, secrets
// never in answers or the journal, and the migration on a populated database.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { migrate, MIGRATIONS_DIR } from "../db/migrate.ts";
import { hashPassword } from "../auth/password.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { base32Decode, hotp, totpStep } from "../auth/totp.ts";
import { FakeOidcProvider, newKey } from "../auth/testing-oidc.ts";
import { loginBase, safeNextPath } from "../auth/sso.ts";

const SECRET = "test-session-secret-for-sso";

test("logins made from claims are valid and never empty", () => {
  assert.equal(loginBase("Ann.Example@studio.com"), "ann.example");
  assert.equal(loginBase("  Ünïcode Näme "), "unicode-name");
  assert.equal(loginBase("___"), "user");
  assert.equal(loginBase(null), "user");
  assert.match(loginBase("x".repeat(100)), /^x{56}$/);
});

test("the path after a provider sign-in stays on this site", () => {
  assert.equal(safeNextPath("/projects/1"), "/projects/1");
  for (const bad of ["//evil.com", "https://evil.com", "/\\evil", "/login?next=x", "/api/auth/me", 5, "/a\nb"]) assert.equal(safeNextPath(bad), "/");
});

describe("SSO and two-factor authentication", { skip: skipWithoutDb }, () => {
  test("the migration keeps existing accounts and sessions working on a populated database", async () => {
    const db = await createTestDb({ migrate: false });
    const dir = await mkdtemp(join(tmpdir(), "coreline-migrations-"));
    try {
      for (const name of await readdir(MIGRATIONS_DIR)) if (name < "0054") await cp(join(MIGRATIONS_DIR, name), join(dir, name));
      const c = await db.pool.connect();
      try {
        await migrate(c, dir);
        // A backup step before migrating real data is install.sh's job (ADR-0007); here the copy is the populated test.
        await c.query("INSERT INTO users (login, name, password_hash) VALUES ('old', 'Old', $1), ('nopass', 'No password', NULL)", [await hashPassword("old-password-1")]);
        await c.query("INSERT INTO sessions (token_hash, user_id, expires_at) SELECT decode(md5(login), 'hex'), id, now() + interval '1 day' FROM users");
        await migrate(c);
      } finally {
        c.release();
      }
      const rows = (await db.pool.query("SELECT login, totp_secret, totp_enabled_at FROM users ORDER BY login")).rows;
      assert.deepEqual(rows, [
        { login: "nopass", totp_secret: null, totp_enabled_at: null },
        { login: "old", totp_secret: null, totp_enabled_at: null },
      ]);
      const sessions = (await db.pool.query("SELECT method, two_factor_setup FROM sessions")).rows;
      assert.ok(sessions.length === 2 && sessions.every((s) => s.method === "password" && s.two_factor_setup === false));
      const auth = new AuthService(db.pool);
      const s = (await auth.login("old", "old-password-1"))!;
      assert.equal(s.twoFactorSetupRequired, false);
      assert.ok(await auth.authenticate(s.token));
    } finally {
      await rm(dir, { recursive: true, force: true });
      await db.drop();
    }
  });

  describe("over HTTP", () => {
    let db: TestDb;
    let app: FastifyInstance;
    let auth: AuthService;
    let fake: FakeOidcProvider;
    const ids: Record<string, number> = {};
    const tokens: Record<string, string> = {};
    const secrets: string[] = [];

    type Res = { status: number; body: Record<string, any>; headers: Record<string, any> };
    const call = async (token: string | null, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, json?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
      const res = await app.inject({ method, url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(json !== undefined ? { payload: json as object } : {}) });
      let body: Record<string, any> = {};
      try {
        body = res.body ? res.json() : {};
      } catch {
        body = { raw: res.body };
      }
      return { status: res.statusCode, body, headers: res.headers };
    };
    const signIn = (login: string, password: string) => call(null, "POST", "/api/auth/login", { login, password, returnToken: true });
    /** A code for a time step from the secret (steps around now are in the window). */
    const codeAt = (secret: string, offset = 0) => hotp(base32Decode(secret)!, totpStep() + offset);
    const setPolicy = (body: Record<string, unknown>) => call(tokens.root!, "PUT", "/api/admin/auth/policy", body);

    /** Enrols a user with a session token; returns the secret and recovery codes. */
    const enrol = async (token: string, password: string | null) => {
      const setup = await call(token, "POST", "/api/auth/2fa/setup", password === null ? {} : { password });
      assert.equal(setup.status, 200, JSON.stringify(setup.body));
      secrets.push(setup.body.secret);
      const enable = await call(token, "POST", "/api/auth/2fa/enable", { code: codeAt(setup.body.secret, -1) });
      assert.equal(enable.status, 200, JSON.stringify(enable.body));
      return { secret: setup.body.secret as string, codes: enable.body.recoveryCodes as string[] };
    };

    before(async () => {
      db = await createTestDb();
      fake = await new FakeOidcProvider().start();
      const meta = new MetaService(db.pool);
      await meta.ensureBuiltins();
      auth = new AuthService(db.pool);
      const perms = new PermissionService(db.pool);
      for (const [login, admin] of [["root", true], ["ann", false], ["bob", false], ["cal", false], ["dee", false], ["eve", false], ["gus", false]] as const) {
        ids[login] = (await auth.createUser({ login, name: login, email: `${login}@studio.test`, password: `${login}-password-1`, isAdmin: admin })).id;
      }
      await perms.createGroup("artists", "Artists");
      app = buildApp({
        checkDatabase: async () => {},
        version: "test",
        api: { pool: db.pool, meta, auth, perms, secureCookies: false, sessionSecret: SECRET, publicUrl: "https://coreline.studio.test" },
      });
      for (const login of ["root", "ann", "bob", "cal"]) tokens[login] = (await signIn(login, `${login}-password-1`)).body.token;
    });
    after(async () => {
      await app.close();
      await fake.stop();
      await db.drop();
    });

    test("enrolment needs the password and a code; a second password sign-in then asks for the code", async () => {
      const noPassword = await call(tokens.ann!, "POST", "/api/auth/2fa/setup", {});
      assert.equal(noPassword.status, 400);
      assert.equal(noPassword.body.error.code, "wrong_password");
      const setup = await call(tokens.ann!, "POST", "/api/auth/2fa/setup", { password: "ann-password-1" });
      assert.equal(setup.status, 200);
      assert.match(setup.body.secret, /^[A-Z2-7]{32}$/);
      assert.match(setup.body.uri, /^otpauth:\/\/totp\/Coreline:ann\?secret=[A-Z2-7]{32}&issuer=Coreline/);
      secrets.push(setup.body.secret);
      const wrong = await call(tokens.ann!, "POST", "/api/auth/2fa/enable", { code: "000000" === codeAt(setup.body.secret) ? "111111" : "000000" });
      assert.equal(wrong.status, 400);
      assert.equal(wrong.body.error.code, "wrong_code");
      const enable = await call(tokens.ann!, "POST", "/api/auth/2fa/enable", { code: codeAt(setup.body.secret) });
      assert.equal(enable.status, 200);
      assert.equal(enable.body.recoveryCodes.length, 10);
      const account = await call(tokens.ann!, "GET", "/api/auth/account");
      assert.equal(account.body.account.twoFactor.enabled, true);
      assert.equal(account.body.account.twoFactor.recoveryCodesLeft, 10);
      // A second enrolment needs turning it off first.
      assert.equal((await call(tokens.ann!, "POST", "/api/auth/2fa/setup", { password: "ann-password-1" })).status, 409);

      const first = await signIn("ann", "ann-password-1");
      assert.equal(first.status, 200);
      assert.equal(first.body.twoFactorRequired, true);
      assert.equal(first.body.token, undefined, "no session before the second factor");
      assert.match(first.body.challenge, /^ctc_/);
      // The code used for enabling (this step) is spent: only a later step works.
      const replay = await call(null, "POST", "/api/auth/login/2fa", { challenge: first.body.challenge, code: codeAt(setup.body.secret), returnToken: true });
      assert.equal(replay.status, 400);
      assert.equal(replay.body.error.code, "wrong_code");
      assert.equal(replay.body.error.attemptsLeft, 4);
      const ok = await call(null, "POST", "/api/auth/login/2fa", { challenge: first.body.challenge, code: codeAt(setup.body.secret, 1), returnToken: true });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.match(ok.body.token, /^cts_/);
      assert.match(String(ok.headers["set-cookie"]), /coreline_session=cts_/);
      // The challenge is used up.
      const again = await call(null, "POST", "/api/auth/login/2fa", { challenge: first.body.challenge, code: codeAt(setup.body.secret, 1) });
      assert.equal(again.status, 401);
      assert.equal(again.body.error.code, "invalid_challenge");
      const sessions = (await call(ok.body.token, "GET", "/api/auth/account")).body.account.sessions;
      assert.equal(sessions.find((s: { current: boolean }) => s.current).method, "password_totp");
    });

    test("a code is refused outside the window and replayed codes are refused across sign-ins", async () => {
      const { secret } = await enrol(tokens.bob!, "bob-password-1");
      const c1 = (await signIn("bob", "bob-password-1")).body.challenge;
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c1, code: codeAt(secret, 3) })).body.error.code, "wrong_code");
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c1, code: codeAt(secret, -3) })).body.error.code, "wrong_code");
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c1, code: codeAt(secret, 0) })).status, 200);
      // The same code in a new sign-in: refused.
      const c2 = (await signIn("bob", "bob-password-1")).body.challenge;
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c2, code: codeAt(secret, 0) })).body.error.code, "wrong_code");
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c2, code: codeAt(secret, 1) })).status, 200);
    });

    test("five wrong codes end a challenge; ten per account in the window block even new challenges", async () => {
      const { secret } = await enrol(tokens.cal!, "cal-password-1");
      const wrong = codeAt(secret, 5);
      const c1 = (await signIn("cal", "cal-password-1")).body.challenge;
      for (let i = 0; i < 4; i++) assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c1, code: wrong })).body.error.code, "wrong_code");
      const fifth = await call(null, "POST", "/api/auth/login/2fa", { challenge: c1, code: wrong });
      assert.equal(fifth.body.error.attemptsLeft, 0);
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c1, code: codeAt(secret, 1) })).body.error.code, "invalid_challenge");
      const c2 = (await signIn("cal", "cal-password-1")).body.challenge;
      for (let i = 0; i < 5; i++) await call(null, "POST", "/api/auth/login/2fa", { challenge: c2, code: wrong });
      const c3 = (await signIn("cal", "cal-password-1")).body.challenge;
      const blocked = await call(null, "POST", "/api/auth/login/2fa", { challenge: c3, code: codeAt(secret, 1) });
      assert.equal(blocked.status, 429, "the right code is refused while the account is blocked");
      assert.equal(blocked.body.error.code, "too_many_attempts");
    });

    test("recovery codes work once each and can be replaced with a current code", async () => {
      const token = (await signIn("dee", "dee-password-1")).body.token;
      const { secret, codes } = await enrol(token, "dee-password-1");
      const c1 = (await signIn("dee", "dee-password-1")).body.challenge;
      const used = await call(null, "POST", "/api/auth/login/2fa", { challenge: c1, recoveryCode: codes[0]!.toUpperCase(), returnToken: true });
      assert.equal(used.status, 200);
      const c2 = (await signIn("dee", "dee-password-1")).body.challenge;
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c2, recoveryCode: codes[0] })).body.error.code, "wrong_code");
      assert.equal((await call(used.body.token, "GET", "/api/auth/account")).body.account.twoFactor.recoveryCodesLeft, 9);
      const fresh = await call(used.body.token, "POST", "/api/auth/2fa/recovery-codes", { code: codeAt(secret, 0) });
      assert.equal(fresh.status, 200);
      assert.equal(fresh.body.recoveryCodes.length, 10);
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c2, recoveryCode: codes[1] })).body.error.code, "wrong_code", "old codes are gone");
      assert.equal((await call(null, "POST", "/api/auth/login/2fa", { challenge: c2, recoveryCode: fresh.body.recoveryCodes[0] })).status, 200);
      // Turning it off needs the password and a code.
      assert.equal((await call(used.body.token, "POST", "/api/auth/2fa/disable", { password: "wrong-password", code: codeAt(secret, 1) })).body.error.code, "wrong_password");
      assert.equal((await call(used.body.token, "POST", "/api/auth/2fa/disable", { password: "dee-password-1", code: codeAt(secret, 1) })).status, 200);
      assert.equal((await signIn("dee", "dee-password-1")).body.twoFactorRequired, undefined);
    });

    test("an enforced policy restricts a password session to enrolment; turning it off is refused; administrators reset", async () => {
      assert.equal((await setPolicy({ twoFactor: "everyone" })).status, 200);
      const s = await signIn("eve", "eve-password-1");
      assert.equal(s.body.twoFactorSetupRequired, true);
      const me = await call(s.body.token, "GET", "/api/auth/me");
      assert.equal(me.body.twoFactorSetupRequired, true);
      const blocked = await call(s.body.token, "GET", "/api/schema");
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.error.code, "two_factor_setup_required");
      // The restricted session enrols without the password again.
      const { secret } = await enrol(s.body.token, null);
      assert.equal((await call(s.body.token, "GET", "/api/schema")).status, 200, "lifted at once");
      assert.equal((await call(s.body.token, "GET", "/api/auth/account")).body.account.twoFactor.required, true);
      const off = await call(s.body.token, "POST", "/api/auth/2fa/disable", { password: "eve-password-1", code: codeAt(secret, 1) });
      assert.equal(off.status, 403);
      assert.equal(off.body.error.code, "two_factor_required");
      // API keys keep working: scripts cannot answer a code prompt.
      const key = await call(s.body.token, "POST", "/api/auth/api-keys", { name: "script" });
      assert.equal((await call(key.body.token, "GET", "/api/auth/me")).status, 200);
      // Administrator reset: secret, codes and sessions go; the next sign-in enrols again.
      assert.equal((await call(tokens.ann!, "DELETE", `/api/admin/users/${ids.eve}/2fa`)).status, 403);
      const reset = await call(tokens.root!, "DELETE", `/api/admin/users/${ids.eve}/2fa`);
      assert.equal(reset.status, 200);
      assert.ok(reset.body.sessionsRevoked >= 1);
      assert.equal((await call(s.body.token, "GET", "/api/auth/me")).status, 401);
      const again = await signIn("eve", "eve-password-1");
      assert.equal(again.body.twoFactorSetupRequired, true);
      // A session restricted to enrolment skips the password at enrolment, so it works for minutes only.
      assert.equal((await call(again.body.token, "GET", "/api/auth/me")).status, 200);
      await db.pool.query("UPDATE sessions SET created_at = now() - interval '31 minutes' WHERE user_id = $1 AND two_factor_setup", [ids.eve]);
      assert.equal((await call(again.body.token, "GET", "/api/auth/me")).status, 401);
      assert.equal((await setPolicy({ twoFactor: "optional" })).status, 200);
    });

    test("the policy is changed only through its route and checked as a whole", async () => {
      const generic = await call(tokens.root!, "PATCH", "/api/settings", { "auth.ssoRequired": true });
      assert.equal(generic.status, 400);
      assert.equal((await call(tokens.ann!, "PUT", "/api/admin/auth/policy", { twoFactor: "everyone" })).status, 403);
      assert.equal((await setPolicy({ sessionDays: 0 })).status, 400);
      const noProvider = await setPolicy({ ssoRequired: true, breakGlass: ["root"] });
      assert.equal(noProvider.status, 409);
      assert.equal(noProvider.body.error.code, "no_provider");
    });

    let browser = "";
    /** Starts a provider sign-in, follows the provider, and returns the callback request's parts. */
    const startSso = async (key: string, next = "/projects") => {
      const start = await app.inject({ method: "GET", url: `/api/auth/oidc/${key}/start?next=${encodeURIComponent(next)}`, headers: browser ? { cookie: `coreline_oidc=${browser}` } : {} });
      assert.equal(start.statusCode, 303, start.body);
      const cookie = /coreline_oidc=([^;]+)/.exec(String(start.headers["set-cookie"]))?.[1];
      assert.ok(cookie);
      browser = cookie;
      const location = new URL(String(start.headers.location));
      return { location, callback: await fake.authorize(location.toString()) };
    };
    const finish = (callback: URL, cookie = browser) =>
      app.inject({ method: "GET", url: `/api/auth/oidc/callback${callback.search}`, headers: cookie ? { cookie: `coreline_oidc=${cookie}`, "user-agent": "browser/1" } : {} });
    const sessionFrom = (res: { headers: Record<string, unknown> }) => /coreline_session=(cts_[^;]+)/.exec(String(res.headers["set-cookie"]))?.[1];
    const ssoError = (res: { statusCode: number; headers: Record<string, unknown> }) => {
      assert.equal(res.statusCode, 303);
      return new URL(String(res.headers.location), "https://x").searchParams.get("sso_error");
    };

    test("administrators add a provider; the secret is write-only and never journaled", async () => {
      const created = await call(tokens.root!, "POST", "/api/admin/auth/providers", {
        key: "studio",
        name: "Studio SSO",
        issuer: fake.issuer,
        clientId: fake.clientId,
        clientSecret: fake.clientSecret,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.provider.hasSecret, true);
      assert.equal(created.body.provider.newUserAdmin, false);
      assert.equal(created.body.provider.jit, false);
      const list = await call(tokens.root!, "GET", "/api/admin/auth/providers");
      assert.equal(list.body.redirectUri, "https://coreline.studio.test/api/auth/oidc/callback");
      assert.ok(!JSON.stringify(list.body).includes(fake.clientSecret));
      assert.equal((await call(tokens.ann!, "GET", "/api/admin/auth/providers")).status, 403);
      assert.equal((await call(tokens.root!, "POST", "/api/admin/auth/providers", { key: "bad", name: "x", issuer: "http://evil.example.com", clientId: "x" })).status, 400);
      const check = await call(tokens.root!, "POST", "/api/admin/auth/providers/studio/check");
      assert.equal(check.body.ok, true);
      assert.equal(check.body.pkce, true);
      const pub = await call(null, "GET", "/api/auth/providers");
      assert.deepEqual(pub.body, { providers: [{ key: "studio", name: "Studio SSO" }], ssoRequired: false });
      const stored = (await db.pool.query("SELECT client_secret FROM identity_providers WHERE key = 'studio'")).rows[0].client_secret as Buffer;
      assert.ok(!stored.toString("latin1").includes(fake.clientSecret), "sealed at rest");
    });

    test("a provider sign-in uses state, nonce and PKCE (S256) and links an account by verified email", async () => {
      fake.person = { sub: "sub-ann", email: "ANN@studio.test", email_verified: true, name: "Ann" };
      const { location, callback } = await startSso("studio", "/projects/7");
      assert.equal(location.origin, fake.issuer);
      for (const k of ["state", "nonce", "code_challenge"]) assert.match(location.searchParams.get(k)!, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      assert.equal(location.searchParams.get("redirect_uri"), "https://coreline.studio.test/api/auth/oidc/callback");
      assert.equal(location.searchParams.get("scope"), "openid email profile");
      const res = await finish(callback);
      assert.equal(res.statusCode, 303, res.body);
      assert.equal(res.headers.location, "/projects/7");
      const token = sessionFrom(res)!;
      const me = await call(token, "GET", "/api/auth/me");
      assert.equal(me.body.user.login, "ann");
      // A provider proved the person: ann's second factor is the provider's business.
      const account = (await call(token, "GET", "/api/auth/account")).body.account;
      assert.equal(account.sessions.find((s: { current: boolean }) => s.current).method, "sso");
      assert.equal(account.identities[0].provider, "studio");
      assert.equal(account.identities[0].subject, "sub-ann");
      // The PKCE verifier went to the token endpoint (the fake checks it against the challenge).
      assert.ok(fake.tokenRequests.at(-1)!.get("code_verifier"));
      // The same callback again (same state and code): refused.
      assert.equal(ssoError(await finish(callback)), "invalid_state");
    });

    test("a callback from another browser, a forged state, a provider error or a bad token are refused", async () => {
      fake.person = { sub: "sub-ann", email: "ann@studio.test", email_verified: true };
      const a = await startSso("studio");
      assert.equal(ssoError(await finish(a.callback, "x".repeat(43))), "invalid_state", "another browser's cookie");
      const b = await startSso("studio");
      assert.equal(ssoError(await finish(b.callback, "")), "invalid_state", "no cookie");
      const forged = new URL(b.callback);
      forged.searchParams.set("state", "forged-state");
      assert.equal(ssoError(await finish(forged)), "invalid_state");
      const c = await startSso("studio");
      const denied = new URL(c.callback);
      denied.searchParams.delete("code");
      denied.searchParams.set("error", "access_denied");
      assert.equal(ssoError(await finish(denied)), "provider_denied");
      const tampered: Array<[string, (claims: Record<string, unknown>) => ReturnType<NonNullable<FakeOidcProvider["tamper"]>>]> = [
        ["issuer", (claims) => ({ claims: { ...claims, iss: "https://other.example.com" } })],
        ["audience", (claims) => ({ claims: { ...claims, aud: "other-client" } })],
        ["nonce", (claims) => ({ claims: { ...claims, nonce: "replayed-nonce" } })],
        ["expiry", (claims) => ({ claims: { ...claims, exp: 1000 } })],
        ["signature", (claims) => ({ claims, key: newKey("RS256", fake.keys[0]!.kid) })],
        ["alg none", (claims) => ({ claims, key: null })],
      ];
      for (const [what, fn] of tampered) {
        fake.tamper = fn;
        const t = await startSso("studio");
        assert.equal(ssoError(await finish(t.callback)), "invalid_token", what);
      }
      fake.tamper = null;
    });

    test("key rotation at the provider: the next sign-in verifies with the new key", async () => {
      fake.person = { sub: "sub-ann", email: "ann@studio.test", email_verified: true };
      fake.rotate(true);
      const { callback } = await startSso("studio");
      const res = await finish(callback);
      assert.ok(sessionFrom(res), String(res.headers.location));
    });

    test("no account: unverified email links nothing; JIT provisions with groups, domains and no admin by default", async () => {
      fake.person = { sub: "sub-bob", email: "bob@studio.test", email_verified: false };
      assert.equal(ssoError(await finish((await startSso("studio")).callback)), "no_account", "an unverified email links nothing");
      fake.person = { sub: "sub-new", email: "new.person@studio.test", email_verified: true, name: "New Person", preferred_username: "ann" };
      assert.equal(ssoError(await finish((await startSso("studio")).callback)), "no_account", "JIT is off");
      assert.equal((await call(tokens.root!, "PATCH", "/api/admin/auth/providers/studio", { jit: true, newUserGroups: ["artists"], allowedDomains: ["studio.test"] })).status, 200);
      const res = await finish((await startSso("studio")).callback);
      const token = sessionFrom(res)!;
      assert.ok(token, String(res.headers.location));
      const me = (await call(token, "GET", "/api/auth/me")).body.user;
      assert.equal(me.login, "ann-2", "the login claim was taken, so a suffix is added");
      assert.equal(me.name, "New Person");
      assert.equal(me.isAdmin, false);
      const groups = (await db.pool.query("SELECT g.key FROM group_members m JOIN groups g ON g.id = m.group_id WHERE m.user_id = $1", [me.id])).rows;
      assert.deepEqual(groups, [{ key: "artists" }]);
      assert.equal((await db.pool.query("SELECT password_hash FROM users WHERE id = $1", [me.id])).rows[0].password_hash, null);
      // The same subject again signs in the same account.
      const again = await finish((await startSso("studio")).callback);
      assert.equal((await call(sessionFrom(again)!, "GET", "/api/auth/me")).body.user.id, me.id);
      fake.person = { sub: "sub-out", email: "someone@gmail.test", email_verified: true };
      assert.equal(ssoError(await finish((await startSso("studio")).callback)), "domain_not_allowed");
      // Nor is an existing account linked by an email outside the allowed domains.
      await auth.createUser({ login: "hal", name: "Hal", email: "hal@gmail.test" });
      fake.person = { sub: "sub-hal", email: "hal@gmail.test", email_verified: true };
      assert.equal(ssoError(await finish((await startSso("studio")).callback)), "domain_not_allowed");
      assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM user_identities WHERE subject = 'sub-hal'")).rows[0].n, 0);
    });

    test("administrators link and unlink identities by subject; a deactivated account cannot sign in", async () => {
      fake.person = { sub: "sub-gus-corp", email: "gus.other@elsewhere.test", email_verified: false };
      assert.equal((await call(tokens.root!, "POST", `/api/admin/users/${ids.gus}/identities`, { provider: "studio", subject: "sub-gus-corp" })).status, 201);
      assert.equal((await call(tokens.root!, "POST", `/api/admin/users/${ids.bob}/identities`, { provider: "studio", subject: "sub-gus-corp" })).status, 409);
      const res = await finish((await startSso("studio")).callback);
      assert.equal((await call(sessionFrom(res)!, "GET", "/api/auth/me")).body.user.login, "gus");
      await call(tokens.root!, "PATCH", `/api/admin/users/${ids.gus}`, { active: false });
      assert.equal(ssoError(await finish((await startSso("studio")).callback)), "account_inactive");
      await call(tokens.root!, "PATCH", `/api/admin/users/${ids.gus}`, { active: true });
      const identity = (await call(tokens.root!, "GET", `/api/admin/users/${ids.gus}/account`)).body.account.identities[0];
      assert.equal((await call(tokens.root!, "DELETE", `/api/admin/users/${ids.gus}/identities/${identity.id}`)).status, 200);
      assert.equal(ssoError(await finish((await startSso("studio")).callback)), "no_account");
    });

    test("SSO required blocks password sign-in except break-glass logins; clients and API keys are unaffected", async () => {
      const noAdmin = await setPolicy({ ssoRequired: true, breakGlass: ["bob"] });
      assert.equal(noAdmin.status, 409);
      assert.equal(noAdmin.body.error.code, "no_break_glass");
      const ok = await setPolicy({ ssoRequired: true, breakGlass: ["root"] });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual(ok.body.policy, { ssoRequired: true, breakGlass: ["root"], twoFactor: "optional", sessionDays: 30 });
      // A break-glass login with a wrong password answers the same, so the answers do not tell break-glass logins apart.
      for (const [login, pw] of [["bob", "bob-password-1"], ["bob", "wrong-password"], ["nobody", "whatever-pw"], ["root", "wrong-password"]]) {
        const r = await signIn(login!, pw!);
        assert.equal(r.status, 403, login);
        assert.equal(r.body.error.code, "sso_required");
      }
      assert.match((await signIn("root", "root-password-1")).body.token, /^cts_/);
      assert.equal((await call(null, "GET", "/api/auth/providers")).body.ssoRequired, true);
      // The break-glass account cannot be deactivated, demoted or renamed away while SSO is required.
      // Another administrator exists, so only the break-glass rule refuses these.
      const ops = await auth.createUser({ login: "ops", name: "Ops", isAdmin: true });
      const opsKey = (await auth.createApiKey(ops.id, "test")).token;
      for (const change of [{ active: false }, { isAdmin: false }, { login: "root2" }]) {
        const r = await call(opsKey, "PATCH", `/api/admin/users/${ids.root}`, change);
        assert.equal(r.status, 403, `${JSON.stringify(change)} ${JSON.stringify(r.body)}`);
        assert.match(r.body.error.message, /break-glass/);
      }
      // The last enabled provider cannot be switched off or removed while SSO is required.
      assert.equal((await call(tokens.root!, "PATCH", "/api/admin/auth/providers/studio", { enabled: false })).body.error.code, "sso_required");
      assert.equal((await call(tokens.root!, "DELETE", "/api/admin/auth/providers/studio")).body.error.code, "sso_required");
      // A client account still signs in with its password.
      const client = await auth.createUser({ login: "client1", name: "Client", password: "client-password-1", kind: "client" });
      assert.ok(client.id);
      assert.match((await signIn("client1", "client-password-1")).body.token, /^cts_/);
      // Sessions that exist keep working (the policy applies at the next sign-in), and so do API keys.
      assert.equal((await call(tokens.bob!, "GET", "/api/auth/me")).status, 200);
      assert.equal((await setPolicy({ ssoRequired: false })).status, 200);
    });

    test("no answer and no journal event holds a secret", async () => {
      const events = JSON.stringify((await db.pool.query("SELECT changes FROM events WHERE entity_type IN ('_user', '_identity_provider', '_settings')")).rows);
      for (const s of [...secrets, fake.clientSecret]) assert.ok(!events.includes(s), "secret in the journal");
      assert.match(events, /"clientSecret":"set"/);
      assert.match(events, /"twoFactor":"enabled"/);
      for (const url of ["/api/admin/users", `/api/admin/users/${ids.ann}/account`, "/api/admin/auth/providers", "/api/auth/account", "/api/settings"]) {
        const body = JSON.stringify((await call(tokens.root!, "GET", url)).body);
        for (const s of [...secrets, fake.clientSecret]) assert.ok(!body.includes(s), url);
        assert.doesNotMatch(body, /totp_secret|totp_pending|client_secret/, url);
      }
      // TOTP secrets are sealed at rest.
      const raw = (await db.pool.query("SELECT totp_secret FROM users WHERE totp_secret IS NOT NULL")).rows.map((r) => (r.totp_secret as Buffer).toString("latin1")).join();
      for (const s of secrets) assert.ok(!raw.includes(s));
    });
  });
});
