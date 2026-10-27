import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword } from "./password.ts";
import { AuthError, AuthService } from "./auth.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

test("password hashes verify and are salted", async () => {
  const a = await hashPassword("correct horse battery");
  const b = await hashPassword("correct horse battery");
  assert.notEqual(a, b);
  assert.match(a, /^scrypt\$32768\$8\$1\$/);
  assert.equal(await verifyPassword("correct horse battery", a), true);
  assert.equal(await verifyPassword("wrong horse battery", a), false);
  assert.equal(await verifyPassword("x", "garbage"), false);
});

describe("auth service", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let auth: AuthService;
  before(async () => {
    db = await createTestDb();
    auth = new AuthService(db.pool);
  });
  after(() => db.drop());

  test("users, login, sessions, logout", async () => {
    const u = await auth.createUser({ login: "Ann", name: "Ann", password: "long-enough-pw" });
    assert.equal(u.login, "ann");
    await assert.rejects(auth.createUser({ login: "ann", name: "Dup" }), /taken/);
    await assert.rejects(auth.createUser({ login: "bob", name: "Bob", password: "short" }), AuthError);
    await assert.rejects(auth.createUser({ login: "Bad Login", name: "x" }), AuthError);

    assert.equal(await auth.login("ann", "wrong-password"), null);
    assert.equal(await auth.login("nobody", "long-enough-pw"), null);
    const s = await auth.login("ANN", "long-enough-pw");
    assert.ok(s);
    assert.match(s.token, /^cts_/);
    const who = await auth.authenticate(s.token);
    assert.equal(who?.user.id, u.id);
    assert.equal(who?.via, "session");
    const stored = await db.pool.query("SELECT token_hash FROM sessions");
    assert.ok(!stored.rows[0].token_hash.toString("utf8").includes(s.token), "raw token is not stored");

    await auth.logout(s.token);
    assert.equal(await auth.authenticate(s.token), null);
    assert.equal(await auth.authenticate("cts_forged"), null);
    assert.equal(await auth.authenticate(""), null);
  });

  test("password change ends sessions; inactive users cannot log in", async () => {
    const u = await auth.createUser({ login: "cid", name: "Cid", password: "first-password" });
    const s = (await auth.login("cid", "first-password"))!;
    await auth.setPassword(u.id, "second-password");
    assert.equal(await auth.authenticate(s.token), null);
    assert.equal(await auth.login("cid", "first-password"), null);
    const s2 = (await auth.login("cid", "second-password"))!;
    await db.pool.query("UPDATE users SET active = false WHERE id = $1", [u.id]);
    assert.equal(await auth.authenticate(s2.token), null);
    assert.equal(await auth.login("cid", "second-password"), null);
  });

  test("API keys act as their user and can be revoked or expire", async () => {
    const u = await auth.createUser({ login: "dee", name: "Dee" });
    const k = await auth.createApiKey(u.id, "render farm");
    assert.match(k.token, /^ctk_/);
    assert.equal((await auth.authenticate(k.token))?.user.id, u.id);
    assert.equal((await auth.authenticate(k.token))?.via, "api_key");
    assert.equal((await auth.listApiKeys(u.id))[0]?.name, "render farm");
    assert.equal(await auth.revokeApiKey(u.id + 1000, k.id), false);
    assert.equal(await auth.revokeApiKey(u.id, k.id), true);
    assert.equal(await auth.authenticate(k.token), null);
    const old = await auth.createApiKey(u.id, "old", "2020-01-01T00:00:00Z");
    assert.equal(await auth.authenticate(old.token), null);
  });
});
