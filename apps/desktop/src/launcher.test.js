// The window's behavior without Electron (ADR-0033): a user switch never serves the previous user's data, a stopped
// agent is started again, an unreachable server keeps the session, and the agent outlives the window.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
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
import { keyIdentity, ownerHash as agentOwnerHash, userDataDir as agentDataDir, userIdentity } from "../../agent/src/data-dir.ts";
import { api, ApiError, keyOwnerHash, openSession, ownerHash, readConfig, userDataDir, whoami, writeConfig, writeSession } from "./account.js";
import { agentCall, agentState, agentVersion, freePort, listening, probeAgent, startAgent, stopAgent } from "./agent-process.js";
import { Launcher } from "./launcher.js";

test("the window and the agent agree on the data folder and the owner of a user", () => {
  const configPath = join(tmpdir(), "x", "agent.json");
  assert.equal(userDataDir(configPath, "http://127.0.0.1:3000/", 7), agentDataDir(dirname(configPath), "http://127.0.0.1:3000", userIdentity(7)));
  assert.equal(ownerHash("http://127.0.0.1:3000/", 7), agentOwnerHash("http://127.0.0.1:3000", userIdentity(7)));
});

/** @param {string} path */
const exists = (path) => stat(path).then(() => true, () => false);

test("a refusal that takes 2.5 s, as on Windows loopback, counts as nothing listening", async () => {
  // Windows retries the SYN for about 2 s before ECONNREFUSED; a shorter check would call that "unresponsive".
  let connects = 0;
  const slowRefusal = () => {
    connects++;
    const socket = Object.assign(new EventEmitter(), { destroy() {} });
    setTimeout(() => socket.emit("error", Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" })), 2500);
    return socket;
  };
  const port = await freePort();
  assert.equal(await listening(port, 3000, slowRefusal), false);
  assert.deepEqual(await agentState(port, "token", 500, slowRefusal), { state: "closed" });
  connects = 0;
  const started = Date.now();
  assert.equal(await stopAgent({ port, token: "token", connect: slowRefusal }, 1000), true, "stopped, not agent_stop");
  assert.ok(Date.now() - started >= 2500);
  assert.equal(connects, 1, "nothing listened at the first check, so there is no second one");
  // A handshake that completes in time is "listening"; the HTTP answer is judged separately.
  const accepting = () => {
    const socket = Object.assign(new EventEmitter(), { destroy() {} });
    setTimeout(() => socket.emit("connect"), 50);
    return socket;
  };
  assert.equal(await listening(port, 3000, accepting), true);
  // No handshake at all within the time is also nothing listening.
  const silent = () => Object.assign(new EventEmitter(), { destroy() {} });
  assert.equal(await listening(port, 200, silent), false);
});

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
    dir = await mkdtemp(join(tmpdir(), "coreline-launcher-"));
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
    assert.equal((await readConfig(configPath))?.localToken, undefined, "sign-out drops the local token");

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
    // Every session has its own local token: Bob's no longer reaches anything.
    assert.notEqual(launcher.running?.token, bob.token);
    assert.notEqual(ann.token, bob.token);
    assert.equal(await probeAgent(bob.port, bob.token), false);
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

  test("a blocked agent is not taken for stopped: the sign-in is refused instead of reusing it", async () => {
    const configPath = await computer();
    const cfg = await readConfig(configPath);
    // Accepts connections and never answers, like an agent stopped with SIGSTOP or busy for minutes.
    /** @type {Set<import("node:net").Socket>} */
    const sockets = new Set();
    const blocked = createNetServer((socket) => sockets.add(socket));
    await new Promise((resolve) => blocked.listen(cfg?.port, "127.0.0.1", () => resolve(undefined)));
    try {
      await writeConfig(configPath, { ...cfg, localToken: "token-of-the-previous-session" });
      assert.equal((await agentState(cfg?.port, "token-of-the-previous-session", 300)).state, "unresponsive");
      assert.equal(await stopAgent({ port: cfg?.port, token: "token-of-the-previous-session" }, 1500), false);
      const launcher = new Launcher({ configPath });
      const result = await launcher.signIn({ server, login: "bob", password: "bob-password-1" });
      assert.equal(result.ok, false);
      assert.equal(!result.ok && result.code, "agent_stop");
      assert.equal(launcher.running, null);
      assert.equal((await readConfig(configPath))?.apiKey, undefined, "nothing was signed in");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => blocked.close(() => resolve(undefined)));
    }
  });

  test("a running agent is reused only when it reports this version and serves this server and user", async () => {
    const configPath = await computer();
    const launcher = new Launcher({ configPath });
    assert.equal((await launcher.signIn({ server, login: "ann", password: "ann-password-1" })).ok, true);
    const ann = /** @type {import("./agent-process.js").Running} */ (track(launcher));
    const status = await agentCall(ann.base, ann.token, "GET", "/status");
    assert.equal(status.version, agentVersion);
    assert.equal(status.owner, ownerHash(server, ids.ann));
    assert.equal((await launcher.serial(() => launcher.ensureAgent())).base, ann.base, "the same agent is reused");

    // Bob's session in a config that still carries the token of Ann's running agent: that agent must not serve Bob.
    const bob = await openSession(server, "bob", "bob-password-1");
    await writeSession(configPath, bob);
    await writeConfig(configPath, { ...(await readConfig(configPath)), localToken: ann.token });
    launcher.session = bob;
    const replaced = await launcher.serial(() => launcher.ensureAgent());
    track(launcher);
    assert.notEqual(replaced.child, ann.child, "a new agent process");
    assert.equal((await agentCall(replaced.base, replaced.token, "GET", "/status")).owner, ownerHash(server, ids.bob));
    assert.equal((await launcher.signOut()).ok, true);

    // An agent of another version answering with the right token and owner is replaced too.
    const other = await computer();
    const otherLauncher = new Launcher({ configPath: other });
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(other, session);
    const cfg = await readConfig(other);
    let stopped = false;
    const old = createHttpServer((req, res) => {
      if (req.url === "/shutdown") {
        res.writeHead(202).end("{}");
        stopped = true;
        old.close();
        old.closeAllConnections();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "0.0.0-older", owner: ownerHash(server, ids.ann) }));
    });
    await new Promise((resolve) => old.listen(cfg?.port, "127.0.0.1", () => resolve(undefined)));
    otherLauncher.session = session;
    const fresh = await otherLauncher.serial(() => otherLauncher.ensureAgent());
    track(otherLauncher);
    assert.equal(stopped, true, "the older agent was asked to stop");
    assert.equal((await agentCall(fresh.base, fresh.token, "GET", "/status")).version, agentVersion);
    assert.equal((await otherLauncher.signOut()).ok, true);
  });

  test("an agent from before the rename, which knows only the old token header, is stopped and replaced", async () => {
    const configPath = await computer();
    const launcher = new Launcher({ configPath });
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, session);
    const cfg = await readConfig(configPath);
    const token = "token-of-the-old-agent";
    await writeConfig(configPath, { ...cfg, localToken: token });
    let stopped = false;
    // ADR-0035: the old agent reads only X-Cuetrack-Agent-Token and reported version 0.0.0.
    const old = createHttpServer((req, res) => {
      if (req.headers["x-cuetrack-agent-token"] !== token) return void res.writeHead(401, { "content-type": "application/json" }).end('{"error":"missing or wrong agent token"}');
      if (req.url === "/shutdown") {
        res.writeHead(202).end("{}");
        stopped = true;
        old.close();
        old.closeAllConnections();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "0.0.0", owner: ownerHash(server, ids.ann) }));
    });
    await new Promise((resolve) => old.listen(cfg?.port, "127.0.0.1", () => resolve(undefined)));
    try {
      assert.equal((await agentState(cfg?.port, token)).state, "answering", "the window still sees the old agent");
      launcher.session = session;
      const fresh = await launcher.serial(() => launcher.ensureAgent());
      track(launcher);
      assert.equal(stopped, true, "the old agent was asked to stop with the header it knows");
      assert.equal((await agentCall(fresh.base, fresh.token, "GET", "/status")).version, agentVersion);
      assert.equal((await launcher.signOut()).ok, true);
    } finally {
      if (!stopped) {
        old.close();
        old.closeAllConnections();
      }
    }
  });

  test("an explicit cachePath shared by two users is emptied by the agent for the second, and removed by the window", async () => {
    const configPath = await computer();
    const shared = join(dirname(configPath), "shared", "cache.sqlite");
    /** @param {string} login @param {string} password */
    const startAs = async (login, password) => {
      await writeSession(configPath, await openSession(server, login, password));
      await writeConfig(configPath, { ...(await readConfig(configPath)), cachePath: "shared/cache.sqlite" });
      const started = await startAgent({ configPath });
      agents.push(started);
      return started;
    };
    // Without the window: the agent itself checks the owner recorded in the cache.
    const ann = await startAs("ann", "ann-password-1");
    await eventually(async () => (await agentCall(ann.base, ann.token, "GET", "/views/my_tasks").catch(() => null))?.records?.length === 1, "Ann's view");
    await agentCall(ann.base, ann.token, "PUT", "/context", { type: "task", id: ids.annTask });
    assert.equal(await stopAgent(ann), true);
    const bob = await startAs("bob", "bob-password-1");
    await assert.rejects(() => agentCall(bob.base, bob.token, "GET", `/records/task/${ids.annTask}`), (error) => error instanceof ApiError && error.status === 404);
    assert.deepEqual(await agentCall(bob.base, bob.token, "GET", "/context"), { type: null, id: null });
    await eventually(async () => (await agentCall(bob.base, bob.token, "GET", "/views/my_tasks").catch(() => null))?.records?.length === 1, "Bob's view");
    assert.deepEqual((await agentCall(bob.base, bob.token, "GET", "/views/my_tasks")).records.map((/** @type {{ id: number }} */ r) => r.id), [ids.bobTask]);
    assert.equal(await stopAgent(bob), true);

    // With the window: sign-out removes the shared file.
    const launcher = new Launcher({ configPath });
    assert.equal((await launcher.signIn({ server, login: "bob", password: "bob-password-1" })).ok, true);
    track(launcher);
    assert.equal(await exists(shared), true);
    assert.equal((await launcher.signOut()).ok, true);
    assert.equal(await exists(shared), false);
  });

  test("offline, a stored user counts only for the key it was written with", async () => {
    const closed = await freePort();
    const offlineServer = `http://127.0.0.1:${closed}`;
    const ann = await openSession(server, "ann", "ann-password-1");
    const bob = await openSession(server, "bob", "bob-password-1");
    /** @param {Record<string, unknown>} extra */
    const ownerOf = async (extra) => {
      const configPath = await computer();
      await writeSession(configPath, ann);
      await writeConfig(configPath, { ...(await readConfig(configPath)), server: offlineServer, ...extra });
      const started = await startAgent({ configPath });
      agents.push(started);
      try {
        return (await agentCall(started.base, started.token, "GET", "/status")).owner;
      } finally {
        await stopAgent(started);
      }
    };
    assert.equal(await ownerOf({}), ownerHash(offlineServer, ids.ann), "the key the window stored with the user");
    // The key was changed by hand to Bob's; user and keyHash still describe Ann's key.
    assert.equal(await ownerOf({ apiKey: bob.apiKey }), agentOwnerHash(offlineServer, keyIdentity(bob.apiKey)));
    assert.equal(await ownerOf({ keyHash: undefined }), agentOwnerHash(offlineServer, keyIdentity(ann.apiKey)), "no hash, no trust");
  });

  test("an agent whose key the server refuses stops instead of retrying", async () => {
    const configPath = await computer();
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, session);
    await api(server, session.apiKey, "DELETE", `/api/auth/api-keys/${session.apiKeyId}`);
    const cfg = await readConfig(configPath);
    try {
      const started = await startAgent({ configPath });
      agents.push(started);
    } catch (error) {
      assert.ok(error instanceof ApiError, String(error));
    }
    await eventually(async () => (await agentState(cfg?.port, cfg?.localToken, 500)).state === "closed", "the agent to exit");
    assert.match(await readFile(join(dirname(configPath), "agent.log"), "utf8"), /refused the API key \(401\)/);
  });

  test("offline, the window expects the owner the agent will report, and a fresh agent of another owner is not restarted again", async () => {
    const configPath = await computer();
    const closed = await freePort();
    const offlineServer = `http://127.0.0.1:${closed}`;
    const ann = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, ann);
    // A key hash that does not match: the agent will not trust the stored user and serves the key's own folder.
    await writeConfig(configPath, { ...(await readConfig(configPath)), server: offlineServer, keyHash: "0".repeat(64) });
    const launcher = new Launcher({ configPath });
    await launcher.boot();
    assert.equal(launcher.state().signedIn, true);
    assert.equal(launcher.state().offline, true);
    await launcher.queue;
    const first = /** @type {import("./agent-process.js").Running} */ (track(launcher));
    assert.ok(first, "the agent started");
    assert.equal((await agentCall(first.base, first.token, "GET", "/status")).owner, keyOwnerHash(offlineServer, ann.apiKey));
    const again = await launcher.serial(() => launcher.ensureAgent());
    assert.equal(again, first, "reused, not replaced on every use");
    assert.equal(await probeAgent(first.port, first.token), true);

    // The window expects an owner no agent can report: one restart, then an error, and no more restarts.
    launcher.session = { .../** @type {import("./launcher.js").Session} */ (launcher.session), owner: "f".repeat(24) };
    await assert.rejects(() => launcher.serial(() => launcher.ensureAgent()), (error) => error instanceof ApiError && error.code === "agent_owner");
    const replaced = /** @type {import("./agent-process.js").Running} */ (launcher.running);
    track(launcher);
    assert.notEqual(replaced.child, first.child, "restarted once");
    await assert.rejects(() => launcher.serial(() => launcher.ensureAgent()), (error) => error instanceof ApiError && error.code === "agent_owner");
    assert.equal(launcher.running, replaced, "not restarted again");
    assert.equal(await probeAgent(replaced.port, replaced.token), true);
    const software = await launcher.software(ids.moon);
    assert.equal(!software.ok && software.code, "agent_owner");
    assert.equal(await launcher.serial(() => launcher.stopAny()), true);

    // The server answers again: the offline owner and the remembered foreign one are dropped.
    launcher.session = { .../** @type {import("./launcher.js").Session} */ (launcher.session), server };
    const projects = await launcher.projects();
    assert.equal(projects.ok, true, JSON.stringify(projects));
    assert.equal(launcher.session?.owner, undefined);
    assert.equal(launcher.foreignOwner, null);
    assert.equal(launcher.session?.user.id, ids.ann);
  });
});
