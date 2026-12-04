import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "./schema-cache.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch } from "../data/write.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { DeckRouter } from "../realtime/decks.ts";

type Msg = { t: string; [k: string]: unknown };

class Client {
  readonly ws: WebSocket;
  private readonly inbox: Msg[] = [];
  private waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as Msg;
      const w = this.waiters.find((x) => x.pred(m));
      if (w) {
        this.waiters = this.waiters.filter((x) => x !== w);
        w.resolve(m);
      } else this.inbox.push(m);
    });
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  send(m: unknown): void {
    this.ws.send(JSON.stringify(m));
  }

  next(pred: (m: Msg) => boolean, timeoutMs = 3000): Promise<Msg> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no matching message within ${timeoutMs} ms; inbox: ${JSON.stringify(this.inbox)}`)), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }

  has(pred: (m: Msg) => boolean): boolean {
    return this.inbox.some(pred);
  }
}

describe("commands from the web to Coreline Deck (ADR-0050)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let url = "";
  const tokens: Record<string, string> = {};
  const clients: Client[] = [];
  const tasks = { hidden: 0, mine: 0 };
  const connect = async (token: string) => {
    const c = new Client(url, token);
    clients.push(c);
    await c.opened();
    await c.next((m) => m.t === "hello");
    return c;
  };
  const call = async (who: string, method: "GET" | "POST" | "PUT", path: string, payload?: unknown) => {
    const res = await app.inject({ method, url: path, ...(payload === undefined ? {} : { payload: payload as object }), headers: { authorization: `Bearer ${tokens[who]}` } });
    return { status: res.statusCode, body: res.json() };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "assignees", label: "Assignees", type: "multi_entity", filterable: true, settings: { targets: ["person"] } });
    const schema = await meta.load();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const P = { type: "project", id: 1 };
    const w = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "P" } },
      { op: "create", type: "person", fields: {} },
      { op: "create", type: "task", fields: { project: P, name: "hidden" } },
      { op: "create", type: "task", fields: { project: P, name: "mine", assignees: [{ type: "person", id: 1 }] } },
    ]);
    tasks.hidden = w.records[2]!.id;
    tasks.mine = w.records[3]!.id;
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1", person: { type: "person", id: w.records[1]!.id } });
    await perms.saveRole("artist", "Artist", [{ entityType: "task", ops: ["view"], where: { field: "assignees", op: "contains", value: { me: true } } }]);
    await perms.assignRole("artist", { userId: ann.id });

    const decks = new DeckRouter();
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, decks } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms, decks });
    await hub.start(app.server);
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    tokens.ann = (await auth.login("ann", "ann-password-1"))!.token;
    tokens.annKey = (await auth.createApiKey(ann.id, "deck")).token;
  });
  after(async () => {
    for (const c of clients) c.ws.close();
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("presence reaches only the Deck owner's connections, as deltas", async () => {
    const web = await connect(tokens.ann!);
    const other = await connect(tokens.admin!);
    assert.deepEqual((await web.next((m) => m.t === "decks")).decks, []);
    await other.next((m) => m.t === "decks");

    const agent = await connect(tokens.annKey!);
    agent.send({ t: "deck", protocol: 1, device: "ws-device-01", name: "Ann's PC", version: "0.1.0", commands: ["launch", "set_context"], later: "ignored" });
    const up = await web.next((m) => m.t === "decks" && Array.isArray(m.upserted));
    assert.deepEqual((up.upserted as Array<{ device: string; name: string }>).map((d) => [d.device, d.name]), [["ws-device-01", "Ann's PC"]]);
    assert.deepEqual((await call("ann", "GET", "/api/me/decks")).body.decks.map((d: { device: string }) => d.device), ["ws-device-01"]);
    assert.deepEqual((await call("admin", "GET", "/api/me/decks")).body.decks, []);

    // A web page opened now gets the snapshot.
    const late = await connect(tokens.ann!);
    assert.deepEqual(((await late.next((m) => m.t === "decks")).decks as Array<{ device: string }>).map((d) => d.device), ["ws-device-01"]);

    // A bad hello is refused with an error and changes nothing.
    agent.send({ t: "deck", protocol: 99, device: "ws-device-01", commands: [] });
    assert.match(String((await agent.next((m) => m.t === "error")).message), /protocol/);

    agent.ws.close();
    const down = await web.next((m) => m.t === "decks" && Array.isArray(m.removed));
    assert.deepEqual(down.removed, ["ws-device-01"]);
    assert.equal(other.has((m) => m.t === "decks" && (Array.isArray(m.upserted) || Array.isArray(m.removed))), false);
  });

  test("a command is checked against the user's permissions, delivered to their Deck, and answered over HTTP", async () => {
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "launch", args: { task: { type: "task", id: tasks.mine } } })).body.error.code, "deck_offline");

    const agent = await connect(tokens.annKey!);
    agent.send({ t: "deck", protocol: 1, device: "ws-device-02", name: "PC", version: "0.1.0", commands: ["launch", "set_context"] });
    await agent.next((m) => m.t === "decks" && Array.isArray(m.upserted));

    // A task Ann cannot see: 404, and nothing reaches the workstation.
    const hidden = await call("ann", "POST", "/api/me/decks/commands", { kind: "launch", args: { task: { type: "task", id: tasks.hidden }, program: "blender" } });
    assert.equal(hidden.status, 404);
    // Another user cannot reach Ann's Deck, even naming it.
    const admin = await call("admin", "POST", "/api/me/decks/commands", { device: "ws-device-02", kind: "launch", args: { task: { type: "task", id: tasks.mine } } });
    assert.equal(admin.status, 409);
    assert.equal(admin.body.error.code, "deck_offline");
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "set_context", args: { task: { type: "task", id: tasks.mine }, program: "blender" } })).status, 400);
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "format_disk", args: { task: { type: "task", id: tasks.mine } } })).status, 400);

    const pending = call("ann", "POST", "/api/me/decks/commands", { id: "click-0000001", kind: "launch", args: { task: { type: "task", id: tasks.mine }, program: "blender" } });
    const command = await agent.next((m) => m.t === "command");
    assert.deepEqual(command, { t: "command", id: "click-0000001", kind: "launch", args: { task: { type: "task", id: tasks.mine }, program: "blender" }, ttl: 30_000 });
    agent.send({ t: "command_result", id: "click-0000001", ok: true, result: { pid: 1234, app: "blender" } });
    const ok = await pending;
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { id: "click-0000001", device: "ws-device-02", result: { pid: 1234, app: "blender" } });

    // The same id again: the first answer, nothing sent.
    assert.deepEqual((await call("ann", "POST", "/api/me/decks/commands", { id: "click-0000001", kind: "launch", args: { task: { type: "task", id: tasks.mine }, program: "blender" } })).body, ok.body);
    assert.equal(agent.has((m) => m.t === "command"), false);

    // The Deck's refusal reaches the web with its code.
    const failing = call("ann", "POST", "/api/me/decks/commands", { kind: "set_context", args: { task: { type: "task", id: tasks.mine } } });
    const c2 = await agent.next((m) => m.t === "command");
    assert.equal(c2.ttl, 10_000);
    agent.send({ t: "command_result", id: c2.id, ok: false, error: { code: "failed", message: "disk full" } });
    const failed = await failing;
    assert.equal(failed.status, 502);
    assert.equal(failed.body.error.code, "deck_failed");
    assert.deepEqual(failed.body.error.details, { code: "failed", message: "disk full" });

    // A shot as the context (ADR-0052): refused for a Deck that did not declare launch_entity, then delivered.
    const shotArgs = { entity: { type: "task", id: tasks.mine }, program: "maya" };
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "launch", args: shotArgs })).body.error.code, "deck_unsupported");
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "launch", args: { entity: { type: "task", id: tasks.hidden } } })).status, 404);
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "launch", args: { ...shotArgs, task: { type: "task", id: tasks.mine } } })).status, 400);
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "launch", args: { program: "maya" } })).status, 400);
    assert.equal((await call("ann", "POST", "/api/me/decks/commands", { kind: "set_context", args: shotArgs })).status, 400);
    agent.send({ t: "deck", protocol: 1, device: "ws-device-02", name: "PC", version: "0.2.0", commands: ["launch", "set_context"], features: ["launch_entity"], software: [{ key: "maya", versions: ["2025"] }] });
    const declared = await agent.next((m) => m.t === "decks" && Array.isArray(m.upserted));
    assert.deepEqual((declared.upserted as Array<{ software: unknown }>)[0]!.software, [{ key: "maya", versions: ["2025"] }], "the web learns what is installed");
    const viaEntity = call("ann", "POST", "/api/me/decks/commands", { kind: "launch", args: shotArgs });
    const c3 = await agent.next((m) => m.t === "command");
    assert.deepEqual(c3.args, shotArgs);
    agent.send({ t: "command_result", id: c3.id, ok: true, result: { pid: 5 } });
    assert.equal((await viaEntity).status, 200);

    // The Deck goes away while a command waits.
    const gone = call("ann", "POST", "/api/me/decks/commands", { kind: "set_context", args: { task: { type: "task", id: tasks.mine } } });
    await agent.next((m) => m.t === "command");
    agent.ws.close();
    assert.equal((await gone).body.error.code, "deck_gone");
  });
});
