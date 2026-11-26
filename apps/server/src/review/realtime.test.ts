// Review subscriptions over the realtime socket (ADR-0037): snapshot, deltas by row id, catch-up by seq, access.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService } from "../files/files.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

type Msg = { t: string; [k: string]: any };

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
      const timer = setTimeout(() => reject(new Error(`no matching message within ${timeoutMs} ms; inbox: ${JSON.stringify(this.inbox).slice(0, 2000)}`)), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
  /** Waits until the server has handled everything sent so far (a ping is answered in order). */
  async settle(): Promise<void> {
    this.send({ t: "ping" });
    await this.next((m) => m.t === "pong");
  }
}

const T0 = 1_790_000_000_000;
const hex = (n: number) => n.toString(16).padStart(16, "0");
const note = (id: string, data: Record<string, unknown> = {}) => ({
  id,
  kind: "note",
  created_at: T0,
  updated_at: T0,
  data: { text: "Too dark", author: "Ann", created: T0, status: "open", ctx: null, shots: [], ...data },
});

describe("review realtime (ADR-0037)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let wsUrl = "";
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const clients: Client[] = [];
  let perms: PermissionService;

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const connect = async (who: string) => {
    const c = new Client(wsUrl, tokens[who]!);
    clients.push(c);
    await c.opened();
    await c.next((m) => m.t === "hello");
    return c;
  };
  const create = async (code: string) => {
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.project }, code } }] });
    return r.body.records[0].id as number;
  };
  const rowUrl = (id: number, row: string, field = "media") => `/api/review/version/${id}/${field}/rows/${row}`;

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "version", label: "Version", projectScoped: true });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "media", label: "Media", type: "file" });
    await meta.createField(null, "version", { key: "extra", label: "Extra", type: "file" });
    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    for (const login of ["admin", "ann", "vera", "blind", "rowcond", "linked", "later"]) await auth.createUser({ login, name: login[0]!.toUpperCase() + login.slice(1), password: `${login}-password-1`, isAdmin: login === "admin" });
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    await perms.saveRole("blind", "Blind", [{ entityType: "*", ops: ["view"], fields: { view: ["code"] } }]);
    await perms.saveRole("rowcond", "Row condition", [
      { entityType: "project", ops: ["view"] },
      { entityType: "version", ops: ["view"], where: { field: "code", op: "is", value: "open" } },
    ]);
    // Sees versions of the project named "P" only: a condition through a link.
    await perms.saveRole("linked", "Linked", [
      { entityType: "project", ops: ["view"] },
      { entityType: "version", ops: ["view"], where: { field: "project.name", op: "is", value: "P" } },
    ]);
    await perms.saveRole("later", "Later", [{ entityType: "*", ops: ["view"] }]);
    const users = new Map((await db.pool.query("SELECT id, login FROM users")).rows.map((r) => [r.login as string, Number(r.id)]));
    await perms.assignRole("editor", { userId: users.get("ann")! });
    await perms.assignRole("viewer", { userId: users.get("vera")! });
    await perms.assignRole("blind", { userId: users.get("blind")! });
    await perms.assignRole("rowcond", { userId: users.get("rowcond")! });
    await perms.assignRole("linked", { userId: users.get("linked")! });
    await perms.assignRole("later", { userId: users.get("later")! });
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "review-rt-")))]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    wsUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms, files });
    await hub.start(app.server);
    for (const login of users.keys()) tokens[login] = (await auth.login(login, `${login}-password-1`))!.token;
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }] });
    ids.project = p.body.records[0].id;
  });
  after(async () => {
    for (const c of clients) c.ws.close();
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("a subscription starts with the whole review, then gets only the changed rows by id", async () => {
    const id = await create("snapshot");
    await call("ann", "PUT", rowUrl(id, hex(1)), note(hex(1)));
    await call("ann", "PUT", rowUrl(id, hex(2)), note(hex(2), { text: "Second" }));
    const c = await connect("vera");
    c.send({ t: "review_sub", sub: "r", type: "version", id, field: "media" });
    const first = await c.next((m) => m.t === "review");
    assert.deepEqual(first.rows.map((r: { id: string }) => r.id), [hex(1), hex(2)]);
    assert.deepEqual(first.deleted, []);
    const t0 = performance.now();
    await call("ann", "PUT", rowUrl(id, hex(2)), note(hex(2), { text: "Second", replies: [{ id: hex(20), text: "ok", created: T0 + 1 }] }));
    const d = await c.next((m) => m.t === "review_delta" && m.sub === "r");
    const latency = performance.now() - t0;
    assert.deepEqual(d.rows.map((r: { id: string }) => r.id), [hex(2)], "only the changed row");
    assert.equal(d.rows[0].data.replies[0].author, "Ann");
    assert.ok(latency < 300, `delivered in ${latency.toFixed(0)} ms (budget 300 ms)`);
    // A delete arrives as a tombstone row.
    await call("ann", "DELETE", `${rowUrl(id, hex(1))}?deletedAt=${T0 + 500}`);
    const del = await c.next((m) => m.t === "review_delta" && m.sub === "r");
    assert.deepEqual(del.rows.map((r: { id: string; deleted_at: number }) => [r.id, r.deleted_at]), [[hex(1), T0 + 500]]);
    // A write that changes nothing sends nothing.
    await call("ann", "PUT", rowUrl(id, hex(2)), note(hex(2), { text: "Second" }));
    await new Promise((r) => setTimeout(r, 150));
    await c.settle();
    assert.ok(!c.inbox.some((m) => m.t === "review_delta"));
  });

  test("a review subscribed before its first write gets the first rows", async () => {
    const id = await create("empty");
    const c = await connect("vera");
    c.send({ t: "review_sub", sub: "e", type: "version", id, field: "media" });
    assert.deepEqual((await c.next((m) => m.t === "review")).rows, []);
    await call("ann", "PUT", rowUrl(id, hex(3)), note(hex(3)));
    const d = await c.next((m) => m.t === "review_delta" && m.sub === "e");
    assert.deepEqual(d.rows.map((r: { id: string }) => r.id), [hex(3)]);
  });

  test("with since, a subscription catches up with the rows changed after it, and only those", async () => {
    const id = await create("catch-up");
    await call("ann", "PUT", rowUrl(id, hex(4)), note(hex(4)));
    const seq = (await call("vera", "GET", `/api/review/version/${id}/media`)).body.seq as number;
    await call("ann", "PUT", rowUrl(id, hex(5)), note(hex(5)));
    await call("ann", "PUT", rowUrl(id, hex(4)), note(hex(4), { edited_at: T0 + 10, text: "Edited" }));
    const c = await connect("vera");
    c.send({ t: "review_sub", sub: "c", type: "version", id, field: "media", since: seq });
    const d = await c.next((m) => m.t === "review_delta" && m.sub === "c");
    assert.deepEqual(d.rows.map((r: { id: string }) => r.id).sort(), [hex(4), hex(5)]);
    assert.ok(!c.inbox.some((m) => m.t === "review" && m.sub === "c"));
  });

  test("other reviews' changes are not sent", async () => {
    const id = await create("other");
    const otherId = await create("other-2");
    const c = await connect("vera");
    c.send({ t: "review_sub", sub: "o", type: "version", id, field: "media" });
    await c.next((m) => m.t === "review");
    await call("ann", "PUT", rowUrl(id, hex(6), "extra"), note(hex(6)));
    await call("ann", "PUT", rowUrl(otherId, hex(6)), note(hex(6)));
    await call("ann", "PUT", rowUrl(id, hex(7)), note(hex(7)));
    const d = await c.next((m) => m.t === "review_delta" && m.sub === "o");
    assert.deepEqual(d.rows.map((r: { id: string }) => r.id), [hex(7)]);
    await c.settle();
    assert.ok(!c.inbox.some((m) => m.t === "review_delta"));
  });

  test("a field or record the user cannot see is refused; losing access to the record ends the subscription", async () => {
    const id = await create("open");
    await call("ann", "PUT", rowUrl(id, hex(8)), note(hex(8)));
    const blind = await connect("blind");
    blind.send({ t: "review_sub", sub: "b", type: "version", id, field: "media" });
    const err = await blind.next((m) => m.sub === "b");
    assert.equal(err.t, "error");
    assert.ok(!JSON.stringify(err).includes("Too dark"));

    const rc = await connect("rowcond");
    rc.send({ t: "review_sub", sub: "rc", type: "version", id, field: "media" });
    assert.equal((await rc.next((m) => m.sub === "rc")).t, "review");
    // The record leaves the user's row condition: a reload notice, and no more rows.
    const cur = await call("admin", "GET", `/api/records/version/${id}`);
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "version", id, version: cur.body.version, fields: { code: "closed" } }] });
    const reload = await rc.next((m) => m.sub === "rc");
    assert.equal(reload.t, "reload");
    await call("ann", "PUT", rowUrl(id, hex(9)), note(hex(9), { text: "secret" }));
    await new Promise((r) => setTimeout(r, 150));
    await rc.settle();
    assert.ok(!JSON.stringify(rc.inbox).includes("secret"));
  });
  test("several subscribers on one review all get the delta; a shot alone is a delta too", async () => {
    const id = await create("shared");
    const subs = await Promise.all(["vera", "ann", "vera"].map((who) => connect(who)));
    subs.forEach((c, i) => c.send({ t: "review_sub", sub: `s${i}`, type: "version", id, field: "media" }));
    await Promise.all(subs.map((c, i) => c.next((m) => m.t === "review" && m.sub === `s${i}`)));
    await call("ann", "PUT", rowUrl(id, hex(10)), note(hex(10)));
    const got = await Promise.all(subs.map((c, i) => c.next((m) => m.t === "review_delta" && m.sub === `s${i}`)));
    for (const d of got) assert.deepEqual(d.rows.map((r: { id: string }) => r.id), [hex(10)]);
    // A picture linked as a shot, with no row change.
    const bytes = Buffer.from("png-shot");
    const h = { authorization: `Bearer ${tokens.ann}` };
    const up = (await app.inject({ method: "POST", url: "/api/uploads", headers: h, payload: { name: "s.png", size: bytes.length, mime: "image/png" } })).json().id as string;
    await app.inject({ method: "PUT", url: `/api/uploads/${up}`, headers: { ...h, "content-type": "application/octet-stream", "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}` }, payload: bytes });
    const file = (await app.inject({ method: "POST", url: `/api/uploads/${up}/complete`, headers: h, payload: {} })).json().id as number;
    assert.equal((await call("ann", "PUT", `/api/review/version/${id}/media/shots/${hex(11)}`, { file })).status, 201);
    const shot = await subs[0]!.next((m) => m.t === "review_delta" && m.sub === "s0");
    assert.deepEqual(shot.rows, []);
    assert.match(shot.shots[hex(11)].url, /^\/api\/media\/\d+\/original\?/);
  });

  test("a deleted record, a renamed linked record and a permission change each end the subscription", async () => {
    const id = await create("lifecycle");
    await call("ann", "PUT", rowUrl(id, hex(12)), note(hex(12)));
    const vera = await connect("vera");
    vera.send({ t: "review_sub", sub: "d", type: "version", id, field: "media" });
    await vera.next((m) => m.t === "review" && m.sub === "d");
    const cur = await call("admin", "GET", `/api/records/version/${id}`);
    const del = await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "version", id, version: cur.body.version }] });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal((await vera.next((m) => m.sub === "d")).t, "reload");

    // The condition goes through the project: renaming the project ends it, with no write to the review.
    const id2 = await create("linked");
    const linked = await connect("linked");
    linked.send({ t: "review_sub", sub: "l", type: "version", id: id2, field: "media" });
    const first = await linked.next((m) => m.sub === "l");
    assert.equal(first.t, "review", JSON.stringify(first));
    const p = await call("admin", "GET", `/api/records/project/${ids.project}`);
    const renamed = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "project", id: ids.project, version: p.body.version, fields: { name: "Q" } }] });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    const gone = await linked.next((m) => m.sub === "l");
    assert.equal(gone.t, "reload");
    const p2 = await call("admin", "GET", `/api/records/project/${ids.project}`);
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "project", id: ids.project, version: p2.body.version, fields: { name: "P" } }] });

    const later = await connect("later");
    later.send({ t: "review_sub", sub: "p", type: "version", id: id2, field: "media" });
    await later.next((m) => m.t === "review" && m.sub === "p");
    await perms.saveRole("later", "Later", [{ entityType: "*", ops: ["view"], fields: { view: ["code"] } }]);
    // The permissions check runs with the next batch of events (as for views).
    await create("wake the hub");
    assert.equal((await later.next((m) => m.sub === "p")).t, "reload");
  });

  test("a since this journal never reached gets the whole review; names are shared with views", async () => {
    const id = await create("future");
    await call("ann", "PUT", rowUrl(id, hex(13)), note(hex(13)));
    const c = await connect("vera");
    c.send({ t: "review_sub", sub: "f", type: "version", id, field: "media", since: 1e12 });
    const whole = await c.next((m) => m.sub === "f");
    assert.equal(whole.t, "review");
    assert.deepEqual(whole.rows.map((r: { id: string }) => r.id), [hex(13)]);
    // unsub ends it; the same name as a view replaces it.
    c.send({ t: "unsub", sub: "f" });
    await call("ann", "PUT", rowUrl(id, hex(14)), note(hex(14)));
    c.send({ t: "review_sub", sub: "g", type: "version", id, field: "media" });
    await c.next((m) => m.t === "review" && m.sub === "g");
    c.send({ t: "sub", sub: "g", type: "version" });
    await c.next((m) => m.t === "view" && m.sub === "g");
    await call("ann", "PUT", rowUrl(id, hex(15)), note(hex(15)));
    await new Promise((r) => setTimeout(r, 150));
    await c.settle();
    assert.ok(!c.inbox.some((m) => m.t === "review_delta"));
  });
});
