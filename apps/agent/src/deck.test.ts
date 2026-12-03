// Commands from the web client to Coreline Deck (ADR-0050): the device id, and the whole path web → server → agent.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../server/src/app.ts";
import { MetaService } from "../../server/src/meta/meta.ts";
import { AuthService } from "../../server/src/auth/auth.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { SchemaCache } from "../../server/src/api/schema-cache.ts";
import { RealtimeHub } from "../../server/src/realtime/hub.ts";
import { DeckRouter } from "../../server/src/realtime/decks.ts";
import { applyBatch } from "../../server/src/data/write.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { AgentCache } from "./cache.ts";
import { loadDevice } from "./device.ts";
import { AGENT_VERSION, COMMAND_KINDS, serverCaller, startLocalApi, TOKEN_HEADER } from "./local-api.ts";
import { Sync } from "./sync.ts";

describe("device id", () => {
  test("is created once, kept, and replaced when damaged; the name defaults to the host name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deck-device-"));
    const first = await loadDevice(dir);
    assert.match(first.device, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(first.name, hostname());
    if (process.platform !== "win32") assert.equal((await stat(join(dir, "device.json"))).mode & 0o777, 0o600);
    const again = await loadDevice(dir, "  Render box  ");
    assert.equal(again.device, first.device);
    assert.equal(again.name, "Render box");
    await writeFile(join(dir, "device.json"), "{ not json");
    const fresh = await loadDevice(dir);
    assert.notEqual(fresh.device, first.device);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "device.json"), "utf8")), { id: fresh.device });
  });
});

