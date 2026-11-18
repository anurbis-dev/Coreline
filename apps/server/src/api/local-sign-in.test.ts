import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { isLocalRequest } from "./auth-routes.ts";

const local = (headers: Record<string, string>, remoteAddress = "127.0.0.1") => isLocalRequest({ headers, socket: { remoteAddress } });

test("only unrelayed requests from this machine to a local host count as local (ADR-0029)", () => {
  assert.equal(local({ host: "localhost:3000" }), true);
  assert.equal(local({ host: "127.0.0.1:3000", origin: "http://localhost:3000" }), true);
  assert.equal(local({ host: "[::1]:3000" }, "::1"), true);
  assert.equal(local({ host: "localhost:3000" }, "::ffff:127.0.0.1"), true);
  assert.equal(local({ host: "localhost:3000" }, "192.168.1.20"), false, "another device on the network");
  assert.equal(local({ host: "evil.example:3000" }), false, "a rebinding DNS name");
  assert.equal(local({ host: "192.168.1.5:3000" }), false, "the machine's network address");
  assert.equal(local({ host: "localhost:3000", origin: "https://evil.example" }), false, "a page on another site");
  assert.equal(local({ host: "localhost:3000", origin: "null" }), false);
  assert.equal(local({ host: "localhost:3000", "x-forwarded-for": "203.0.113.9" }), false, "relayed by a proxy");
  assert.equal(local({ host: "localhost:3000", forwarded: "for=203.0.113.9" }), false);
  assert.equal(local({}), false);
});

describe("local sign-in (ADR-0029)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let on: FastifyInstance;
  let off: FastifyInstance;

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "gone", name: "Gone", password: "gone-password-1" });
    await db.pool.query("UPDATE users SET active = false WHERE login = 'gone'");
    const api = { pool: db.pool, meta, auth, perms, secureCookies: false };
    on = buildApp({ checkDatabase: async () => {}, version: "test", api: { ...api, localSignIn: "admin" } });
    off = buildApp({ checkDatabase: async () => {}, version: "test", api });
  });
  after(async () => {
    await on.close();
    await off.close();
    await db.drop();
  });

  test("starts an ordinary session for the configured user, only for local requests", async () => {
    assert.deepEqual((await on.inject({ method: "GET", url: "/api/auth/local", headers: { host: "localhost:3000" } })).json(), { login: "admin" });
    const res = await on.inject({ method: "POST", url: "/api/auth/local", headers: { host: "localhost:3000" }, payload: { returnToken: true } });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["set-cookie"]), /coreline_session=cts_/);
    const token = res.json().token as string;
    const me = await on.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
    assert.equal(me.json().user.login, "admin");

    const remote = { host: "localhost:3000" };
    assert.deepEqual((await on.inject({ method: "GET", url: "/api/auth/local", headers: remote, remoteAddress: "192.168.1.20" })).json(), { login: null });
    assert.equal((await on.inject({ method: "POST", url: "/api/auth/local", headers: remote, remoteAddress: "192.168.1.20" })).statusCode, 404);
    assert.equal((await on.inject({ method: "POST", url: "/api/auth/local", headers: { host: "evil.example" } })).statusCode, 404);
  });

  test("is off unless configured, and never signs in an inactive user", async () => {
    assert.deepEqual((await off.inject({ method: "GET", url: "/api/auth/local", headers: { host: "localhost:3000" } })).json(), { login: null });
    assert.equal((await off.inject({ method: "POST", url: "/api/auth/local", headers: { host: "localhost:3000" } })).statusCode, 404);
    const auth = new AuthService(db.pool);
    assert.equal(await auth.localSession("gone"), null);
    assert.equal(await auth.localSession("nobody"), null);
  });
});
