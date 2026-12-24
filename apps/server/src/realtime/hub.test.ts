import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { AuthService, type User } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, type WriteOp } from "../data/write.ts";
import { queryIds } from "../data/query.ts";
import { appendEvents, notifyEvents } from "../journal.ts";
import { RealtimeHub } from "./hub.ts";

type Msg = { t: string; [k: string]: unknown };

/** A test client that queues server messages and waits for the next one matching a predicate. */
class Client {
  readonly ws: WebSocket;
  readonly inbox: Msg[] = [];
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
      this.ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      this.ws.once("error", reject);
    });
  }

  send(m: unknown): void {
    this.ws.send(JSON.stringify(m));
  }

  next(pred: (m: Msg) => boolean = () => true, timeoutMs = 3000): Promise<Msg> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no matching message within ${timeoutMs} ms; inbox: ${JSON.stringify(this.inbox)}`)), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }

  /** The next delta that carries a change for the given subscription. */
  delta(sub: string, timeoutMs?: number): Promise<Msg> {
    return this.next((m) => m.t === "delta" && (m.changes as Array<{ sub: string }>).some((c) => c.sub === sub), timeoutMs);
  }

  drain(): void {
    this.inbox.length = 0;
  }

  close(): void {
    this.ws.close();
  }
}

const changesOf = (m: Msg, sub: string) =>
  (m.changes as Array<{ sub: string; op: string; id: number; record?: { fields: Record<string, unknown> } }>).filter((c) => c.sub === sub);

describe("realtime views", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let schema: LoadedSchema;
  let url = "";
  const tokens: Record<string, string> = {};
  const users: Record<string, User> = {};
  const P = { type: "project", id: 1 };
  const clients: Client[] = [];
  const connect = async (who: string) => {
    const c = new Client(url, tokens[who]!);
    clients.push(c);
    await c.opened();
    await c.next((m) => m.t === "hello");
    return c;
  };
  const write = (ops: WriteOp[]) => applyBatch(db.pool, schema, users.admin!.id, ops);
  let task1 = { id: 0, version: 0 };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "S", statuses: ["wtg", "ip", "fin"].map((k) => ({ key: k, label: k })) });
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "entity", label: "Shot", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "task", { key: "assignees", label: "Assignees", type: "multi_entity", filterable: true, settings: { targets: ["person"] } });
    await meta.createField(null, "task", { key: "cost", label: "Cost", type: "number" });
    schema = await meta.load();

    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    users.admin = await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const w = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "P" } },
      { op: "create", type: "person", fields: {} },
      { op: "create", type: "shot", fields: { project: P, code: "sh010" } },
      { op: "create", type: "shot", fields: { project: P, code: "sh020" } },
      { op: "create", type: "task", fields: { project: P, name: "t1", status: "wtg", entity: { type: "shot", id: 1 }, cost: 5 } },
    ]);
    task1 = w.records[4]!;
    users.ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1", person: { type: "person", id: w.records[1]!.id } });
    await perms.saveRole("artist", "Artist", [
      { entityType: "task", ops: ["view"], where: { field: "assignees", op: "contains", value: { me: true } }, fields: { view: ["name", "status"] } },
    ]);
    await perms.assignRole("artist", { userId: users.ann.id });

    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
  });
  after(async () => {
    for (const c of clients) c.close();
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("rejects connections without a valid token", async () => {
    await assert.rejects(new Client(url, "cts_bogus").opened(), /401/);
  });

  test("a view starts with its ids and receives upserts and removes as records change", async () => {
    const c = await connect("admin");
    c.send({ t: "sub", sub: "ip", type: "task", filter: { field: "status", op: "is", value: "ip" } });
    const view = await c.next((m) => m.t === "view");
    assert.deepEqual(view.ids, []);

    const t0 = performance.now();
    await write([{ op: "update", type: "task", id: task1.id, version: task1.version, fields: { status: "ip" } }]);
    task1.version += 1;
    const up = await c.delta("ip");
    const latency = performance.now() - t0;
    assert.deepEqual(changesOf(up, "ip").map((x) => [x.op, x.id]), [["upsert", task1.id]]);
    assert.equal(changesOf(up, "ip")[0]!.record!.fields.status, "ip");
    assert.ok(latency < 300, `delivered in ${latency.toFixed(0)} ms (budget 300 ms)`);

    await write([{ op: "update", type: "task", id: task1.id, version: task1.version, fields: { status: "fin" } }]);
    task1.version += 1;
    assert.deepEqual(changesOf(await c.delta("ip"), "ip").map((x) => [x.op, x.id]), [["remove", task1.id]]);

    const created = await write([{ op: "create", type: "task", fields: { project: P, name: "t2", status: "ip" } }]);
    const t2 = created.records[0]!;
    assert.deepEqual(changesOf(await c.delta("ip"), "ip").map((x) => [x.op, x.id]), [["upsert", t2.id]]);
    await write([{ op: "delete", type: "task", id: t2.id, version: t2.version }]);
    assert.deepEqual(changesOf(await c.delta("ip"), "ip").map((x) => [x.op, x.id]), [["remove", t2.id]]);
    c.close();
  });

  test("deltas respect the reader's permissions and hide fields", async () => {
    const ann = await connect("ann");
    ann.send({ t: "sub", sub: "mine", type: "task" });
    assert.deepEqual((await ann.next((m) => m.t === "view")).ids, []);
    // A change to a task Ann cannot see produces nothing for her view.
    await write([{ op: "update", type: "task", id: task1.id, version: task1.version, fields: { name: "renamed" } }]);
    task1.version += 1;
    await ann.next((m) => m.t === "seq");
    // Assigning her makes it appear, without the hidden cost field.
    await write([{ op: "update", type: "task", id: task1.id, version: task1.version, fields: { assignees: [users.ann!.person!] } }]);
    task1.version += 1;
    const d = changesOf(await ann.delta("mine"), "mine");
    assert.equal(d[0]!.op, "upsert");
    assert.deepEqual(Object.keys(d[0]!.record!.fields).sort(), ["created_at", "id", "name", "project", "status", "updated_at"]);
    // Unassigning removes it.
    await write([{ op: "update", type: "task", id: task1.id, version: task1.version, fields: { assignees: [] } }]);
    task1.version += 1;
    assert.equal(changesOf(await ann.delta("mine"), "mine")[0]!.op, "remove");
    // Hidden fields cannot be used in a subscription filter.
    ann.send({ t: "sub", sub: "bad", type: "task", filter: { field: "cost", op: "gt", value: 1 } });
    assert.match(String((await ann.next((m) => m.t === "error")).message), /unknown field/);
    ann.close();
  });

  test("views through links follow changes of the linked records", async () => {
    const c = await connect("admin");
    c.send({ t: "sub", sub: "sh020", type: "task", filter: { field: "entity.code", op: "is", value: "sh020" } });
    assert.deepEqual((await c.next((m) => m.t === "view")).ids, []);
    // Renaming the shot moves task1 into the view without any change to the task itself.
    await write([{ op: "update", type: "shot", id: 1, version: 1, fields: { code: "sh020" } }]);
    assert.deepEqual(changesOf(await c.delta("sh020"), "sh020").map((x) => [x.op, x.id]), [["upsert", task1.id]]);
    await write([{ op: "update", type: "shot", id: 1, version: 2, fields: { code: "sh010" } }]);
    assert.deepEqual(changesOf(await c.delta("sh020"), "sh020").map((x) => [x.op, x.id]), [["remove", task1.id]]);
    c.close();
  });

  test("catch-up after a dropped connection sends the new id list and only changed records", async () => {
    const c1 = await connect("admin");
    c1.send({ t: "sub", sub: "all", type: "task", sort: [{ field: "name" }] });
    const v1 = await c1.next((m) => m.t === "view");
    const since = v1.seq as number;
    c1.close();

    const created = await write([{ op: "create", type: "task", fields: { project: P, name: "a-new", status: "wtg" } }]);
    await write([{ op: "update", type: "task", id: task1.id, version: task1.version, fields: { name: "zz" } }]);
    task1.version += 1;

    const c2 = await connect("admin");
    c2.send({ t: "sub", sub: "all", type: "task", sort: [{ field: "name" }], since });
    const v2 = await c2.next((m) => m.t === "view");
    assert.deepEqual(v2.ids, [created.records[0]!.id, task1.id], "ordered by name, deleted task gone");
    const d = changesOf(await c2.delta("all"), "all");
    assert.deepEqual(d.map((x) => x.id).sort((a, b) => a - b), [task1.id, created.records[0]!.id].sort((a, b) => a - b));
    // The catch-up ends with a notice, after its records (ADR-0057).
    const done = await c2.next((m) => m.t === "caught_up");
    assert.equal(done.sub, "all");
    assert.ok((done.seq as number) >= (v2.seq as number));
    c2.close();
  });

  test("a large gap asks the client to reload", async () => {
    const c = await connect("admin");
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await appendEvents(client, null, Array.from({ length: 10_050 }, () => ({ entityType: "nothing", entityId: 1, op: "update" as const, projectId: null, changes: {} })));
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    c.send({ t: "sub", sub: "old", type: "task", since: 1 });
    const reload = await c.next((m) => m.t === "reload");
    assert.equal(reload.sub, "old");
    assert.equal(reload.code, "catch_up");
    c.close();
  });

  test("subscribing during a stream of writes ends with exactly the right view", async () => {
    const c = await connect("admin");
    let stop = false;
    const writer = (async () => {
      for (let i = 0; !stop && i < 200; i++) {
        await write([{ op: "create", type: "task", fields: { project: P, name: `w${i}`, status: i % 2 ? "ip" : "wtg" } }]);
      }
    })();
    await new Promise((r) => setTimeout(r, 30));
    c.send({ t: "sub", sub: "live", type: "task", filter: { field: "status", op: "is", value: "ip" } });
    const view = await c.next((m) => m.t === "view");
    const ids = new Set(view.ids as number[]);
    await new Promise((r) => setTimeout(r, 100));
    stop = true;
    await writer;
    // Apply every delta that arrives until the hub has processed the last write.
    const head = Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);
    for (;;) {
      const m = await c.next((x) => x.t === "delta" || x.t === "seq");
      if (m.t === "delta") for (const ch of changesOf(m, "live")) ch.op === "upsert" ? ids.add(ch.id) : ids.delete(ch.id);
      if ((m.seq as number) >= head) break;
    }
    const truth = await queryIds(db.pool, schema, { type: "task", filter: { field: "status", op: "is", value: "ip" } });
    assert.deepEqual([...ids].sort((a, b) => a - b), truth.sort((a, b) => a - b));
    c.close();
  });

  test("project configuration saves reach the readers who may read that configuration", async () => {
    const admin = await connect("admin");
    const ann = await connect("ann");
    const save = async (projectId: number | null) => {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        const { last } = await appendEvents(client, users.admin!.id, [{ entityType: "_pipeline", entityId: projectId ?? 0, op: "update", projectId, changes: { version: [null, 1] } }]);
        await notifyEvents(client, last);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    await save(P.id);
    assert.deepEqual(await admin.next((m) => m.t === "pipeline"), { t: "pipeline", project: P.id });
    // Ann cannot see the project, so she hears only about the studio configuration.
    await save(null);
    assert.deepEqual(await admin.next((m) => m.t === "pipeline"), { t: "pipeline", project: null });
    assert.deepEqual(await ann.next((m) => m.t === "pipeline"), { t: "pipeline", project: null });
    admin.close();
    ann.close();
  });

  test("deactivating a user closes their open sockets", async () => {
    const auth = new AuthService(db.pool);
    const u = await auth.createUser({ login: "temp", name: "Temp", password: "temp-password-1", isAdmin: true });
    const token = (await auth.login("temp", "temp-password-1"))!.token;
    const c = new Client(url, token);
    clients.push(c);
    await c.opened();
    const closed = new Promise<number>((resolve) => c.ws.once("close", (code) => resolve(code)));
    await db.pool.query("UPDATE users SET active = false WHERE id = $1", [u.id]);
    await db.pool.query("UPDATE permissions_version SET version = version + 1");
    await write([{ op: "create", type: "task", fields: { project: P, name: "wake the hub" } }]);
    assert.equal(await closed, 4401);
  });

  test("permission changes ask affected views to reload", async () => {
    const ann = await connect("ann");
    ann.send({ t: "sub", sub: "mine", type: "task" });
    await ann.next((m) => m.t === "view");
    await new PermissionService(db.pool).saveRole("artist", "Artist", [{ entityType: "task", ops: ["view"] }]);
    // The version check runs with the next batch of events.
    await write([{ op: "create", type: "task", fields: { project: P, name: "trigger" } }]);
    const reload = await ann.next((m) => m.t === "reload");
    assert.equal(reload.sub, "mine");
    assert.equal(reload.code, "access");
    ann.close();
  });

  test("a schema change reloads only the views that read a touched type (ADR-0060)", async () => {
    const c = await connect("admin");
    c.send({ t: "sub", sub: "shots", type: "shot" });
    c.send({ t: "sub", sub: "via", type: "task", filter: { field: "entity.code", op: "is", value: "sh010" } });
    c.send({ t: "sub", sub: "people", type: "person" });
    const views = new Map<string, Msg>();
    while (views.size < 3) {
      const v = await c.next((m) => m.t === "view" && !views.has(m.sub as string));
      views.set(v.sub as string, v);
    }
    assert.deepEqual(views.get("via")!.types, ["task", "shot"], "the view tells which types it reads");
    assert.deepEqual(views.get("people")!.types, ["person"]);
    const meta = new MetaService(db.pool);
    await meta.createField(null, "shot", { key: "lens", label: "Lens", type: "text" });
    schema = await meta.load();
    const notice = await c.next((m) => m.t === "schema");
    assert.deepEqual(notice.types, ["shot"]);
    assert.equal(typeof (notice.typeVersions as Record<string, number>).shot, "number");
    const reloaded = new Set<string>();
    while (reloaded.size < 2) reloaded.add((await c.next((m) => m.t === "reload" && !reloaded.has(m.sub as string))).sub as string);
    assert.deepEqual([...reloaded].sort(), ["shots", "via"]);
    // The person view stayed live: it gets the next person as a delta, and it was never asked to reload.
    const w = await write([{ op: "create", type: "person", fields: {} }]);
    assert.deepEqual(changesOf(await c.delta("people"), "people").map((x) => [x.op, x.id]), [["upsert", w.records[0]!.id]]);
    assert.equal(c.inbox.some((m) => m.t === "reload" && m.sub === "people"), false);
    c.close();
  });

  test("views by a query field follow the records it counts and get columns_stale (ADR-0070)", async () => {
    const meta = new MetaService(db.pool);
    await meta.createField(null, "shot", { key: "n_tasks", label: "Tasks", settings: { query: { type: "task", via: "entity", op: "count" } } } as never);
    schema = await meta.load();
    const c = await connect("admin");
    c.send({ t: "sub", sub: "busy", type: "shot", filter: { field: "n_tasks", op: "gte", value: 1 }, sort: [{ field: "n_tasks", dir: "desc" }] });
    const shots = (await c.next((m) => m.t === "view" && m.sub === "busy")).ids as number[];
    assert.ok(shots.length >= 1);
    const empty = await queryIds(db.pool, schema, { type: "shot", filter: { field: "n_tasks", op: "is", value: 0 } });
    assert.ok(empty.length >= 1);
    // A new task on an empty shot brings the shot into the view, with no change to the shot itself.
    await write([{ op: "create", type: "task", fields: { project: P, name: "qf", entity: { type: "shot", id: empty[0]! } } }]);
    const moved = await c.next((m) => (m.t === "delta" && changesOf(m, "busy").some((x) => x.op === "upsert" && x.id === empty[0])) || (m.t === "view" && m.sub === "busy" && (m.ids as number[]).includes(empty[0]!)));
    assert.ok(moved);
    const stale = await c.next((m) => m.t === "columns_stale" && m.sub === "busy");
    assert.deepEqual(stale.types, ["task"]);
    // The upserted record carries no value: the client keeps its own and re-reads it after the notice.
    if (moved.t === "delta") assert.equal("n_tasks" in (changesOf(moved, "busy").find((x) => x.id === empty[0]) as unknown as { record: { fields: object } }).record.fields, false);
    // An edit of the shot itself: its delta has no value, so the notice names the row.
    const shot = (await queryIds(db.pool, schema, { type: "shot", onlyIds: [empty[0]!] }))[0]!;
    const row = (await db.pool.query("SELECT version FROM e_shot WHERE id = $1", [shot])).rows[0];
    await write([{ op: "update", type: "shot", id: shot, version: Number(row.version), fields: { code: "renamed" } }]);
    const own = await c.next((m) => m.t === "columns_stale" && m.sub === "busy" && Array.isArray(m.ids), 4000);
    assert.deepEqual(own.ids, [shot]);
    // Panel counts over the shot's own query field (a section on `n_tasks`, no path) go stale with the tasks it counts.
    c.send({ t: "sub", sub: "panel", type: "shot", filter: { field: "id", op: "is", value: 0 }, aggregates: {} });
    await c.next((m) => m.t === "view" && m.sub === "panel");
    await write([{ op: "create", type: "task", fields: { project: P, name: "qf panel", entity: { type: "shot", id: shot } } }]);
    await c.next((m) => m.t === "aggregates_stale" && m.sub === "panel", 4000);
    await meta.retireField(null, "shot", "n_tasks");
    schema = await meta.load();
    c.close();
  });

  test("row-local formula values ride in deltas, catch-up and the write answer, per reader; filters on them in memory (ADR-0093)", async () => {
    const meta = new MetaService(db.pool);
    await meta.createField(null, "task", { key: "double", label: "Double", settings: { formula: "cost * 2" } } as never);
    await meta.createField(null, "task", { key: "quad", label: "Quad", settings: { formula: "double * 2" } } as never);
    await meta.createField(null, "task", { key: "label", label: "Label", settings: { formula: "name & \"!\"" } } as never);
    schema = await meta.load();
    // A reader who sees the formulas but not the cost they read: null for those, the value for the one over the name.
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    const bea = await auth.createUser({ login: "bea", name: "Bea", password: "bea-password-1" });
    await perms.saveRole("lead", "Lead", [{ entityType: "task", ops: ["view"], fields: { view: ["name", "double", "quad", "label"] } }]);
    await perms.assignRole("lead", { userId: bea.id });
    tokens.bea = (await auth.login("bea", "bea-password-1"))!.token;
    const row = async () => Number((await db.pool.query("SELECT version FROM e_task WHERE id = $1", [task1.id])).rows[0].version);
    // Earlier tests may have renamed the task.
    const label = `${(await db.pool.query("SELECT data->>'name' AS n FROM e_task WHERE id = $1", [task1.id])).rows[0].n}!`;

    const c = await connect("admin");
    // The hub notices the new role with the next batch; views start after that.
    await write([{ op: "create", type: "person", fields: {} }]);
    await c.next((m) => m.t === "seq" || m.t === "delta");
    const b = await connect("bea");
    c.send({ t: "sub", sub: "dear", type: "task", filter: { field: "double", op: "gt", value: 100 } });
    const start = await c.next((m) => m.t === "view" && m.sub === "dear");
    assert.equal((start.ids as number[]).includes(task1.id), false);
    b.send({ t: "sub", sub: "all", type: "task" });
    await b.next((m) => m.t === "view" && m.sub === "all");

    // The write answer carries the values the evaluator gives, nested formulas included.
    const w = await write([{ op: "update", type: "task", id: task1.id, version: await row(), fields: { cost: 60 } }]);
    assert.deepEqual([w.records[0]!.fields.double, w.records[0]!.fields.quad, w.records[0]!.fields.label], [120, 240, label]);
    // cost 5 → 60: judged in memory, the row comes in with its values and no columns_stale for it.
    const d = await c.delta("dear");
    const up = changesOf(d, "dear").find((x) => x.id === task1.id)!;
    assert.equal(up.op, "upsert");
    assert.deepEqual([up.record!.fields.double, up.record!.fields.quad], [120, 240]);
    const bd = changesOf(await b.delta("all"), "all").find((x) => x.id === task1.id)!;
    assert.equal(bd.record!.fields.cost, undefined);
    assert.deepEqual([bd.record!.fields.double, bd.record!.fields.quad, bd.record!.fields.label], [null, null, label]);

    // An empty result is an explicit null, so a client does not keep the old value; the row leaves the filtered view.
    await write([{ op: "update", type: "task", id: task1.id, version: await row(), fields: { cost: null } }]);
    const gone = await c.delta("dear");
    assert.deepEqual(changesOf(gone, "dear").map((x) => x.op), ["remove"]);
    const cleared = changesOf(await b.delta("all"), "all").find((x) => x.id === task1.id)!;
    assert.ok("double" in cleared.record!.fields && cleared.record!.fields.double === null);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(c.inbox.some((m) => m.t === "columns_stale" && m.sub === "dear"), false);

    // Catch-up: a re-subscription with `since` brings the changed records stamped.
    const since = Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);
    await write([{ op: "update", type: "task", id: task1.id, version: await row(), fields: { cost: 7 } }]);
    await c.delta("dear").catch(() => null);
    c.send({ t: "sub", sub: "again", type: "task", since });
    await c.next((m) => m.t === "view" && m.sub === "again");
    const caught = changesOf(await c.delta("again"), "again").find((x) => x.id === task1.id)!;
    assert.deepEqual([caught.record!.fields.double, caught.record!.fields.quad], [14, 28]);

    // The values equal what a fresh read gives.
    const read = await app.inject({ method: "POST", url: "/api/query", headers: { authorization: `Bearer ${tokens.admin}` }, payload: { type: "task", filter: { field: "id", op: "is", value: task1.id } } });
    const fresh = read.json().records[0].fields;
    assert.deepEqual([fresh.double, fresh.quad, fresh.label], [caught.record!.fields.double, caught.record!.fields.quad, caught.record!.fields.label]);

    await write([{ op: "update", type: "task", id: task1.id, version: await row(), fields: { cost: 5 } }]);
    await meta.retireField(null, "task", "quad");
    await meta.retireField(null, "task", "double");
    await meta.retireField(null, "task", "label");
    schema = await meta.load();
    c.close();
    b.close();
  });

  test("formulas through links: an edit of the row names it in columns_stale, a filter on one is judged in SQL (ADR-0093)", async () => {
    const meta = new MetaService(db.pool);
    await meta.createField(null, "task", { key: "shot_code", label: "Shot code", settings: { formula: "entity.code" } } as never);
    schema = await meta.load();
    const c = await connect("admin");
    c.send({ t: "sub", sub: "codes", type: "task", filter: { field: "shot_code", op: "is", value: "sh010b" } });
    const start = (await c.next((m) => m.t === "view" && m.sub === "codes")).ids as number[];
    assert.equal(start.includes(task1.id), false);
    c.send({ t: "sub", sub: "all", type: "task" });
    await c.next((m) => m.t === "view" && m.sub === "all");
    const row = async () => Number((await db.pool.query("SELECT version FROM e_task WHERE id = $1", [task1.id])).rows[0].version);
    // A delta carries no value for it: the client re-reads the row.
    await write([{ op: "update", type: "task", id: task1.id, version: await row(), fields: { cost: 6 } }]);
    const d = changesOf(await c.delta("all"), "all").find((x) => x.id === task1.id)!;
    assert.equal("shot_code" in d.record!.fields, false);
    const own = await c.next((m) => m.t === "columns_stale" && m.sub === "all" && Array.isArray(m.ids) && (m.ids as number[]).includes(task1.id), 4000);
    assert.ok(own);
    // A formula through a link goes stale with the linked type, and a view filtered by it is sent again.
    const shotRow = (await db.pool.query("SELECT id, version FROM e_shot WHERE id = 1")).rows[0];
    await write([{ op: "update", type: "shot", id: Number(shotRow.id), version: Number(shotRow.version), fields: { code: "sh010b" } }]);
    const linked = await c.next((m) => m.t === "columns_stale" && m.sub === "all" && Array.isArray(m.types) && (m.types as string[]).includes("shot"), 4000);
    assert.ok(linked);
    const again = await c.next((m) => m.t === "view" && m.sub === "codes" && (m.ids as number[]).includes(task1.id), 4000);
    assert.ok(again);
    await write([{ op: "update", type: "task", id: task1.id, version: await row(), fields: { cost: 5 } }]);
    await meta.retireField(null, "task", "shot_code");
    schema = await meta.load();
    c.close();
  });
});
