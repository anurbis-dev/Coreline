// The window's behavior without Electron (ADR-0033): a user switch never serves the previous user's data, a stopped
// agent is started again, an unreachable server keeps the session, and the agent outlives the window.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildApp } from "../../server/src/app.ts";
import { SchemaCache } from "../../server/src/api/schema-cache.ts";
import { AuthService } from "../../server/src/auth/auth.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { createTestDb, skipWithoutDb } from "../../server/src/db/testing.ts";
import { MetaService } from "../../server/src/meta/meta.ts";
import { importSchema } from "../../server/src/meta/transfer.ts";
import { RealtimeHub } from "../../server/src/realtime/hub.ts";
import { userDataDir as agentDataDir, userIdentity } from "../../agent/src/data-dir.ts";
import { api, ApiError, openSession, readConfig, userDataDir, whoami, writeConfig, writeSession } from "./account.js";
import { agentCall, freePort, probeAgent, stopAgent } from "./agent-process.js";
import { Launcher } from "./launcher.js";

test("the window and the agent agree on the data folder of a user", () => {
  const configPath = join(tmpdir(), "x", "agent.json");
  assert.equal(userDataDir(configPath, "http://127.0.0.1:3000/", 7), agentDataDir(dirname(configPath), "http://127.0.0.1:3000", userIdentity(7)));
});

/** @param {string} path */
const exists = (path) => stat(path).then(() => true, () => false);

/**
 * @template T
 * @param {() => Promise<T | null | undefined | false>} check
 * @param {string} what
 * @returns {Promise<T>}
 */
