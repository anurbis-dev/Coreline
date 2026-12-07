// Deck sign-in, the projects that user may open, and launching with the project's variables.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../../server/src/app.ts";
import { AuthService } from "../../server/src/auth/auth.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { createTestDb, skipWithoutDb } from "../../server/src/db/testing.ts";
import { MetaService } from "../../server/src/meta/meta.ts";
import { importSchema } from "../../server/src/meta/transfer.ts";
import { PipelineService } from "../../server/src/pipeline/pipeline.ts";
import { accountPage, ApiError, forgetSession, localSignInLogin, myProjects, normalizeServer, openLocalSession, openSession, readConfig, whoami, writeConfig, writeSession } from "./account.js";
import { AgentProcess, agentCall, freePort } from "./agent-process.js";

test("normalizeServer keeps the origin only", () => {
  assert.equal(normalizeServer("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
  assert.equal(normalizeServer("https://studio.example"), "https://studio.example");
  assert.throws(() => normalizeServer("not a url"), ApiError);
});

test("local sign-in is not offered by a server that cannot be reached or a malformed address", async () => {
  assert.equal(await localSignInLogin("http://127.0.0.1:9"), null);
  assert.equal(await localSignInLogin("not a url"), null);
});

test("the account page is My account on the server's origin", () => {
  assert.equal(accountPage("https://studio.example/some/path"), "https://studio.example/account");
  assert.throws(() => accountPage("file:///etc/passwd"), ApiError);
});

test("an account that must set a new password gets password_change_required and no key (ADR-0054)", async () => {
  /** @type {string[]} */
  const calls = [];
  const stub = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/login") res.end(JSON.stringify({ token: "cts_x", user: { id: 1, login: "ann", name: "Ann" }, passwordChangeRequired: true }));
    else res.end("{}");
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", () => resolve(null)));
  try {
    const port = /** @type {import("node:net").AddressInfo} */ (stub.address()).port;
    await assert.rejects(
      () => openSession(`http://127.0.0.1:${port}`, "ann", "temporary"),
      (error) => error instanceof ApiError && error.code === "password_change_required",
    );
    // The flagged session is closed at once, and no API key is asked for.
    assert.deepEqual(calls, ["POST /api/auth/login", "POST /api/auth/logout"]);
  } finally {
    await new Promise((resolve) => stub.close(() => resolve(null)));
  }
});

describe("Deck sign-in and launch", { skip: skipWithoutDb, concurrency: 1 }, () => {
  /** @type {import("../../server/src/db/testing.ts").TestDb} */
  let db;
  /** @type {import("fastify").FastifyInstance} */
  let app;
  let server = "";
  /** @type {Record<string, number>} */
  const ids = {};
  let dir = "";
  /** @type {AgentProcess | null} */
  let agent = null;

  const call = async (token, method, url, json) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(json !== undefined ? { payload: json } : {}) });
    return { status: res.statusCode, body: res.body ? res.json() : {} };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("../../../templates/production-schema.json", import.meta.url), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    const admin = await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
    ids.bob = (await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" })).id;
    await perms.saveRole("artist", "Artist", [
      { entityType: "project", ops: ["view"], where: { field: "id", op: "in", value: { myProjects: true } } },
    ]);
    await perms.assignRole("artist", { userId: ids.ann });
    await perms.assignRole("artist", { userId: ids.bob });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = /** @type {import("node:net").AddressInfo} */ (app.server.address());
    server = `http://127.0.0.1:${address.port}`;
    const adminToken = (await auth.login("admin", "admin-password")).token;
    const created = await call(adminToken, "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "project", fields: { name: "Sun", code: "sun" } },
      ],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    ids.moon = created.body.records[0].id;
    ids.sun = created.body.records[1].id;
    assert.equal((await call(adminToken, "PUT", `/api/projects/${ids.moon}/members/${ids.ann}`, {})).status, 200);
    await new PipelineService(db.pool).saveStudio(admin.id, {
      roots: {},
      keys: {},
      templates: {},
      software: { maya: { label: "Maya", env: { STUDIO_FLAG: "on", OCIO: "C:\\studio\\config.ocio" }, args: ["--from-coreline"] } },
    }, await meta.load());
    dir = await mkdtemp(join(tmpdir(), "coreline-deck-account-"));
  });

  after(async () => {
    if (agent) await agent.stop();
    if (app) await app.close();
    if (db) await db.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("signs in, lists only member projects, and does not store the password", async () => {
    await assert.rejects(() => openSession(server, "ann", "wrong-password"), (error) => error instanceof ApiError && error.code === "unauthorized");
    const configPath = join(dir, "agent.json");
    const session = await openSession(server, "ann", "ann-password-1");
    assert.equal(session.user.login, "ann");
    await writeSession(configPath, session);
    const raw = await readFile(configPath, "utf8");
    assert.equal(raw.includes("ann-password-1"), false);
    assert.equal(raw.includes("password"), false);
    assert.equal(raw.includes(session.apiKey), false, "the key goes to the OS key store, not the file");
    if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    // A new config folder is private from the start, and the file is created with mode 600, not changed afterwards.
    const fresh = join(dir, "fresh", "agent.json");
    await writeSession(fresh, session);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(dir, "fresh"))).mode & 0o777, 0o700);
      assert.equal((await stat(fresh)).mode & 0o777, 0o600);
    }
    const projects = await myProjects(server, session.apiKey);
    assert.deepEqual(projects.map((project) => project.display), ["Moon"]);
    const again = await openSession(server, "ann", "ann-password-1", { ...(await readConfig(configPath)), apiKey: session.apiKey });
    assert.equal(again.apiKey, session.apiKey, "the same desktop key is reused");
    const keys = await call(session.apiKey, "GET", "/api/auth/api-keys");
    assert.equal(keys.body.keys.length, 1);
    assert.equal(keys.body.keys[0].name, "desktop");
  });

  test("local sign-in (ADR-0029): offered only when the server allows it, then the same desktop key", async () => {
    // The shared server has no LOCAL_SIGN_IN: nothing is offered and the password-less route refuses.
    assert.equal(await localSignInLogin(server), null);
    await assert.rejects(() => openLocalSession(server), (error) => error instanceof ApiError && error.status === 404);
    const auth = new AuthService(db.pool);
    const local = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta: new MetaService(db.pool), auth, perms: new PermissionService(db.pool), secureCookies: false, localSignIn: "bob" } });
    await local.listen({ host: "127.0.0.1", port: 0 });
    const localServer = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (local.server.address()).port}`;
    try {
      assert.equal(await localSignInLogin(`${localServer}/`), "bob");
      const session = await openLocalSession(localServer);
      assert.equal(session.user.login, "bob");
      assert.equal((await whoami(localServer, session.apiKey)).user.login, "bob");
      const configPath = join(dir, "local.json");
      await writeSession(configPath, session);
      const again = await openLocalSession(localServer, { ...(await readConfig(configPath)), apiKey: session.apiKey });
      assert.equal(again.apiKey, session.apiKey, "the same desktop key is reused, as with a password");
      await forgetSession(configPath, session.apiKey);
    } finally {
      await local.close();
    }
  });

  test("starts the agent and launches with the project variables", async () => {
    const configPath = join(dir, "launch.json");
    const session = await openSession(server, "ann", "ann-password-1");
    const out = join(dir, "started.json");
    const script = join(dir, "record.cjs");
    await writeFile(script, `const fs = require("fs"); fs.writeFileSync(process.argv[2], JSON.stringify({ project: process.env.CORELINE_PROJECT_ID || "", flag: process.env.STUDIO_FLAG || "", ocio: process.env.OCIO || "", agent: process.env.CORELINE_AGENT_URL ? "1" : "0", plugin: (process.env.MAYA_SCRIPT_PATH || "").includes("integrations") }));\n`);
    const port = await freePort();
    await writeSession(configPath, session);
    const cfg = await readConfig(configPath);
    cfg.port = port;
    cfg.views = [];
    cfg.apps = { maya: { path: process.execPath, args: [script, out] } };
    await writeConfig(configPath, cfg);
    agent = new AgentProcess({ configPath });
    const started = await agent.start(session.apiKey);
    try {
      const software = await agentCall(started.base, started.token, "GET", `/software?project=${ids.moon}`);
      const maya = software.software.find((item) => item.key === "maya");
      assert.equal(maya.available, true);
      assert.equal(maya.configured, true);
      assert.deepEqual(maya.env, { STUDIO_FLAG: "on", OCIO: "C:\\studio\\config.ocio" });
      // The agent run from source loads the Coreline plugin from the repository's integrations folder (ADR-0052).
      assert.deepEqual(maya.plugins, [{ key: "coreline", loading: "auto" }]);
      const launch = await agentCall(started.base, started.token, "POST", "/launch", { app: "maya", project: ids.moon });
      assert.equal(launch.app, "maya");
      let body = "";
      for (let i = 0; i < 50 && !body; i++) {
        body = await readFile(out, "utf8").catch(() => "");
        if (!body) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.deepEqual(JSON.parse(body), { project: String(ids.moon), flag: "on", ocio: "C:\\studio\\config.ocio", agent: "1", plugin: true });
      const me = await whoami(server, session.apiKey);
      assert.equal(me.user.login, "ann");
      const forgotten = await forgetSession(configPath, session.apiKey);
      assert.equal(forgotten.revoked, true);
      await assert.rejects(() => whoami(server, session.apiKey), (error) => error instanceof ApiError && error.status === 401);
    } finally {
      await agent.stop();
      agent = null;
    }
  });

  test("signing in as another user revokes the previous user's key", async () => {
    const configPath = join(dir, "switch.json");
    const ann = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, ann);
    const bob = await openSession(server, "bob", "bob-password-1", { ...(await readConfig(configPath)), apiKey: ann.apiKey });
    assert.equal(bob.user.login, "bob");
    assert.notEqual(bob.apiKey, ann.apiKey);
    await assert.rejects(() => whoami(server, ann.apiKey), (error) => error instanceof ApiError && error.status === 401);
    assert.equal((await whoami(server, bob.apiKey)).user.login, "bob");
  });

  test("a reset password is refused with password_change_required, and the new one signs in (ADR-0054)", async () => {
    const auth = new AuthService(db.pool);
    const { temporaryPassword } = await auth.resetPassword(ids.bob);
    const keysBefore = (await auth.listApiKeys(ids.bob)).length;
    await assert.rejects(() => openSession(server, "bob", temporaryPassword), (error) => error instanceof ApiError && error.code === "password_change_required");
    assert.equal((await auth.listApiKeys(ids.bob)).length, keysBefore, "no key was created for the flagged session");
    // What the person does on <server>/account.
    const changed = await auth.changeOwnPassword(ids.bob, temporaryPassword, "bob-password-2", { keepSessionId: null });
    assert.equal(changed.ok, true);
    const session = await openSession(server, "bob", "bob-password-2");
    assert.equal((await whoami(server, session.apiKey)).user.login, "bob");
  });
});

