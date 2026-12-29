// Deck's provider sign-in in the system browser (ADR-0117) against a real server and the fake OIDC provider: the
// loopback code becomes Deck's API key, a refused sign-in ends the wait with the reason, a stray request to the
// listener is ignored, and the wait can be cancelled or time out.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../../server/src/app.ts";
import { AuthService } from "../../server/src/auth/auth.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { createTestDb, skipWithoutDb } from "../../server/src/db/testing.ts";
import { MetaService } from "../../server/src/meta/meta.ts";
import { FakeOidcProvider } from "../../server/src/auth/testing-oidc.ts";
import { ApiError, openProviderSession, providerSignIn, signInProviders, SIGN_IN_CANCELLED, SIGN_IN_TIMEOUT, whoami } from "./account.js";

test("no providers from a server that cannot be reached", async () => {
  assert.deepEqual(await signInProviders("http://127.0.0.1:9"), []);
  assert.deepEqual(await signInProviders("not a url"), []);
});

test("a provider sign-in can be cancelled or time out while the browser is open", async () => {
  const wait = new AbortController();
  /** @type {string[]} */
  const opened = [];
  const cancelled = providerSignIn("http://127.0.0.1:9", "studio", { openUrl: (url) => void opened.push(url), signal: wait.signal });
  setTimeout(() => wait.abort(), 50);
  await assert.rejects(cancelled, (e) => e instanceof ApiError && e.code === SIGN_IN_CANCELLED);
  const url = new URL(opened[0] ?? "");
  assert.equal(url.pathname, "/api/auth/handoff/authorize");
  assert.equal(url.searchParams.get("client"), "deck");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.match(url.searchParams.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  await assert.rejects(
    providerSignIn("http://127.0.0.1:9", "studio", { openUrl: () => {}, timeoutMs: 50 }),
    (e) => e instanceof ApiError && e.code === SIGN_IN_TIMEOUT,
  );
});

describe("Deck provider sign-in", { skip: skipWithoutDb }, () => {
  /** @type {import("../../server/src/db/testing.ts").TestDb} */
  let db;
  /** @type {import("fastify").FastifyInstance} */
  let app;
  /** @type {FakeOidcProvider} */
  let fake;
  let server = "";

  /**
   * Plays the system browser: follows redirects, keeping the sign-in cookie, until the server's result page.
   * @param {string} url
   * @param {(location: URL) => Promise<void>} [beforeLoopback] runs just before the browser reaches the listener
   */
  const browse = async (url, beforeLoopback) => {
    let cookie = "";
    let next = url;
    for (let i = 0; i < 10; i++) {
      const to = new URL(next);
      if (to.hostname === "127.0.0.1" && to.pathname === "/callback" && beforeLoopback) await beforeLoopback(to);
      const res = await fetch(next, { redirect: "manual", headers: cookie ? { cookie } : {} });
      const set = /coreline_oidc=([^;]+)/.exec(res.headers.get("set-cookie") ?? "");
      if (set) cookie = `coreline_oidc=${set[1]}`;
      const location = res.headers.get("location");
      if (!location) throw new Error(`stopped at ${next} with ${res.status}`);
      const after = new URL(location, next);
      if (after.pathname === "/app-signed-in") return after;
      next = after.toString();
    }
    throw new Error("too many redirects");
  };

  before(async () => {
    db = await createTestDb();
    fake = await new FakeOidcProvider().start();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password-1", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", email: "ann@studio.test" });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, sessionSecret: "deck-sso-test-secret" } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    server = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (app.server.address()).port}`;
    const admin = /** @type {{ token: string }} */ (
      await (await fetch(`${server}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login: "admin", password: "admin-password-1", returnToken: true }) })).json()
    );
    const created = await fetch(`${server}/api/admin/auth/providers`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ key: "studio", name: "Studio SSO", issuer: fake.issuer, clientId: fake.clientId, clientSecret: fake.clientSecret }),
    });
    assert.equal(created.status, 201);
  });
  after(async () => {
    await app.close();
    await fake.stop();
    await db.drop();
  });

  test("the server's providers become buttons; the browser sign-in becomes Deck's API key", async () => {
    assert.deepEqual(await signInProviders(server), [{ key: "studio", name: "Studio SSO" }]);
    /** @type {Promise<URL> | null} */
    let landed = null;
    const session = await providerSignIn(server, "studio", {
      hostName: "workstation-12",
      // A stray request with another state reaches the listener first: ignored, the sign-in goes on.
      openUrl: (url) => {
        landed = browse(url, async (loopback) => {
          const stray = new URL(loopback);
          stray.searchParams.set("state", "someone-else");
          assert.equal((await fetch(stray)).status, 404);
        });
      },
    });
    assert.equal(session.user.login, "ann");
    const page = await /** @type {Promise<URL>} */ (/** @type {unknown} */ (landed));
    assert.equal(page.searchParams.get("app"), "deck");
    assert.equal(page.searchParams.get("error"), null);
    const opened = await openProviderSession(server, session, null);
    assert.match(opened.apiKey, /^ctk_/);
    assert.equal((await whoami(server, opened.apiKey)).user.login, "ann");
    // The short-lived session is closed once the key exists, as after a password sign-in.
    const me = await fetch(`${server}/api/auth/me`, { headers: { authorization: `Bearer ${session.token}` } });
    assert.equal(me.status, 401);
    const keys = /** @type {{ keys?: Array<{ name: string }> } | Array<{ name: string }>} */ (
      await (await fetch(`${server}/api/auth/api-keys`, { headers: { authorization: `Bearer ${opened.apiKey}` } })).json()
    );
    assert.match(JSON.stringify(keys), /"name":"desktop"/);
  });

  test("a refused provider sign-in ends the wait with the reason", async () => {
    const saved = fake.person;
    fake.person = { sub: "nobody-1", email: "nobody@elsewhere.test", email_verified: true };
    try {
      /** @type {Promise<URL> | null} */
      let landed = null;
      await assert.rejects(
        providerSignIn(server, "studio", { openUrl: (url) => void (landed = browse(url)) }),
        (e) => e instanceof ApiError && e.code === "no_account",
      );
      assert.equal((await /** @type {Promise<URL>} */ (/** @type {unknown} */ (landed))).searchParams.get("error"), "no_account");
    } finally {
      fake.person = saved;
    }
  });
});