async function eventually(check, what) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("desktop launcher lifecycle", { skip: skipWithoutDb, concurrency: 1 }, () => {
  /** @type {import("../../server/src/db/testing.ts").TestDb} */
  let db;
  /** @type {import("fastify").FastifyInstance} */
  let app;
  /** @type {RealtimeHub} */
  let hub;
  let server = "";
  let dir = "";
  /** @type {Record<string, number>} */
  const ids = {};
  /** @type {Array<{ port: number, token: string }>} */
  const agents = [];

  /** A config folder of its own with a free port, as a fresh computer. */
  const computer = async () => {
    const home = await mkdtemp(join(dir, "home-"));
    const configPath = join(home, "agent.json");
    const port = await freePort();
    await writeConfig(configPath, { port, views: [] });
    return configPath;
  };

  /** @param {Launcher} launcher */
  const track = (launcher) => {
    if (launcher.running) agents.push({ port: launcher.running.port, token: launcher.running.token });
    return launcher.running;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("../../../templates/production-schema.json", import.meta.url), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    const admin = await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const adminToken = (await auth.login("admin", "admin-password")).token;
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = /** @type {import("node:net").AddressInfo} */ (app.server.address());
    server = `http://127.0.0.1:${address.port}`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    /**
     * @param {string} method
     * @param {string} url
     * @param {unknown} [json]
     */
    const call = async (method, url, json) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${adminToken}` }, ...(json !== undefined ? { payload: /** @type {any} */ (json) } : {}) });
      assert.ok(res.statusCode < 300, res.body);
      return res.json();
    };
    const people = await call("POST", "/api/batch", {
      ops: [
        { op: "create", type: "person", fields: { name: "Ann" } },
        { op: "create", type: "person", fields: { name: "Bob" } },
        { op: "create", type: "project", fields: { name: "Moon", code: "moon" } },
      ],
    });
    ids.annPerson = people.records[0].id;
    ids.bobPerson = people.records[1].id;
    ids.moon = people.records[2].id;
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1", person: { type: "person", id: ids.annPerson } })).id;
    ids.bob = (await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1", person: { type: "person", id: ids.bobPerson } })).id;
    // Each artist sees the project and only the tasks assigned to them.
    await perms.saveRole("artist", "Artist", [
      { entityType: "project", ops: ["view"], where: { field: "id", op: "in", value: { myProjects: true } } },
      { entityType: "task", ops: ["view"], where: { field: "assignees", op: "contains", value: { me: true } } },
    ]);
    await perms.assignRole("artist", { userId: ids.ann });
    await perms.assignRole("artist", { userId: ids.bob });
    await call("PUT", `/api/projects/${ids.moon}/members/${ids.ann}`, {});
    await call("PUT", `/api/projects/${ids.moon}/members/${ids.bob}`, {});
    const tasks = await call("POST", "/api/batch", {
      ops: [
        { op: "create", type: "task", fields: { project: { type: "project", id: ids.moon }, name: "Ann's task", assignees: [{ type: "person", id: ids.annPerson }] } },
        { op: "create", type: "task", fields: { project: { type: "project", id: ids.moon }, name: "Bob's task", assignees: [{ type: "person", id: ids.bobPerson }] } },
      ],
    });
    ids.annTask = tasks.records[0].id;
    ids.bobTask = tasks.records[1].id;
    void admin;
    dir = await mkdtemp(join(tmpdir(), "cuetrack-launcher-"));
  });

  after(async () => {
    for (const agent of agents) await stopAgent(agent).catch(() => false);
    if (hub) await hub.stop();
    if (app) await app.close();
    if (db) await db.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("after a sign-out and a sign-in as another user, the agent serves nothing of the previous user", async () => {
    const configPath = await computer();
    const launcher = new Launcher({ configPath });
    const signedIn = await launcher.signIn({ server, login: "ann", password: "ann-password-1" });
    assert.equal(signedIn.ok && signedIn.signedIn, true, JSON.stringify(signedIn));
    const ann = /** @type {import("./agent-process.js").Running} */ (track(launcher));
    assert.ok(ann, "the agent started on sign-in");
    /** @param {string} path */
    const get = (path) => agentCall(ann.base, ann.token, "GET", path);
    await eventually(async () => (await get("/views/my_tasks").catch(() => null))?.records?.some((/** @type {{ id: number }} */ r) => r.id === ids.annTask), "Ann's task in the cache");
    assert.equal((await get(`/records/task/${ids.annTask}`)).fields.name, "Ann's task");
    await agentCall(ann.base, ann.token, "PUT", "/context", { type: "task", id: ids.annTask });
    const annData = userDataDir(configPath, server, ids.ann);
    assert.equal(await exists(join(annData, "cache.sqlite")), true, "the cache is in Ann's folder");
    // A copy from before per-user folders: its owner is unknown, so it goes too.
    await writeFile(join(dirname(configPath), "cache.sqlite"), "old shared cache");

    const out = await launcher.signOut();
    assert.equal(out.ok && out.signedIn, false, JSON.stringify(out));
    assert.equal(await probeAgent(ann.port, ann.token), false, "sign-out stops the agent");
    assert.equal(await exists(annData), false, "sign-out removes Ann's local copy");
    assert.equal(await exists(join(dirname(configPath), "cache.sqlite")), false);

    const bobIn = await launcher.signIn({ server, login: "bob", password: "bob-password-1" });
    assert.equal(bobIn.ok && bobIn.signedIn, true, JSON.stringify(bobIn));
    const bob = /** @type {import("./agent-process.js").Running} */ (track(launcher));
    await eventually(async () => (await agentCall(bob.base, bob.token, "GET", "/views/my_tasks").catch(() => null))?.records?.some((/** @type {{ id: number }} */ r) => r.id === ids.bobTask), "Bob's task in the cache");
    await assert.rejects(() => agentCall(bob.base, bob.token, "GET", `/records/task/${ids.annTask}`), (error) => error instanceof ApiError && error.status === 404);
    const view = await agentCall(bob.base, bob.token, "GET", "/views/my_tasks");
    assert.deepEqual(view.records.map((/** @type {{ id: number }} */ r) => r.id), [ids.bobTask]);
    assert.deepEqual(await agentCall(bob.base, bob.token, "GET", "/context"), { type: null, id: null });
    assert.equal(await exists(join(userDataDir(configPath, server, ids.bob), "cache.sqlite")), true);

    // Signing in as Ann without signing out first: Bob's key is revoked and his copy removed.
    const bobKey = /** @type {string} */ ((await readConfig(configPath))?.apiKey);
    const again = await launcher.signIn({ server, login: "ann", password: "ann-password-1" });
    assert.equal(again.ok && again.signedIn, true, JSON.stringify(again));
    track(launcher);
    assert.equal(await probeAgent(bob.port, bob.token), true, "the same port and token, now Ann's agent");
    await assert.rejects(() => whoami(server, bobKey), (error) => error instanceof ApiError && error.status === 401);
    assert.equal(await exists(userDataDir(configPath, server, ids.bob)), false);
    const annAgain = /** @type {import("./agent-process.js").Running} */ (launcher.running);
    await eventually(async () => (await agentCall(annAgain.base, annAgain.token, "GET", "/views/my_tasks").catch(() => null))?.records?.length === 1, "Ann's view");
    await assert.rejects(() => agentCall(annAgain.base, annAgain.token, "GET", `/records/task/${ids.bobTask}`), (error) => error instanceof ApiError && error.status === 404);
    assert.equal((await launcher.signOut()).ok, true);
  });

  test("an agent that stopped is reported as agent_down and started again on the next use", async () => {
    const configPath = await computer();
    const launcher = new Launcher({ configPath });
    assert.equal((await launcher.signIn({ server, login: "ann", password: "ann-password-1" })).ok, true);
    const first = /** @type {import("./agent-process.js").Running} */ (track(launcher));
    first.child?.kill("SIGKILL");
    await eventually(async () => !(await probeAgent(first.port, first.token)), "the agent to stop");
    await assert.rejects(() => agentCall(first.base, first.token, "GET", "/status"), (error) => error instanceof ApiError && error.code === "agent_down");
    const software = await launcher.software(ids.moon);
    assert.equal(software.ok, true, JSON.stringify(software));
    track(launcher);
    assert.notEqual(launcher.running?.child, first.child, "a new agent process");
    assert.equal(await probeAgent(first.port, first.token), true);
    assert.equal((await launcher.signOut()).ok, true);
  });

  test("an unreachable server keeps the session and still starts the agent; a revoked key signs out", async () => {
    const configPath = await computer();
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, session);
    const stored = await readConfig(configPath);
    const closed = await freePort();
    await writeConfig(configPath, { ...stored, server: `http://127.0.0.1:${closed}` });

    const offline = new Launcher({ configPath });
    await offline.boot();
    const state = offline.state();
    assert.equal(state.signedIn, true);
    assert.equal(state.offline, true);
    assert.equal(state.user?.login, "ann");
    await offline.queue;
    const agent = /** @type {import("./agent-process.js").Running} */ (track(offline));
    assert.ok(agent, "the agent starts without the server");
    assert.equal(await probeAgent(agent.port, agent.token), true);
    const projects = await offline.projects();
    assert.equal(projects.ok, false);
    assert.equal(!projects.ok && projects.code, "network");
    assert.equal(offline.state().signedIn, true, "a network error is not a sign-out");
    assert.equal(await offline.serial(() => offline.stopAny()), true);

    // Back on the real server, with the key revoked elsewhere.
    await writeConfig(configPath, { ...stored });
    await api(server, session.apiKey, "DELETE", `/api/auth/api-keys/${session.apiKeyId}`);
    await assert.rejects(() => whoami(server, session.apiKey));
    const revoked = new Launcher({ configPath });
    await revoked.boot();
    assert.equal(revoked.state().signedIn, false);
  });

  test("the agent keeps running after the process that started it exits", async () => {
    const configPath = await computer();
    await writeSession(configPath, await openSession(server, "ann", "ann-password-1"));
    const script = join(dir, "start-and-exit.mjs");
    await writeFile(script, [
      `import { startAgent } from ${JSON.stringify(pathToFileURL(new URL("./agent-process.js", import.meta.url).pathname).href)};`,
      `const started = await startAgent({ configPath: process.argv[2] });`,
      `console.log(JSON.stringify({ port: started.port, token: started.token }));`,
      `process.exit(0);`,
    ].join("\n"));
    const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", script, configPath], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 0);
    const started = JSON.parse(output.trim());
    agents.push(started);
    assert.equal(await probeAgent(started.port, started.token), true, "the agent outlived its parent");
    assert.equal(await stopAgent(started), true, "stopped by its token, without being its parent");
    assert.equal(await probeAgent(started.port, started.token), false);
  });
});