describe("commands from the web reach this agent (ADR-0050)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let server = "";
  let apiKey = "";
  let session = "";
  const tasks = { mine: 0, other: 0 };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    const schema = await meta.load();
    const w = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "P" } },
      { op: "create", type: "task", fields: { project: { type: "project", id: 1 }, name: "lighting" } },
      { op: "create", type: "task", fields: { project: { type: "project", id: 1 }, name: "comp" } },
    ]);
    tasks.mine = w.records[1]!.id;
    tasks.other = w.records[2]!.id;
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    const user = await auth.createUser({ login: "artist", name: "Artist", password: "artist-password" });
    await perms.saveRole("artist", "Artist", [
      { entityType: "task", ops: ["view"] },
      { entityType: "project", ops: ["view"] },
    ]);
    await perms.assignRole("artist", { userId: user.id });
    apiKey = (await auth.createApiKey(user.id, "deck")).token;
    session = (await auth.login("artist", "artist-password"))!.token;
    const decks = new DeckRouter();
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, decks } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    server = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms, decks });
    await hub.start(app.server);
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  /** What the web client does: POST the command with the person's session. */
  const command = async (body: unknown) => {
    const res = await fetch(`${server}/api/me/decks/commands`, { method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };

  test("set_context and launch run the agent's own code paths and answer the web", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deck-e2e-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    const out = join(dir, "launched.txt");
    // A stand-in for Blender: writes the task it was started for.
    const program = { path: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(out)}, process.env.CORELINE_TASK_TYPE + " " + process.env.CORELINE_TASK_ID)`] };
    let api: Awaited<ReturnType<typeof startLocalApi>> | null = null;
    const device = await loadDevice(dir, "Test workstation");
    const sync = new Sync({
      server,
      token: apiKey,
      views: [],
      cache,
      deck: { ...device, version: AGENT_VERSION, commands: COMMAND_KINDS },
      onCommand: (kind, args, deadline) => api!.runCommand(kind, args, deadline),
    });
    api = await startLocalApi({ cache, sync, port: 0, token: "local-token", apps: { blender: program }, call: serverCaller(server, apiKey), contextPath: join(dir, "context.json"), scan: { fsRoot: dir } });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    // Plugins follow the active task on /events.
    const events = new AbortController();
    const stream = await fetch(`${base}/events`, { headers: { [TOKEN_HEADER]: "local-token" }, signal: events.signal });
    const reader = stream.body!.getReader();
    let received = "";
    const sawEvent = async (text: string) => {
      while (!received.includes(text)) received += new TextDecoder().decode((await reader.read()).value);
    };
    try {
      assert.equal((await command({ kind: "set_context", args: { task: { type: "task", id: tasks.mine } } })).body.error.code, "deck_offline");
      sync.start();
      for (let i = 0; i < 50; i++) {
        const list = (await (await fetch(`${server}/api/me/decks`, { headers: { authorization: `Bearer ${session}` } })).json()) as { decks: Array<{ device: string; name: string; commands: string[] }> };
        if (list.decks.length) {
          assert.deepEqual(list.decks.map((d) => [d.device, d.name, d.commands]), [[device.device, "Test workstation", ["launch", "set_context"]]]);
          break;
        }
        assert.ok(i < 49, "the agent did not come online");
        await new Promise((r) => setTimeout(r, 50));
      }

      const ctx = await command({ kind: "set_context", args: { task: { type: "task", id: tasks.mine } } });
      assert.equal(ctx.status, 200);
      assert.deepEqual(ctx.body.result, { type: "task", id: tasks.mine });
      assert.deepEqual(JSON.parse(await readFile(join(dir, "context.json"), "utf8")), { type: "task", id: tasks.mine });
      await sawEvent(`event: context\ndata: ${JSON.stringify({ type: "task", id: tasks.mine })}`);

      // The task is not in any of the agent's views: it is read fresh from the server, kept in memory (not in the cache,
      // which sync would not keep current), served to plugins, and the program starts with it.
      assert.equal(cache.getRecord("task", tasks.other), null);
      const launched = await command({ device: device.device, kind: "launch", args: { task: { type: "task", id: tasks.other }, program: "blender" } });
      assert.equal(launched.status, 200, JSON.stringify(launched.body));
      assert.equal(launched.body.result.app, "blender");
      assert.deepEqual(launched.body.result.task, { type: "task", id: tasks.other });
      assert.equal(cache.getRecord("task", tasks.other), null);
      const served = (await (await fetch(`${base}/records/task/${tasks.other}`, { headers: { [TOKEN_HEADER]: "local-token" } })).json()) as { fields: { name: string } };
      assert.equal(served.fields.name, "comp");
      // Past the moment the server stops waiting, nothing starts: a click repeated after a timeout opens no second copy.
      const late = await api.runCommand("launch", { task: { type: "task", id: tasks.other }, program: "blender" }, Date.now() - 1);
      assert.deepEqual(late.ok ? null : late.error.code, "timeout");
      for (let i = 0; (await readFile(out, "utf8").catch(() => "")) === ""; i++) {
        assert.ok(i < 100, "the program did not start");
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(await readFile(out, "utf8"), `task ${tasks.other}`);

      // Refusals carry the agent's code: a program the project does not use, and no program with nothing to pick.
      const notUsed = await command({ kind: "launch", args: { task: { type: "task", id: tasks.mine }, program: "maya" } });
      assert.equal(notUsed.status, 502);
      assert.equal(notUsed.body.error.code, "deck_failed");
      assert.equal(notUsed.body.error.details.code, "not_in_project");
      assert.equal((await command({ kind: "launch", args: { task: { type: "task", id: tasks.mine } } })).body.error.details.code, "program_required");
    } finally {
      events.abort();
      await api.close();
      await sync.stop();
      cache.close();
    }
    // The socket closed: the Deck is offline at once.
    for (let i = 0; ; i++) {
      const list = (await (await fetch(`${server}/api/me/decks`, { headers: { authorization: `Bearer ${session}` } })).json()) as { decks: unknown[] };
      if (list.decks.length === 0) break;
      assert.ok(i < 50, "the Deck stayed online after its socket closed");
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  test("an agent answers a command it does not know with unknown_command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "deck-old-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    const sent: string[] = [];
    const sync = new Sync({ server, token: apiKey, views: [], cache, deck: { device: "device-unknown-1", name: "x", version: "0", commands: ["launch"] }, onCommand: async (kind) => (sent.push(kind), { ok: true, result: null }) });
    // Reach into the socket handler the way the server would, with a kind this agent did not declare.
    const answers: string[] = [];
    const ws = { OPEN: 1, readyState: 1, send: (m: string) => answers.push(m) };
    await (sync as unknown as { command(ws: unknown, msg: unknown): Promise<void> }).command(ws, { t: "command", id: "cmd-unknown-01", kind: "format_disk", args: {} });
    assert.deepEqual(sent, []);
    assert.equal(JSON.parse(answers[0]!).error.code, "unknown_command");
    cache.close();
  });
});
