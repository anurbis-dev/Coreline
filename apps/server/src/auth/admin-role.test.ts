// The built-in Administrator role (ADR-0044): who is an administrator, and that one always remains.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "./auth.ts";
import { PermissionService } from "./permissions.ts";
import { migrate, MIGRATIONS_DIR } from "../db/migrate.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("built-in Administrator role", { skip: skipWithoutDb }, () => {
  test("the migration turns is_admin into role assignments on a populated database", async () => {
    const db = await createTestDb({ migrate: false });
    const dir = await mkdtemp(join(tmpdir(), "coreline-migrations-"));
    try {
      for (const name of await readdir(MIGRATIONS_DIR)) if (name < "0018") await cp(join(MIGRATIONS_DIR, name), join(dir, name));
      const c = await db.pool.connect();
      try {
        await migrate(c, dir);
        await c.query("INSERT INTO users (login, name, is_admin) VALUES ('boss', 'Boss', true), ('ann', 'Ann', false)");
        await c.query("INSERT INTO roles (key, name, rules) VALUES ('admin', 'Old admin role', '[]')");
        await migrate(c);
      } finally {
        c.release();
      }
      const auth = new AuthService(db.pool);
      const users = (await db.pool.query("SELECT id, login FROM users")).rows;
      const byLogin = (l: string) => Number(users.find((u) => u.login === l).id);
      assert.equal((await auth.getUser(byLogin("boss")))!.isAdmin, true);
      assert.equal((await auth.getUser(byLogin("ann")))!.isAdmin, false);
      const role = (await db.pool.query("SELECT name, rules, builtin FROM roles WHERE key = 'admin'")).rows[0];
      assert.deepEqual(role, { name: "Administrator", rules: [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }], builtin: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await db.drop();
    }
  });

  describe("over HTTP", () => {
    let db: TestDb;
    let app: FastifyInstance;
    let auth: AuthService;
    let perms: PermissionService;
    const tokens: Record<string, string> = {};
    const ids = { root: 0, ann: 0, bob: 0 };

    const call = async (who: string, method: "GET" | "POST" | "PUT" | "PATCH", url: string, json?: unknown) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
      return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
    };
    const isAdmin = async (id: number) => (await auth.getUser(id))!.isAdmin;

    before(async () => {
      db = await createTestDb();
      const meta = new MetaService(db.pool);
      await meta.ensureBuiltins();
      auth = new AuthService(db.pool);
      perms = new PermissionService(db.pool);
      ids.root = (await auth.createUser({ login: "root", name: "Root", password: "root-password", isAdmin: true })).id;
      ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
      ids.bob = (await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" })).id;
      app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
      for (const [who, pw] of [["root", "root-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    });
    after(async () => {
      await app.close();
      await db.drop();
    });

    test("createUser with isAdmin assigns the role; the role is listed as built-in and cannot be changed", async () => {
      assert.equal(await isAdmin(ids.root), true);
      const roles = await call("root", "GET", "/api/admin/roles");
      assert.equal(roles.body.roles[0].key, "admin");
      assert.equal(roles.body.roles[0].builtin, true);
      assert.deepEqual(roles.body.assignments, [{ role: "admin", userId: ids.root, group: null, projectId: null }]);
      const edit = await call("root", "PUT", "/api/admin/roles/admin", { name: "Boss", rules: [] });
      assert.equal(edit.status, 403);
      assert.match(edit.body.error.message, /built-in/);
    });

    test("a group holding the role makes its members administrators", async () => {
      assert.equal((await call("root", "POST", "/api/admin/groups", { key: "supes", name: "Supervisors" })).status, 201);
      await call("root", "POST", "/api/admin/roles/admin/assignments", { group: "supes" });
      assert.equal(await isAdmin(ids.ann), false);
      await call("root", "POST", "/api/admin/groups/supes/members", { userId: ids.ann });
      assert.equal(await isAdmin(ids.ann), true);
      assert.equal((await call("ann", "GET", "/api/admin/users")).status, 200, "the session sees the new role at once");
      await call("root", "POST", "/api/admin/groups/supes/members", { userId: ids.ann, remove: true });
      assert.equal(await isAdmin(ids.ann), false);
      assert.equal((await call("ann", "GET", "/api/admin/users")).status, 403);
    });

    test("the role in one project is not administration", async () => {
      await call("root", "POST", "/api/admin/roles/admin/assignments", { userId: ids.bob, projectId: 1 });
      assert.equal(await isAdmin(ids.bob), false);
      assert.equal((await call("bob", "GET", "/api/admin/users")).status, 403);
      await call("root", "POST", "/api/admin/roles/admin/assignments", { userId: ids.bob, projectId: 1, remove: true });
    });

    test("isAdmin on the user is a shortcut for the role", async () => {
      assert.equal((await call("root", "PATCH", `/api/admin/users/${ids.bob}`, { isAdmin: true })).body.user.isAdmin, true);
      assert.equal((await call("root", "GET", "/api/admin/users")).body.users.find((u: { id: number }) => u.id === ids.bob).isAdmin, true);
      assert.equal((await call("root", "PATCH", `/api/admin/users/${ids.bob}`, { isAdmin: false })).body.user.isAdmin, false);
    });

    test("the last active administrator cannot be removed by any path", async () => {
      // Bob becomes the only administrator: he demotes root.
      await call("root", "PATCH", `/api/admin/users/${ids.bob}`, { isAdmin: true });
      assert.equal((await call("bob", "PATCH", `/api/admin/users/${ids.root}`, { isAdmin: false })).status, 200);
      assert.equal(await isAdmin(ids.root), false);

      const refused = (r: { status: number; body: Record<string, any> }) => {
        assert.equal(r.status, 403, JSON.stringify(r.body));
        assert.match(r.body.error.message, /at least one active administrator/);
      };
      // Removing his own assignment.
      refused(await call("bob", "POST", "/api/admin/roles/admin/assignments", { userId: ids.bob, remove: true }));
      // Through a group: once Bob is an administrator only through "supes", neither leaving it nor unassigning it works.
      await call("bob", "POST", "/api/admin/groups/supes/members", { userId: ids.bob });
      await perms.unassignRole("admin", { userId: ids.bob });
      assert.equal(await isAdmin(ids.bob), true, "still an administrator through the group");
      refused(await call("bob", "POST", "/api/admin/groups/supes/members", { userId: ids.bob, remove: true }));
      refused(await call("bob", "POST", "/api/admin/roles/admin/assignments", { group: "supes", remove: true }));
      // Deactivating (the route also refuses it for oneself; the guard covers every caller).
      await assert.rejects(
        perms.keepingAnAdmin((c) => c.query("UPDATE users SET active = false WHERE id = $1", [ids.bob])),
        /at least one active administrator/,
      );
      assert.equal((await auth.getUser(ids.bob))!.active, true);
      assert.equal(await isAdmin(ids.bob), true);
    });
  });
});
