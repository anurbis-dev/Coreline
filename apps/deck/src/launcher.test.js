// Deck's behavior without Electron (ADR-0033, ADR-0049), with the real agent as Deck's child and a real server: a user
// switch never serves the previous user's data, a crashed agent is started again, an unreachable server keeps the
// session, a revoked key signs out without restarts, the key never lands in agent.json, and an old detached agent
// gives the port to Deck's child.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildApp } from "../../server/src/app.ts";
import { SchemaCache } from "../../server/src/api/schema-cache.ts";
import { AuthService } from "../../server/src/auth/auth.ts";
import { base32Decode, hotp, totpStep } from "../../server/src/auth/totp.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { createTestDb, skipWithoutDb } from "../../server/src/db/testing.ts";
import { MetaService } from "../../server/src/meta/meta.ts";
import { importSchema } from "../../server/src/meta/transfer.ts";
import { RealtimeHub } from "../../server/src/realtime/hub.ts";
import { keyIdentity, ownerHash as agentOwnerHash, userDataDir as agentDataDir, userIdentity } from "../../agent/src/data-dir.ts";
import { api, ApiError, openSession, TWO_FACTOR_REQUIRED, ownerHash, readConfig, userDataDir, whoami, writeConfig, writeSession } from "./account.js";
import { AgentProcess, agentCall, freePort } from "./agent-process.js";
import { CONNECT_GRACE_MS, connectionStatus, Launcher } from "./launcher.js";

test("Deck and the agent agree on the data folder and the owner of a user", () => {
  const configPath = join(tmpdir(), "x", "agent.json");
  assert.equal(userDataDir(configPath, "http://127.0.0.1:3000/", 7), agentDataDir(dirname(configPath), "http://127.0.0.1:3000", userIdentity(7)));
  assert.equal(ownerHash("http://127.0.0.1:3000/", 7), agentOwnerHash("http://127.0.0.1:3000", userIdentity(7)));
});

test("Deck says Connecting until the agent connects, and Offline only when the server is unreachable or the grace time is over", () => {
  const base = { signedIn: true, running: true, connected: false, offline: false, held: false, connectingSince: 1_000, now: 1_000 };
  assert.equal(connectionStatus({ ...base, signedIn: false }), "signedOut");
  assert.equal(connectionStatus({ ...base, connected: true }), "online");
  assert.equal(connectionStatus(base), "connecting", "the agent has just started");
  assert.equal(connectionStatus({ ...base, running: false, held: true, connectingSince: null }), "connecting", "the start's update check");
  assert.equal(connectionStatus({ ...base, now: 1_000 + CONNECT_GRACE_MS - 1 }), "connecting");
  assert.equal(connectionStatus({ ...base, now: 1_000 + CONNECT_GRACE_MS }), "offline", "the grace time is over");
  assert.equal(connectionStatus({ ...base, offline: true }), "offline", "Deck's own call could not reach the server");
  assert.equal(connectionStatus({ ...base, offline: true, connected: true }), "online", "the agent's connection wins");
  assert.equal(connectionStatus({ ...base, connectingSince: null }), "offline", "nothing is expected to connect");
});

/** @param {string} path */
const exists = (path) => stat(path).then(() => true, () => false);

/** A key store in memory, standing in for the OS credential store. */
function memoryKeys() {
  return {
    /** @type {string | null} */
    key: null,
    async load() {
      return this.key;
    },
    /** @param {string} key */
    async save(key) {
      this.key = key;
    },
    async clear() {
      this.key = null;
    },
  };
}

/**
 * @template T
 * @param {() => Promise<T | null | undefined | false>} check
 * @param {string} what
 * @returns {Promise<T>}
 */
async function eventually(check, what) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** @param {import("./agent-process.js").Running | null} running */
const exitedOf = (running) => {
  const child = running?.child;
  return !child || child.exitCode !== null || child.signalCode !== null;
};

