// Account management (ADR-0054): the account page's fields, password actions, the forced password change, sessions,
// the journal (never a password or hash), and the migration on a populated database.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService, temporaryPassword, USER_EVENT } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "./schema-cache.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { migrate, MIGRATIONS_DIR } from "../db/migrate.ts";
import { hashPassword } from "../auth/password.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { userDiff } from "./auth-routes.ts";

test("temporary passwords are four groups of four unambiguous characters", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const p = temporaryPassword();
    assert.match(p, /^[a-hjkmnp-z2-9]{4}(-[a-hjkmnp-z2-9]{4}){3}$/);
    seen.add(p);
  }
  assert.equal(seen.size, 50);
});

test("the journal diff of an account names only what changed", () => {
  const u = { id: 1, login: "ann", name: "Ann", email: null, isAdmin: false, active: true, person: null, mustChangePassword: false, kind: "studio" as const, language: null };
  assert.deepEqual(userDiff(u, { ...u, login: "anna", email: "a@b.c", person: { type: "person", id: 2 } }), {
    login: ["ann", "anna"],
    email: [null, "a@b.c"],
    person: [null, { type: "person", id: 2 }],
  });
  assert.deepEqual(userDiff(u, { ...u }), {});
});

describe("account management", { skip: skipWithoutDb }, () => {
  test("the migration adds password state and numbers existing sessions on a populated database", async () => {
    const db = await createTestDb({ migrate: false });
    const dir = await mkdtemp(join(tmpdir(), "coreline-migrations-"));
    try {
      for (const name of await readdir(MIGRATIONS_DIR)) if (name < "0020") await cp(join(MIGRATIONS_DIR, name), join(dir, name));
      const c = await db.pool.connect();
      try {
        await migrate(c, dir);
        const hash = await hashPassword("old-password-1");
        await c.query("INSERT INTO users (login, name, password_hash) VALUES ('old', 'Old', $1), ('nopass', 'No password', NULL)", [hash]);
        await c.query(
          `INSERT INTO sessions (token_hash, user_id, expires_at) SELECT decode(md5(login), 'hex'), id, now() + interval '1 day' FROM users`,
        );
        await migrate(c);
      } finally {
        c.release();
      }
      const users = (await db.pool.query("SELECT login, must_change_password, password_changed_at, last_sign_in_at FROM users ORDER BY login")).rows;
      assert.deepEqual(users, [
        { login: "nopass", must_change_password: false, password_changed_at: null, last_sign_in_at: null },
        { login: "old", must_change_password: false, password_changed_at: null, last_sign_in_at: null },
      ]);
      const sessions = (await db.pool.query("SELECT id, local, user_agent FROM sessions ORDER BY id")).rows;
      assert.equal(sessions.length, 2);
      assert.ok(sessions.every((s) => Number(s.id) > 0 && s.local === false && s.user_agent === null));
      // Old accounts still sign in, and the new session gets a number too.
      const auth = new AuthService(db.pool);
      const s = (await auth.login("old", "old-password-1"))!;
      assert.equal(s.passwordChangeRequired, false);
      const a = (await auth.authenticate(s.token))!;
      assert.ok(a.sessionId! > Number(sessions[1].id));
      const account = (await auth.account(a.user.id, a.sessionId))!;
      assert.deepEqual(account.password, { set: true, mustChange: false, changedAt: null, expiresAt: null });
      assert.ok(account.lastSignInAt);
      assert.equal(account.sessions.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await db.drop();
    }
  });

  describe("over HTTP", () => {
    let db: TestDb;
    let app: FastifyInstance;
    let auth: AuthService;
    const ids = { root: 0, ann: 0, bob: 0, local: 0 };
    const tokens: Record<string, string> = {};

    const call = async (token: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, json?: unknown, headers: Record<string, string> = {}) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...headers }, ...(json !== undefined ? { payload: json as object } : {}) });
      return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {}, headers: res.headers };
    };
    const signIn = async (login: string, password: string) =>
      (await app.inject({ method: "POST", url: "/api/auth/login", payload: { login, password, returnToken: true }, headers: { "user-agent": "test-agent/1.0" } })).json() as {
        token: string;
        passwordChangeRequired: boolean;
      };
    const userEvents = async (userId: number) =>
      (await db.pool.query("SELECT actor_id, op, changes FROM events WHERE entity_type = $1 AND entity_id = $2 ORDER BY seq", [USER_EVENT, userId])).rows;

    before(async () => {
      db = await createTestDb();
      const meta = new MetaService(db.pool);
      await meta.ensureBuiltins();
      auth = new AuthService(db.pool);
      const perms = new PermissionService(db.pool);
      ids.root = (await auth.createUser({ login: "root", name: "Root", password: "root-password", isAdmin: true })).id;
      ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
      ids.bob = (await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" })).id;
      ids.local = (await auth.createUser({ login: "dev", name: "Dev", password: "dev-password-1", isAdmin: true })).id;
      app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, localSignIn: "dev" } });
      for (const [who, pw] of [["root", "root-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await signIn(who, pw)).token;
    });
    after(async () => {
      await app.close();
      await db.drop();
    });

    test("administrators see account fields, never a hash; others are refused", async () => {
      const list = await call(tokens.root!, "GET", "/api/admin/users");
      assert.equal(list.status, 200);
      const ann = list.body.users.find((u: { login: string }) => u.login === "ann");
      assert.equal(ann.password.set, true);
      assert.equal(ann.password.mustChange, false);
      assert.ok(ann.password.changedAt);
      assert.ok(ann.createdAt);
      assert.ok(ann.lastSignInAt);
      assert.equal(ann.sessions, 1);
      assert.equal(ann.apiKeys, 0);
      assert.doesNotMatch(JSON.stringify(list.body), /scrypt|password_hash|token_hash/);

      const account = await call(tokens.root!, "GET", `/api/admin/users/${ids.ann}/account`);
      assert.equal(account.status, 200);
      assert.equal(account.body.account.sessions.length, 1);
      assert.equal(account.body.account.sessions[0].userAgent, "test-agent/1.0");
      assert.equal(account.body.account.sessions[0].current, false);
      assert.doesNotMatch(JSON.stringify(account.body), /scrypt|token_hash/);

      for (const [method, url] of [
        ["GET", "/api/admin/users"],
        ["GET", `/api/admin/users/${ids.bob}/account`],
        ["PUT", `/api/admin/users/${ids.bob}/password`],
        ["POST", `/api/admin/users/${ids.bob}/password/reset`],
        ["POST", `/api/admin/users/${ids.bob}/password/require-change`],
        ["DELETE", `/api/admin/users/${ids.bob}/sessions`],
      ] as const) {
        const body = method === "PUT" ? { password: "long-enough-password" } : method === "POST" ? {} : undefined;
        assert.equal((await call(tokens.ann!, method, url, body)).status, 403, `${method} ${url}`);
      }
    });

    test("a user picks their own interface language; it is journaled and follows the account (ADR-0115)", async () => {
      assert.equal((await call(tokens.bob!, "GET", "/api/auth/me")).body.user.language, null);
      const set = await call(tokens.bob!, "PUT", "/api/auth/language", { language: "ru" });
      assert.equal(set.status, 200);
      assert.equal(set.body.user.language, "ru");
      assert.equal((await call(tokens.bob!, "GET", "/api/auth/me")).body.user.language, "ru");
      // A language the client has no translation for, or a malformed body, is refused.
      assert.equal((await call(tokens.bob!, "PUT", "/api/auth/language", { language: "de" })).status, 400);
      assert.equal((await call(tokens.bob!, "PUT", "/api/auth/language", {})).status, 400);
      // The same value again writes nothing; null goes back to the browser's language.
      await call(tokens.bob!, "PUT", "/api/auth/language", { language: "ru" });
      assert.equal((await call(tokens.bob!, "PUT", "/api/auth/language", { language: null })).body.user.language, null);
      const events = (await userEvents(ids.bob)).filter((e) => "language" in e.changes);
      assert.deepEqual(
        events.map((e) => [Number(e.actor_id), e.changes.language]),
        [
          [ids.bob, [null, "ru"]],
          [ids.bob, ["ru", null]],
        ],
      );
    });

    test("login, name and email are editable and validated; renames are journaled", async () => {
      assert.equal((await call(tokens.root!, "PATCH", `/api/admin/users/${ids.bob}`, { login: "Bad Login" })).status, 400);
      assert.equal((await call(tokens.root!, "PATCH", `/api/admin/users/${ids.bob}`, { login: "ann" })).status, 400);
      assert.equal((await call(tokens.root!, "PATCH", `/api/admin/users/${ids.bob}`, { email: "not-an-email" })).status, 400);
      const r = await call(tokens.root!, "PATCH", `/api/admin/users/${ids.bob}`, { login: "Robert", email: "bob@example.com" });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.user.login, "robert");
      assert.equal(r.body.user.email, "bob@example.com");
      const last = (await userEvents(ids.bob)).at(-1)!;
      assert.equal(Number(last.actor_id), ids.root);
      assert.deepEqual(last.changes, { login: ["bob", "robert"], email: [null, "bob@example.com"] });
      // The account local sign-in names keeps its login (ADR-0029).
      const local = await call(tokens.root!, "PATCH", `/api/admin/users/${ids.local}`, { login: "someone" });
      assert.equal(local.status, 400);
      assert.match(local.body.error.message, /LOCAL_SIGN_IN/);
      assert.equal((await call(tokens.root!, "PATCH", `/api/admin/users/${ids.bob}`, { login: "bob" })).status, 200);
    });

    test("setting a password follows the rule, ends the user's sessions, and journals no secret", async () => {
      const second = (await signIn("bob", "bob-password-1")).token;
      assert.equal((await call(tokens.root!, "PUT", `/api/admin/users/${ids.bob}/password`, { password: "short" })).status, 400);
      // A password equal to the login is refused even when long enough.
      await db.pool.query("UPDATE users SET login = 'longlogin1' WHERE id = $1", [ids.bob]);
      const same = await call(tokens.root!, "PUT", `/api/admin/users/${ids.bob}/password`, { password: "LongLogin1" });
      assert.equal(same.status, 400);
      assert.match(same.body.error.message, /login/);
      await db.pool.query("UPDATE users SET login = 'bob' WHERE id = $1", [ids.bob]);
      assert.ok(await auth.authenticate(second), "a refused password changes nothing");

      const set = await call(tokens.root!, "PUT", `/api/admin/users/${ids.bob}/password`, { password: "bob-password-2" });
      assert.equal(set.status, 200);
      assert.equal(set.body.sessionsRevoked, 2);
      assert.equal(await auth.authenticate(second), null);
      assert.equal(await auth.authenticate(tokens.bob!), null);
      tokens.bob = (await signIn("bob", "bob-password-2")).token;
      // Keeping sessions is a choice.
      const kept = await call(tokens.root!, "PUT", `/api/admin/users/${ids.bob}/password`, { password: "bob-password-3", revokeSessions: false });
      assert.equal(kept.body.sessionsRevoked, 0);
      assert.ok(await auth.authenticate(tokens.bob!));
      const events = await userEvents(ids.bob);
      assert.ok(events.some((e) => e.changes.password === "set"));
      assert.doesNotMatch(JSON.stringify(events), /bob-password|scrypt/);
    });

    test("a reset shows a one-time password once; the user must change it and gets only that until then", async () => {
      const key = await auth.createApiKey(ids.ann, "farm");
      const reset = await call(tokens.root!, "POST", `/api/admin/users/${ids.ann}/password/reset`, {});
      assert.equal(reset.status, 200);
      assert.equal(reset.headers["cache-control"], "no-store");
      const temp = reset.body.temporaryPassword as string;
      assert.match(temp, /^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
      assert.equal(reset.body.sessionsRevoked, 1);
      assert.equal(await auth.authenticate(tokens.ann!), null);
      assert.doesNotMatch(JSON.stringify(await userEvents(ids.ann)), new RegExp(temp));
      assert.equal((await call(tokens.root!, "GET", `/api/admin/users/${ids.ann}/account`)).body.account.password.mustChange, true);

      const s = await signIn("ann", temp);
      assert.equal(s.passwordChangeRequired, true);
      const me = await call(s.token, "GET", "/api/auth/me");
      assert.equal(me.status, 200);
      assert.equal(me.body.passwordChangeRequired, true);
      assert.equal(me.body.user.mustChangePassword, true);
      const blocked = await call(s.token, "GET", "/api/schema");
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.error.code, "password_change_required");
      assert.equal((await call(s.token, "GET", "/api/auth/account")).status, 403);
      // API keys belong to scripts and Decks: they keep working.
      assert.equal((await call(key.token, "GET", "/api/schema")).status, 200);

      assert.equal((await call(s.token, "POST", "/api/auth/password", { currentPassword: "wrong-password", newPassword: "ann-password-9" })).body.error.code, "wrong_password");
      assert.equal((await call(s.token, "POST", "/api/auth/password", { currentPassword: temp, newPassword: temp })).status, 400);
      const changed = await call(s.token, "POST", "/api/auth/password", { currentPassword: temp, newPassword: "ann-password-9" });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert.equal((await call(s.token, "GET", "/api/schema")).status, 200, "the same session continues");
      assert.equal((await call(s.token, "GET", "/api/auth/me")).body.passwordChangeRequired, false);
      tokens.ann = s.token;
      const events = await userEvents(ids.ann);
      assert.deepEqual(events.at(-1)!.changes, { password: "changed", mustChangePassword: [true, false] });
      assert.equal(Number(events.at(-1)!.actor_id), ids.ann);
      assert.doesNotMatch(JSON.stringify(events), /ann-password|scrypt/);
    });

    test("a temporary password works for 72 hours, then sign-in and the change refuse it with a clear code", async () => {
      const carl = await auth.createUser({ login: "carl", name: "Carl", password: "carl-password-1" });
      const reset = await call(tokens.root!, "POST", `/api/admin/users/${carl.id}/password/reset`, {});
      const temp = reset.body.temporaryPassword as string;
      const shown = (await call(tokens.root!, "GET", `/api/admin/users/${carl.id}/account`)).body.account.password;
      const hours = (Date.parse(shown.expiresAt) - Date.now()) / 3_600_000;
      assert.ok(hours > 71.9 && hours <= 72, `expires in ${hours} hours`);
      assert.equal((await call(tokens.root!, "GET", "/api/admin/users")).body.users.find((u: { login: string }) => u.login === "carl").password.expiresAt, shown.expiresAt);

      const early = await signIn("carl", temp);
      assert.equal(early.passwordChangeRequired, true, "within 72 hours it signs in as usual");
      await db.pool.query("UPDATE users SET password_expires_at = now() - interval '1 second' WHERE id = $1", [carl.id]);
      const late = await app.inject({ method: "POST", url: "/api/auth/login", payload: { login: "carl", password: temp, returnToken: true } });
      assert.equal(late.statusCode, 403);
      assert.equal(late.json().error.code, "temporary_password_expired");
      assert.match(late.json().error.message, /administrator/);
      const wrong = await app.inject({ method: "POST", url: "/api/auth/login", payload: { login: "carl", password: "not-the-password" } });
      assert.equal(wrong.json().error.code, "unauthorized", "a wrong password learns nothing about expiry");
      // A session started in time cannot use the expired password to set a new one either.
      const change = await call(early.token, "POST", "/api/auth/password", { currentPassword: temp, newPassword: "carl-password-2" });
      assert.equal(change.status, 403);
      assert.equal(change.body.error.code, "temporary_password_expired");

      // A password an administrator sets, or one the person chose, does not expire.
      assert.equal((await call(tokens.root!, "PUT", `/api/admin/users/${carl.id}/password`, { password: "carl-password-3" })).status, 200);
      assert.equal((await call(tokens.root!, "GET", `/api/admin/users/${carl.id}/account`)).body.account.password.expiresAt, null);
      assert.ok(await auth.login("carl", "carl-password-3"));
    });

    test("require change flags without changing the password; local sign-in sessions are not forced", async () => {
      assert.equal((await call(tokens.root!, "POST", `/api/admin/users/${ids.bob}/password/require-change`, { required: true })).body.user.mustChangePassword, true);
      assert.equal((await call(tokens.bob!, "GET", "/api/schema")).body.error.code, "password_change_required", "existing sessions are forced too");
      assert.ok(await auth.login("bob", "bob-password-3"), "the password itself still works");
      assert.equal((await call(tokens.root!, "POST", `/api/admin/users/${ids.bob}/password/require-change`, { required: false })).body.user.mustChangePassword, false);
      assert.equal((await call(tokens.bob!, "GET", "/api/schema")).status, 200);

      const nopass = await auth.createUser({ login: "nopass", name: "No password" });
      assert.equal((await call(tokens.root!, "POST", `/api/admin/users/${nopass.id}/password/require-change`, {})).status, 400);

      await auth.requirePasswordChange(ids.local, true, ids.root);
      const local = await app.inject({ method: "POST", url: "/api/auth/local", headers: { host: "localhost:3000" }, payload: { returnToken: true } });
      assert.equal(local.json().passwordChangeRequired, false);
      assert.equal((await call(local.json().token, "GET", "/api/schema")).status, 200);
      const pw = await signIn("dev", "dev-password-1");
      assert.equal(pw.passwordChangeRequired, true, "a password sign-in of the same account is forced");
      await auth.requirePasswordChange(ids.local, false, ids.root);
    });

    test("sessions: listed with the current one marked, ended one by one or all but the current", async () => {
      const other = (await signIn("root", "root-password")).token;
      const mine = await call(tokens.root!, "GET", "/api/auth/account");
      const sessions = mine.body.account.sessions as Array<{ id: number; current: boolean }>;
      assert.equal(sessions.filter((s) => s.current).length, 1);
      const otherId = sessions.find((s) => !s.current)!.id;
      assert.equal((await call(tokens.ann!, "DELETE", `/api/auth/sessions/${otherId}`)).status, 404, "not someone else's");
      assert.equal((await call(tokens.root!, "DELETE", `/api/auth/sessions/${otherId}`)).status, 200);
      assert.equal(await auth.authenticate(other), null);

      // An administrator ending their own sessions from the admin page keeps the one they use.
      const third = (await signIn("root", "root-password")).token;
      const all = await call(tokens.root!, "DELETE", `/api/admin/users/${ids.root}/sessions`);
      assert.equal(all.body.revoked, 1);
      assert.equal(await auth.authenticate(third), null);
      assert.ok(await auth.authenticate(tokens.root!));
      // Setting one's own password from the admin page keeps the current session too.
      assert.equal((await call(tokens.root!, "PUT", `/api/admin/users/${ids.root}/password`, { password: "root-password", revokeSessions: true })).status, 200);
      assert.ok(await auth.authenticate(tokens.root!));

      const bobSession = (await auth.authenticate(tokens.bob!))!.sessionId!;
      const listed = (await call(tokens.root!, "GET", `/api/admin/users/${ids.bob}/account`)).body.account.sessions as Array<{ id: number }>;
      assert.ok(listed.some((x) => x.id === bobSession));
      assert.equal((await call(tokens.root!, "DELETE", `/api/admin/users/${ids.bob}/sessions/${bobSession}`)).status, 200);
      assert.equal(await auth.authenticate(tokens.bob!), null);
      tokens.bob = (await signIn("bob", "bob-password-3")).token;
    });

    test("API keys: an administrator revokes one; the owner sees it revoked", async () => {
      const key = await auth.createApiKey(ids.bob, "script");
      assert.equal((await call(tokens.root!, "DELETE", `/api/admin/users/${ids.ann}/api-keys/${key.id}`)).status, 404, "the key belongs to Bob");
      assert.equal((await call(tokens.root!, "DELETE", `/api/admin/users/${ids.bob}/api-keys/${key.id}`)).status, 200);
      assert.equal(await auth.authenticate(key.token), null);
      const keys = (await call(tokens.bob!, "GET", "/api/auth/api-keys")).body.keys as Array<{ id: number; revoked: boolean }>;
      assert.equal(keys.find((k) => k.id === key.id)!.revoked, true);
      const last = (await userEvents(ids.bob)).at(-1)!;
      assert.deepEqual(last.changes, { apiKeyRevoked: { id: key.id, name: "script" } });
    });

    test("an account without a password sets one without a current password; wrong guesses are limited", async () => {
      const nopass = await auth.createUser({ login: "fresh", name: "Fresh" });
      const key = await auth.createApiKey(nopass.id, "bootstrap");
      assert.equal((await call(key.token, "POST", "/api/auth/password", { newPassword: "fresh-password-1" })).status, 200);
      assert.ok(await auth.login("fresh", "fresh-password-1"));
      let last = 0;
      for (let i = 0; i < 11; i++) last = (await call(key.token, "POST", "/api/auth/password", { currentPassword: `guess-${i}`, newPassword: "fresh-password-2" })).status;
      assert.equal(last, 429);
    });

    test("an administrator changes their own password without the current one; others still need it", async () => {
      const changed = await call(tokens.root!, "POST", "/api/auth/password", { newPassword: "root-password-2", signOutOthers: false });
      assert.equal(changed.status, 200);
      assert.ok(await auth.login("root", "root-password-2"));
      assert.ok(await auth.authenticate(tokens.root!), "the session making the change stays");
      // A wrong current password from an administrator is ignored, not counted.
      assert.equal((await call(tokens.root!, "POST", "/api/auth/password", { currentPassword: "nonsense", newPassword: "root-password" })).status, 200);
      assert.ok(await auth.login("root", "root-password"));
      const last = (await userEvents(ids.root)).at(-1)!;
      assert.equal(last.changes.password, "changed");
      // Not an administrator: the current password is still required.
      assert.equal((await call(tokens.bob!, "POST", "/api/auth/password", { newPassword: "bob-password-9" })).body.error.code, "wrong_password");
    });

    test("an administrator cannot deactivate or demote themselves", async () => {
      assert.equal((await call(tokens.root!, "PATCH", `/api/admin/users/${ids.root}`, { active: false })).status, 400);
      assert.equal((await call(tokens.root!, "PATCH", `/api/admin/users/${ids.root}`, { isAdmin: false })).status, 400);
    });
  });

  test("realtime: administrators hear account changes; a session that must change its password is closed", async () => {
    const db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "root", name: "Root", password: "root-password", isAdmin: true });
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    const app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    const hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    const open = (token: string) =>
      new Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>> }>((resolve, reject) => {
        const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
        const messages: Array<Record<string, unknown>> = [];
        ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
        ws.once("open", () => resolve({ ws, messages }));
        ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      });
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 30));
      assert.ok(cond());
    };
    try {
      const root = await open((await auth.login("root", "root-password"))!.token);
      const annSocket = await open((await auth.login("ann", "ann-password-1"))!.token);
      let closed = 0;
      annSocket.ws.on("close", (code) => (closed = code));
      await auth.requirePasswordChange(ann.id, true, null);
      await until(() => root.messages.some((m) => m.t === "users"));
      assert.deepEqual(root.messages.find((m) => m.t === "users")!.ids, [ann.id]);
      assert.ok(!annSocket.messages.some((m) => m.t === "users"), "accounts are administrators' business");
      await until(() => closed === 4401);
      // A forced session cannot open a socket at all.
      await assert.rejects(open((await auth.login("ann", "ann-password-1"))!.token), /403/);
      root.ws.close();
    } finally {
      await hub.stop();
      await app.close();
      await db.drop();
    }
  });
});