describe("Deck with the agent as its child", { skip: skipWithoutDb, concurrency: 1 }, () => {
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
  /** @type {AuthService} */
  let authService;
  /** @type {Array<{ stop(): Promise<unknown> }>} */
  const toStop = [];

  /** A config folder of its own with a free port, as a fresh computer. */
  const computer = async () => {
    const home = await mkdtemp(join(dir, "home-"));
    const configPath = join(home, "agent.json");
    const port = await freePort();
    await writeConfig(configPath, { port, views: [] });
    return configPath;
  };

  /** @param {string} configPath */
  const deck = (configPath) => {
    const keys = memoryKeys();
    const launcher = new Launcher({ configPath, keys });
    toStop.push(launcher.agent);
    return { launcher, keys };
  };

  /** @param {string} configPath @param {string} apiKey */
  const childAgent = async (configPath, apiKey) => {
    const agent = new AgentProcess({ configPath });
    toStop.push(agent);
    return { agent, running: await agent.start(apiKey) };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("../../../templates/production-schema.json", import.meta.url), "utf8")));
    const auth = new AuthService(db.pool);
    authService = auth;
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const adminToken = (await auth.login("admin", "admin-password")).token;
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, sessionSecret: "deck-test-session-secret-0123456789" } });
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
    dir = await mkdtemp(join(tmpdir(), "coreline-deck-"));
  });

  after(async () => {
    for (const agent of toStop) await agent.stop().catch(() => null);
    if (hub) await hub.stop();
    if (app) await app.close();
    if (db) await db.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("after a sign-out and a sign-in as another user, the agent serves nothing of the previous user", async () => {
    const configPath = await computer();
    const { launcher, keys } = deck(configPath);
    const signedIn = await launcher.signIn({ server, login: "ann", password: "ann-password-1" });
    assert.equal(signedIn.ok && signedIn.signedIn, true, JSON.stringify(signedIn));
    assert.equal((await readConfig(configPath))?.apiKey, undefined, "the key is not written to agent.json");
    assert.ok(keys.key, "the key is in the key store");
    const ann = /** @type {import("./agent-process.js").Running} */ (launcher.agent.running);
    assert.ok(ann, "the agent started on sign-in");
    /** @param {string} path */
    const get = (path) => agentCall(ann.base, ann.token, "GET", path);
    await eventually(async () => (await get("/views/my_tasks").catch(() => null))?.records?.some((/** @type {{ id: number }} */ r) => r.id === ids.annTask), "Ann's task in the cache");
    assert.equal((await get(`/records/task/${ids.annTask}`)).fields.name, "Ann's task");
    await agentCall(ann.base, ann.token, "PUT", "/context", { type: "task", id: ids.annTask });
    // The tray reads the agent's connection and the active task.
    await eventually(async () => (await launcher.poll()).connected, "the agent to connect");
    assert.equal(launcher.status(), "online");
    assert.deepEqual(launcher.state().task, { type: "task", id: ids.annTask, name: "Ann's task" });
    const annData = userDataDir(configPath, server, ids.ann);
    assert.equal(await exists(join(annData, "cache.sqlite")), true, "the cache is in Ann's folder");
    // A copy from before per-user folders: its owner is unknown, so it goes too.
    await writeFile(join(dirname(configPath), "cache.sqlite"), "old shared cache");

    const out = await launcher.signOut();
    assert.equal(out.ok && out.signedIn, false, JSON.stringify(out));
    assert.equal(out.ok && out.status, "signedOut");
    assert.equal(exitedOf(ann), true, "sign-out stops the agent");
    assert.equal(keys.key, null, "sign-out removes the key");
    assert.equal(await exists(annData), false, "sign-out removes Ann's local copy");
    assert.equal(await exists(join(dirname(configPath), "cache.sqlite")), false);
    assert.equal((await readConfig(configPath))?.localToken, undefined, "sign-out drops the local token");

    const bobIn = await launcher.signIn({ server, login: "bob", password: "bob-password-1" });
    assert.equal(bobIn.ok && bobIn.signedIn, true, JSON.stringify(bobIn));
    const bob = /** @type {import("./agent-process.js").Running} */ (launcher.agent.running);
    await eventually(async () => (await agentCall(bob.base, bob.token, "GET", "/views/my_tasks").catch(() => null))?.records?.some((/** @type {{ id: number }} */ r) => r.id === ids.bobTask), "Bob's task in the cache");
    await assert.rejects(() => agentCall(bob.base, bob.token, "GET", `/records/task/${ids.annTask}`), (error) => error instanceof ApiError && error.status === 404);
    assert.deepEqual(await agentCall(bob.base, bob.token, "GET", "/context"), { type: null, id: null });
    assert.equal(await exists(join(userDataDir(configPath, server, ids.bob), "cache.sqlite")), true);

    // Signing in as Ann without signing out first: Bob's key is revoked and his copy removed.
    const bobKey = /** @type {string} */ (keys.key);
    const again = await launcher.signIn({ server, login: "ann", password: "ann-password-1" });
    assert.equal(again.ok && again.signedIn, true, JSON.stringify(again));
    assert.equal(exitedOf(bob), true);
    assert.notEqual(launcher.agent.running?.token, bob.token, "every session has its own local token");
    await assert.rejects(() => whoami(server, bobKey), (error) => error instanceof ApiError && error.status === 401);
    assert.equal(await exists(userDataDir(configPath, server, ids.bob)), false);
    const annAgain = /** @type {import("./agent-process.js").Running} */ (launcher.agent.running);
    await eventually(async () => (await agentCall(annAgain.base, annAgain.token, "GET", "/views/my_tasks").catch(() => null))?.records?.length === 1, "Ann's view");
    await assert.rejects(() => agentCall(annAgain.base, annAgain.token, "GET", `/records/task/${ids.bobTask}`), (error) => error instanceof ApiError && error.status === 404);
    assert.equal((await launcher.signOut()).ok, true);
  });

  test("a crashed agent is started again by Deck, and the software list works after it", async () => {
    const configPath = await computer();
    const { launcher } = deck(configPath);
    assert.equal((await launcher.signIn({ server, login: "ann", password: "ann-password-1" })).ok, true);
    const first = /** @type {import("./agent-process.js").Running} */ (launcher.agent.running);
    const restarted = new Promise((resolve) => launcher.agent.once("ready", resolve));
    first.child?.kill("SIGKILL");
    const second = /** @type {import("./agent-process.js").Running} */ (await restarted);
    assert.notEqual(second.child, first.child, "a new agent process");
    const software = await launcher.software(ids.moon);
    assert.equal(software.ok, true, JSON.stringify(software));
    assert.equal(launcher.agent.running, second);
    assert.equal((await launcher.signOut()).ok, true);
  });

  test("Deck follows the account language live, and type names come from the server in it (ADR-0120)", async () => {
    const configPath = await computer();
    const { launcher } = deck(configPath);
    /** @type {Array<string | null>} */
    const seen = [];
    launcher.on("change", () => {
      const language = launcher.state().language;
      if (seen.at(-1) !== language) seen.push(language);
    });
    try {
      assert.equal((await launcher.signIn({ server, login: "bob", password: "bob-password-1" })).ok, true);
      assert.equal(launcher.state().language, null, "no account language: Deck follows the system");
      await eventually(async () => (await launcher.poll()).connected, "the agent connects");
      assert.deepEqual(await launcher.typeNames(["task", "task", "no_such_type"]), { task: "Task" });

      // Changed on the web: the server tells the agent's socket, the agent tells Deck.
      await authService.setLanguage(ids.bob, "ru");
      await eventually(async () => (await launcher.poll(), launcher.state().language === "ru"), "the account language");
      assert.equal((await readConfig(configPath))?.user?.language, "ru", "kept for the next start");
      assert.deepEqual(await launcher.typeNames(["task"]), { task: "Задача" }, "the agent read the schema again in Russian");

      // The next start is in the account language before the server answers.
      await launcher.agent.stop();
      const again = deck(configPath).launcher;
      again.keys.key = /** @type {any} */ (launcher.keys).key;
      again.held = true;
      await again.boot();
      assert.equal(again.state().language, "ru");

      await authService.setLanguage(ids.bob, null);
      launcher.startAgent();
      await eventually(async () => (await launcher.poll(), launcher.state().language === null), "back to the system's language");
      assert.deepEqual(await launcher.typeNames(["task"]), { task: "Task" });
      assert.deepEqual(seen, [null, "ru", null]);
    } finally {
      await launcher.signOut();
    }
  });

  test("a key in agent.json from the old window moves to the key store on start, and Deck stays signed in", async () => {
    const configPath = await computer();
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, session);
    // As the ADR-0033 window wrote it.
    await writeConfig(configPath, { ...(await readConfig(configPath)), apiKey: session.apiKey });
    const { launcher, keys } = deck(configPath);
    await launcher.boot();
    assert.equal(launcher.state().signedIn, true);
    assert.equal(keys.key, session.apiKey);
    assert.equal((await readConfig(configPath))?.apiKey, undefined);
    await launcher.queue;
    assert.ok(launcher.agent.running, "the agent started with the moved key");
    assert.equal(launcher.agent.running?.owner, ownerHash(server, ids.ann));
    await launcher.quit();
    assert.equal(launcher.agent.running, null);
  });

  test("an unreachable server keeps the session and still starts the agent; a revoked key signs out", async () => {
    const configPath = await computer();
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, session);
    const stored = await readConfig(configPath);
    const closed = await freePort();
    await writeConfig(configPath, { ...stored, server: `http://127.0.0.1:${closed}` });

    const offline = deck(configPath);
    offline.keys.key = session.apiKey;
    await offline.launcher.boot();
    const state = offline.launcher.state();
    assert.equal(state.signedIn, true);
    assert.equal(state.offline, true);
    assert.equal(state.status, "offline");
    assert.equal(state.user?.login, "ann");
    await offline.launcher.queue;
    const agent = /** @type {import("./agent-process.js").Running} */ (offline.launcher.agent.running);
    assert.ok(agent, "the agent starts without the server");
    assert.equal((await agentCall(agent.base, agent.token, "GET", "/status")).connected, false);
    const projects = await offline.launcher.projects();
    assert.equal(!projects.ok && projects.code, "network");
    assert.equal(offline.launcher.state().signedIn, true, "a network error is not a sign-out");
    await offline.launcher.quit();

    // Back on the real server, with the key revoked elsewhere.
    await writeConfig(configPath, { ...stored });
    await api(server, session.apiKey, "DELETE", `/api/auth/api-keys/${session.apiKeyId}`);
    const revoked = deck(configPath);
    revoked.keys.key = session.apiKey;
    await revoked.launcher.boot();
    await revoked.launcher.queue;
    assert.equal(revoked.launcher.state().signedIn, false);
    assert.equal(revoked.launcher.status(), "signedOut");
    assert.equal(revoked.keys.key, null);
    assert.equal(revoked.launcher.agent.running, null);
  });

  test("a key revoked while the agent runs: the agent reports it, Deck shows signed out and does not restart it", async () => {
    const configPath = await computer();
    const { launcher } = deck(configPath);
    assert.equal((await launcher.signIn({ server, login: "bob", password: "bob-password-1" })).ok, true);
    const running = /** @type {import("./agent-process.js").Running} */ (launcher.agent.running);
    await eventually(async () => (await launcher.poll()).connected, "the agent to connect");
    const cfg = await readConfig(configPath);
    let starts = 0;
    launcher.agent.on("ready", () => starts++);
    const signedOut = new Promise((resolve) => launcher.on("change", () => launcher.status() === "signedOut" && resolve(undefined)));
    // Revoked from the web client: the server closes the agent's connection, and its next call gets a 401.
    await api(server, /** @type {string} */ (launcher.session?.apiKey), "DELETE", `/api/auth/api-keys/${cfg?.apiKeyId}`);
    await agentCall(running.base, running.token, "GET", "/software?project=" + ids.moon).catch(() => null);
    await signedOut;
    await eventually(async () => exitedOf(running), "the agent to exit");
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(starts, 0, "not restarted");
    assert.equal(launcher.agent.running, null);
  });

  test("an old detached agent holding the port is asked to shut down, then Deck's child takes the port", async () => {
    const configPath = await computer();
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, session);
    const cfg = await readConfig(configPath);
    const token = /** @type {string} */ (cfg?.localToken);
    let stopped = false;
    // An ADR-0033 agent: detached, same token, knows POST /shutdown.
    const old = createHttpServer((req, res) => {
      if (req.headers["x-coreline-agent-token"] !== token) return void res.writeHead(401).end("{}");
      if (req.url === "/shutdown") {
        res.writeHead(202).end("{}");
        stopped = true;
        old.close();
        old.closeAllConnections();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "0.0.9", owner: ownerHash(server, ids.ann) }));
    });
    await new Promise((resolve) => old.listen(cfg?.port, "127.0.0.1", () => resolve(undefined)));
    try {
      const { launcher, keys } = deck(configPath);
      keys.key = session.apiKey;
      await launcher.boot();
      await launcher.queue;
      assert.equal(stopped, true, "the old agent was asked to stop");
      const running = /** @type {import("./agent-process.js").Running} */ (launcher.agent.running);
      assert.ok(running, "Deck's child started");
      assert.equal(running.port, cfg?.port);
      assert.equal((await agentCall(running.base, running.token, "GET", "/status")).owner, ownerHash(server, ids.ann));
      await launcher.quit();
    } finally {
      if (!stopped) {
        old.close();
        old.closeAllConnections();
      }
    }
  });

  test("an explicit cachePath shared by two users is emptied by the agent for the second, and removed by Deck", async () => {
    const configPath = await computer();
    const shared = join(dirname(configPath), "shared", "cache.sqlite");
    /** @param {string} login @param {string} password */
    const startAs = async (login, password) => {
      const session = await openSession(server, login, password);
      await writeSession(configPath, session);
      await writeConfig(configPath, { ...(await readConfig(configPath)), cachePath: "shared/cache.sqlite" });
      return childAgent(configPath, session.apiKey);
    };
    // Without Deck's sign-in: the agent itself checks the owner recorded in the cache.
    const ann = await startAs("ann", "ann-password-1");
    const a = ann.running;
    await eventually(async () => (await agentCall(a.base, a.token, "GET", "/views/my_tasks").catch(() => null))?.records?.length === 1, "Ann's view");
    await agentCall(a.base, a.token, "PUT", "/context", { type: "task", id: ids.annTask });
    assert.equal((await ann.agent.stop())?.graceful, true);
    const bob = await startAs("bob", "bob-password-1");
    const b = bob.running;
    await assert.rejects(() => agentCall(b.base, b.token, "GET", `/records/task/${ids.annTask}`), (error) => error instanceof ApiError && error.status === 404);
    assert.deepEqual(await agentCall(b.base, b.token, "GET", "/context"), { type: null, id: null });
    await eventually(async () => (await agentCall(b.base, b.token, "GET", "/views/my_tasks").catch(() => null))?.records?.length === 1, "Bob's view");
    assert.deepEqual((await agentCall(b.base, b.token, "GET", "/views/my_tasks")).records.map((/** @type {{ id: number }} */ r) => r.id), [ids.bobTask]);
    await bob.agent.stop();

    // With Deck: sign-out removes the shared file.
    const { launcher } = deck(configPath);
    assert.equal((await launcher.signIn({ server, login: "bob", password: "bob-password-1" })).ok, true);
    assert.equal(await exists(shared), true);
    assert.equal((await launcher.signOut()).ok, true);
    assert.equal(await exists(shared), false);
  });

  test("offline, a stored user counts only for the key it was written with", async () => {
    const closed = await freePort();
    const offlineServer = `http://127.0.0.1:${closed}`;
    const ann = await openSession(server, "ann", "ann-password-1");
    const bob = await openSession(server, "bob", "bob-password-1");
    /** @param {string} key @param {Record<string, unknown>} extra */
    const ownerOf = async (key, extra) => {
      const configPath = await computer();
      await writeSession(configPath, ann);
      await writeConfig(configPath, { ...(await readConfig(configPath)), server: offlineServer, ...extra });
      const { agent, running } = await childAgent(configPath, key);
      try {
        return running.owner;
      } finally {
        await agent.stop();
      }
    };
    assert.equal(await ownerOf(ann.apiKey, {}), ownerHash(offlineServer, ids.ann), "the key Deck stored with the user");
    // Another key handed over; user and keyHash still describe Ann's key.
    assert.equal(await ownerOf(bob.apiKey, {}), agentOwnerHash(offlineServer, keyIdentity(bob.apiKey)));
    assert.equal(await ownerOf(ann.apiKey, { keyHash: undefined }), agentOwnerHash(offlineServer, keyIdentity(ann.apiKey)), "no hash, no trust");
  });

  test("an agent whose key the server refuses at start reports unauthorized and is not restarted", async () => {
    const configPath = await computer();
    const session = await openSession(server, "ann", "ann-password-1");
    await writeSession(configPath, session);
    await api(server, session.apiKey, "DELETE", `/api/auth/api-keys/${session.apiKeyId}`);
    const agent = new AgentProcess({ configPath });
    toStop.push(agent);
    let unauthorized = 0;
    agent.on("unauthorized", () => unauthorized++);
    // The agent may report ready before its sync meets the 401, or exit before.
    await agent.start(session.apiKey).catch((error) => assert.ok(error instanceof ApiError, String(error)));
    await eventually(async () => unauthorized === 1, "the unauthorized event");
    await eventually(async () => agent.child === null, "the agent to exit");
    assert.equal(agent.restartTimer, null);
    const log = await readFile(join(dirname(configPath), "agent.log"), "utf8");
    assert.match(log, /refused the API key \(401\)/);
    assert.equal(log.includes(session.apiKey), false, "the key is never logged");
  });

  test("an account with a second factor signs in with its code or a recovery code (ADR-0114)", async () => {
    await authService.createUser({ login: "cat", name: "Cat", password: "cat-password-1" });
    const signedIn = /** @type {{ token: string }} */ (await api(server, null, "POST", "/api/auth/login", { login: "cat", password: "cat-password-1", returnToken: true }));
    const setup = /** @type {{ secret: string }} */ (await api(server, signedIn.token, "POST", "/api/auth/2fa/setup", { password: "cat-password-1" }));
    const key = /** @type {Buffer} */ (base32Decode(setup.secret));
    const enabled = /** @type {{ recoveryCodes: string[] }} */ (await api(server, signedIn.token, "POST", "/api/auth/2fa/enable", { code: hotp(key, totpStep()) }));
    await api(server, signedIn.token, "POST", "/api/auth/logout");

    await assert.rejects(() => openSession(server, "cat", "cat-password-1"), (error) => error instanceof ApiError && error.code === TWO_FACTOR_REQUIRED);
    await assert.rejects(() => openSession(server, "cat", "cat-password-1", null, "000000"), (error) => error instanceof ApiError && error.code === "wrong_code");
    const session = await openSession(server, "cat", "cat-password-1", null, ` ${enabled.recoveryCodes[0]} `);
    assert.equal(session.user.login, "cat");
    assert.equal((await whoami(server, session.apiKey)).user.login, "cat", "the stored key works without a second factor");
    await assert.rejects(() => openSession(server, "cat", "cat-password-1", null, String(enabled.recoveryCodes[0])), (error) => error instanceof ApiError && error.code === "wrong_code", "a recovery code works once");

    // A studio that requires a second factor: an account without one sets it up in the browser first, and no key is made.
    const admin = /** @type {{ token: string }} */ (await authService.login("admin", "admin-password"));
    await authService.createUser({ login: "dan", name: "Dan", password: "dan-password-1" });
    await api(server, admin.token, "PUT", "/api/admin/auth/policy", { twoFactor: "everyone" });
    try {
      await assert.rejects(() => openSession(server, "dan", "dan-password-1"), (error) => error instanceof ApiError && error.code === "two_factor_setup_required");
    } finally {
      await api(server, admin.token, "PUT", "/api/admin/auth/policy", { twoFactor: "optional" });
    }
  });
});
