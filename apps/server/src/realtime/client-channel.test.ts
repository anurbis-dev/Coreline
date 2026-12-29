// The client channel (ADR-0098, slice 5): what a client socket hears, and above all what it never hears. Many checks
// use a marker: after a change that must send nothing, a change that must send something to the same socket; the
// marker's message has to be the next one, so nothing slipped out in between.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { applyDelta, joinView, splitView, type ClientLiveView } from "@coreline/shared";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { RealtimeHub } from "./hub.ts";
import { CLIENT_CHANNEL_PATH } from "./client-channel.ts";
import { ClientNotifier } from "../clients/notifications.ts";

const templates = new URL("../../../../templates/", import.meta.url);
type Msg = { t: string; sub?: string; [k: string]: any };

class Socket {
  readonly ws: WebSocket;
  readonly inbox: Msg[] = [];
  closed: number | null = null;
  private waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
  private closeWaiters: Array<(code: number) => void> = [];

  constructor(url: string, token: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, ...headers } });
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as Msg;
      const w = this.waiters.find((x) => x.pred(m));
      if (w) {
        this.waiters = this.waiters.filter((x) => x !== w);
        w.resolve(m);
      } else this.inbox.push(m);
    });
    this.ws.on("close", (code) => {
      this.closed = code;
      for (const fn of this.closeWaiters.splice(0)) fn(code);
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
  next(pred: (m: Msg) => boolean = () => true, timeoutMs = 4000): Promise<Msg> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no matching message within ${timeoutMs} ms; inbox: ${JSON.stringify(this.inbox)}`)), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
  /** The very next view message (badge counts, ADR-0100, are checked on their own). */
  first(timeoutMs?: number): Promise<Msg> {
    return this.next((m) => m.t !== "notifications", timeoutMs);
  }
  closedWith(timeoutMs = 4000): Promise<number> {
    if (this.closed !== null) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the socket stayed open")), timeoutMs);
      this.closeWaiters.push((code) => (clearTimeout(timer), resolve(code)));
    });
  }
}

describe("client channel", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let notifier: ClientNotifier;
  let base = "";
  const tokens: Record<string, string> = {};
  // Filled in `before` from batch results; every key is set before a test reads it.
  const ids = {} as Record<string, number>;
  const v = {} as Record<string, number>;
  const sockets: Socket[] = [];

  const call = async (who: string | null, method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const ok = <T extends { status: number; body: unknown }>(r: T, status = 200) => {
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body as Record<string, any>;
  };
  const batch = async (ops: unknown[]) => ok(await call("admin", "POST", "/api/batch", { ops })).records as Array<{ id: number; version: number }>;
  const current = async (type: string, id: number | undefined) => ok(await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "is", value: id }, limit: 1, includeDeleted: true })).records[0];
  const update = async (type: string, id: number | undefined, fields: Record<string, unknown>) => batch([{ op: "update", type, id, version: (await current(type, id)).version, fields }]);
  const trash = async (type: string, id: number | undefined, op: "delete" | "restore") => batch([{ op, type, id, version: (await current(type, id)).version }]);
  const accept = async (login: string, name: string) => {
    const r = ok(await call("admin", "POST", "/api/admin/clients", { login, name }), 201);
    const token = String(r.invite.path).split("#")[1];
    tokens[login] = ok(await call(null, "POST", "/api/client/invite/accept", { token, password: `${login}-password-1`, returnToken: true })).token;
    return Number(r.user.id);
  };
  const open = async (who: string, headers: Record<string, string> = {}) => {
    const s = new Socket(`${base}${CLIENT_CHANNEL_PATH}`, tokens[who]!, headers);
    sockets.push(s);
    await s.opened();
    await s.next((m) => m.t === "hello");
    return s;
  };
  /** Subscribes and returns the first answer (a view or gone). */
  const sub = async (s: Socket, name: string, view: ClientLiveView, target: { type?: string; id?: number | undefined } = {}, since?: number) => {
    s.send({ t: "sub", sub: name, view, ...target, ...(since !== undefined ? { since } : {}) });
    return s.next((m) => m.sub === name && (m.t === "view" || m.t === "gone" || m.t === "error"));
  };
  /** A client-visible studio reply to a group on an item: the marker that must reach that group's feedback views. */
  const reply = async (item: number | undefined, text: string, group: number | undefined) => ok(await call("admin", "POST", `/api/client-feedback/version/${item}/replies`, { text, group }), 201);
  /** Every key and string of a message, to check that a word never appears in it. */
  const words = (m: unknown) => JSON.stringify(m);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    // Driven by hand (runOnce), so each test decides when notices are written.
    notifier = new ClientNotifier({ pool: db.pool, schemas: new SchemaCache(db.pool, meta) });
    ids.admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;

    const p = await batch([
      { op: "create", type: "project", ref: "m", fields: { name: "Moon", code: "moon" } },
      { op: "create", type: "project", ref: "s", fields: { name: "Sun", code: "sun" } },
      { op: "create", type: "version", ref: "v1", fields: { project: { type: "project", ref: "m" }, code: "v001", status: "rev" } },
      { op: "create", type: "version", ref: "v2", fields: { project: { type: "project", ref: "m" }, code: "v002", status: "rev" } },
      { op: "create", type: "version", ref: "v3", fields: { project: { type: "project", ref: "m" }, code: "v003 unshared" } },
      { op: "create", type: "version", ref: "v4", fields: { project: { type: "project", ref: "m" }, code: "v004 beta only" } },
      { op: "create", type: "version", ref: "v5", fields: { project: { type: "project", ref: "s" }, code: "v005 other project" } },
    ]);
    [ids.moon, ids.sun, v.v1, v.v2, v.v3, v.v4, v.v5] = p.map((r) => r.id) as number[] as [number, number, number, number, number, number, number];
    const pl = await batch([
      { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Acme dailies", client_review: true, versions: [{ type: "version", id: v.v1 }, { type: "version", id: v.v2 }] } },
      { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Beta dailies", versions: [{ type: "version", id: v.v1 }, { type: "version", id: v.v4 }] } },
      { op: "create", type: "playlist", fields: { project: { type: "project", id: ids.moon }, code: "Acme extra", versions: [{ type: "version", id: v.v3 }] } },
    ]);
    [ids.acmeList, ids.betaList, ids.extraList] = pl.map((r) => r.id) as [number, number, number];
    ids.acme = await accept("acme", "Acme Director");
    ids.acme2 = await accept("acme2", "Acme Producer");
    ids.beta = await accept("beta", "Beta Agency");
    ids.acmeGroup = ok(await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Acme" }), 201).group.id;
    ids.betaGroup = ok(await call("admin", "POST", "/api/admin/client-groups", { project: ids.moon, name: "Beta" }), 201).group.id;
    for (const [g, u] of [
      [ids.acmeGroup, ids.acme],
      [ids.acmeGroup, ids.acme2],
      [ids.betaGroup, ids.beta],
    ]) ok(await call("admin", "PUT", `/api/admin/client-groups/${g}/members/${u}`));
    // On the client site (ADR-0098, 2026-12-25): "Acme dailies" only, ticked at creation, so both groups of Moon see it;
    // "Beta dailies" and "Acme extra" are not on the site.
  });
  after(async () => {
    for (const s of sockets) s.ws.terminate();
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("only client accounts reach the channel, and the studio socket still refuses them", async () => {
    await assert.rejects(new Socket(`${base}/api/ws`, tokens.acme!).opened(), /HTTP 403/, "the studio socket refuses a client");
    await assert.rejects(new Socket(`${base}${CLIENT_CHANNEL_PATH}`, tokens.admin!).opened(), /HTTP 403/, "a studio account has the studio socket");
    await assert.rejects(new Socket(`${base}${CLIENT_CHANNEL_PATH}`, "not-a-token").opened(), /HTTP 401/);
  });

  test("a client cannot subscribe to studio views, reviews or targets of its own choosing", async () => {
    const s = await open("acme");
    s.send({ t: "sub", sub: "a", type: "version" });
    assert.match((await s.next((m) => m.sub === "a")).message, /view must be one of/);
    s.send({ t: "sub", sub: "b", view: "records", type: "version", filter: { field: "id", op: "is", value: v.v3 } });
    assert.equal((await s.next((m) => m.sub === "b")).t, "error");
    s.send({ t: "review_sub", sub: "c", type: "version", id: v.v1, field: "media" });
    assert.equal((await s.next((m) => m.sub === "c")).t, "error");
    s.send({ t: "sub", sub: "d", view: "container" });
    assert.match((await s.next((m) => m.sub === "d")).message, /needs type and id/);
    // Unshared, in a list not on the site, another project's, and guessed: all answered `gone`, like a 404.
    assert.equal((await sub(s, "e", "feedback", { type: "version", id: v.v3 })).t, "gone");
    assert.equal((await sub(s, "f", "feedback", { type: "version", id: v.v4 })).t, "gone");
    assert.equal((await sub(s, "g", "feedback", { type: "version", id: v.v5 })).t, "gone");
    assert.equal((await sub(s, "h", "container", { type: "playlist", id: ids.betaList })).t, "gone");
    assert.equal((await sub(s, "i", "container", { type: "version", id: v.v1 })).t, "gone");
    assert.equal((await sub(s, "j", "container", { type: "playlist", id: 999_999 })).t, "gone");
    assert.equal(hub.stats().clients.subscriptions, 0, "nothing refused was kept");
    s.ws.close();
  });

  test("a view is the REST body; a reconnect with since and no change sends no body", async () => {
    const rest = ok(await call("acme", "GET", "/api/client/home"));
    assert.equal(typeof rest.seq, "number");
    const s = await open("acme");
    const first = await sub(s, "home", "home");
    const { seq: _seq, ...restBody } = rest;
    assert.deepEqual(first.body, restBody);
    const again = await sub(s, "home2", "home", {}, rest.seq);
    assert.equal(again.same, true);
    assert.equal(again.body, undefined);
    s.ws.close();
  });

  test("views carry the reader's names, as the REST routes build them (ADR-0119)", async () => {
    const ru = { "accept-language": "ru" };
    const restRu = await app.inject({ method: "GET", url: `/api/client/containers/playlist/${ids.acmeList}`, headers: { authorization: `Bearer ${tokens.acme}`, ...ru } });
    assert.equal(restRu.statusCode, 200, restRu.body);
    const s = await open("acme", ru);
    const en = await open("acme");
    const viewRu = await sub(s, "list", "container", { type: "playlist", id: ids.acmeList });
    const viewEn = await sub(en, "list", "container", { type: "playlist", id: ids.acmeList });
    const { seq: _seq, ...restBody } = restRu.json() as Record<string, unknown>;
    assert.deepEqual(viewRu.body, restBody);
    assert.match(words(viewRu.body), /Плейлист|Версии|Версия/);
    assert.doesNotMatch(words(viewEn.body), /Плейлист|Версии|Версия/);
    // A change pushed to both sockets keeps each one's language.
    await update("playlist", ids.acmeList, { description: "names check" });
    assert.doesNotMatch(words(await en.first()), /Плейлист|Версии|Версия/);
    await s.first();
    s.ws.close();
    en.ws.close();
  });

  test("studio replies and decisions reach the item's feedback view live; internal notes and other groups' threads never do", async () => {
    const acme = await open("acme");
    const beta = await open("beta");
    const fa = await sub(acme, "fb", "feedback", { type: "version", id: v.v1 });
    const fb = await sub(beta, "fb", "feedback", { type: "version", id: v.v1 });
    let acmeParts = splitView("feedback", fa.body);
    assert.deepEqual(fa.body.notes, []);
    assert.deepEqual(fb.body.notes, []);

    // An internal studio note on the item: nothing. The marker (a reply to Acme) must be the next message.
    await batch([{ op: "create", type: "note", fields: { project: { type: "project", id: ids.moon }, subject: "internal", body: "secret comp notes", about: { type: "version", id: v.v1 }, note_type: "internal" } }]);
    await reply(v.v1, "Thanks, new take tomorrow", ids.acmeGroup);
    const d = await acme.first();
    assert.equal(d.t, "delta");
    assert.equal(d.sub, "fb");
    assert.doesNotMatch(words(d), /secret comp notes|internal/);
    const notes = Object.values(d.set).filter((x: any) => x && x.text);
    assert.deepEqual(
      notes.map((n: any) => [n.text, n.author]),
      [["Thanks, new take tomorrow", { studio: true }]],
    );
    acmeParts = applyDelta(acmeParts, d as any).live;
    assert.deepEqual(joinView("feedback", acmeParts).notes, ok(await call("acme", "GET", `/api/client/items/version/${v.v1}/feedback`)).notes, "applied by key it equals a fresh GET");

    // Beta sees v1 through the same list but not Acme's thread: its first message is its own marker.
    await reply(v.v1, "Beta: noted", ids.betaGroup);
    const b = await beta.first();
    assert.equal(b.sub, "fb");
    assert.doesNotMatch(words(b), /new take tomorrow/);
    // And Acme does not hear Beta's thread: a decision by Acme's colleague is the next thing Acme hears.
    ok(await call("acme2", "PUT", `/api/client/items/version/${v.v1}/decision`, { decision: "approve" }));
    const dec = await acme.first();
    assert.doesNotMatch(words(dec), /Beta: noted/);
    assert.equal(dec.set.meta.decision.current, "approve");
    assert.deepEqual(dec.set.meta.decision.by, { name: "Acme Producer", you: false });
    // Beta sees a client decided, never who.
    const bdec = await beta.first();
    assert.deepEqual(bdec.set.meta.decision.by, { otherClient: true });
    assert.doesNotMatch(words(bdec), /Acme Producer/);

    // Turning the studio reply internal removes it from Acme's view at once.
    const replyNote = notes[0] as { id: number };
    await update("note", replyNote.id, { note_type: "internal" });
    const gone = await acme.first();
    assert.deepEqual(gone.del, [`note:${replyNote.id}`]);
    acme.ws.close();
    beta.ws.close();
  });

  test("a container view carries only shared fields; hidden field changes and other projects send nothing", async () => {
    const s = await open("acme");
    const c = await sub(s, "list", "container", { type: "playlist", id: ids.acmeList });
    const shownKeys = new Set(Object.keys(c.body.items[0].fields));
    assert.ok(!shownKeys.has("status"), "status is not shared");
    // A hidden field of a shared item, a record of another project, an unshared item: nothing.
    await update("version", v.v1, { status: "apr" });
    await update("version", v.v5, { description: "other project" });
    await update("version", v.v3, { description: "unshared" });
    // The marker: a shared field of a shared item.
    await update("version", v.v2, { description: "Shared take notes" });
    const d = await s.first();
    assert.equal(d.t, "delta");
    assert.deepEqual(Object.keys(d.set), [`item:${v.v2}`]);
    assert.equal(d.set[`item:${v.v2}`].fields.description, "Shared take notes");
    for (const k of Object.keys(d.set[`item:${v.v2}`].fields)) assert.ok(shownKeys.has(k), `${k} is a shared field`);
    assert.doesNotMatch(words(d), /other project|unshared|"apr"/);

    // A list edit: an item joins (the order moves) and leaves.
    await update("playlist", ids.acmeList, { versions: [{ type: "version", id: v.v2 }, { type: "version", id: v.v1 }, { type: "version", id: v.v4 }] });
    const joined = await s.first();
    assert.deepEqual(joined.order, [`item:${v.v2}`, `item:${v.v1}`, `item:${v.v4}`]);
    assert.deepEqual(Object.keys(joined.set), [`item:${v.v4}`]);
    await update("playlist", ids.acmeList, { versions: [{ type: "version", id: v.v1 }, { type: "version", id: v.v2 }] });
    const left = await s.first();
    assert.deepEqual(left.del, [`item:${v.v4}`]);
    s.ws.close();
  });

  test("an item restored from the Trash shows again in an open list", async () => {
    const s = await open("acme");
    await sub(s, "list", "container", { type: "playlist", id: ids.acmeList });
    await trash("version", v.v2, "delete");
    assert.deepEqual((await s.first()).del, [`item:${v.v2}`]);
    await trash("version", v.v2, "restore");
    const back = await s.first();
    assert.ok(back.set[`item:${v.v2}`], "the restored item is sent although the view did not hold it");
    s.ws.close();
  });

  test("a sharing setting narrowed while no client was connected applies to the next subscription", async () => {
    const s = await open("acme");
    const before = await sub(s, "list", "container", { type: "playlist", id: ids.acmeList });
    assert.ok("description" in before.body.items[0].fields);
    s.ws.close();
    await new Promise((r) => setTimeout(r, 200));
    const r = ok(await call("admin", "GET", "/api/admin/client-sharing"));
    const narrowed = {
      containers: r.containers.map((c: any) => ({ type: c.type, items: c.items, flag: c.flag, fields: c.fields })),
      items: Object.fromEntries(Object.entries(r.items).map(([t, x]: [string, any]) => [t, { fields: x.fields.filter((f: string) => f !== "description"), decision: x.decision ? { field: x.decision.field, approve: x.decision.approve, changes: x.decision.changes } : null }])),
      project: r.project,
      notes: r.notes,
    };
    ok(await call("admin", "PATCH", "/api/settings", { "client.sharing": narrowed }));
    // The settings event is processed by the hub with no client socket open.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const s2 = await open("acme");
    const after = await sub(s2, "list", "container", { type: "playlist", id: ids.acmeList });
    assert.ok(!("description" in after.body.items[0].fields), "the narrowed setting holds on the socket as on GET");
    ok(await call("admin", "PATCH", "/api/settings", { "client.sharing": null }));
    s2.ws.close();
  });

  test("ticking \"Show on client site\" puts a list on every group's home live; unticking ends its views", async () => {
    const s = await open("acme");
    const b = await open("beta");
    const home = await sub(s, "home", "home");
    const bhome = await sub(b, "home", "home");
    for (const h of [home, bhome]) assert.deepEqual(h.body.projects.flatMap((p: any) => p.shared.map((x: any) => x.id)), [ids.acmeList]);
    await update("playlist", ids.extraList, { client_review: true });
    for (const sock of [s, b]) {
      const added = await sock.first();
      assert.equal(added.sub, "home");
      assert.deepEqual(Object.keys(added.set), [`shared:playlist:${ids.extraList}`], "every group of the project gets the list");
      assert.doesNotMatch(words(added), /client_review/, "the flag itself is not shown to clients");
    }
    const list = await sub(s, "list", "container", { type: "playlist", id: ids.extraList });
    const fb = await sub(s, "fb", "feedback", { type: "version", id: v.v3 });
    assert.equal(list.t, "view");
    assert.equal(fb.t, "view");

    await update("playlist", ids.extraList, { client_review: false });
    const msgs = [await s.first(), await s.first(), await s.first()];
    const by = Object.fromEntries(msgs.map((m) => [m.sub, m]));
    assert.deepEqual(by.home.del, [`shared:playlist:${ids.extraList}`]);
    assert.equal(by.list.t, "gone");
    assert.equal(by.fb.t, "gone");
    assert.deepEqual((await b.first()).del, [`shared:playlist:${ids.extraList}`]);
    // Gone views stay gone: a later change to v3 sends nothing; the marker is a shared item's change.
    await update("version", v.v3, { description: "after unshare" });
    await update("playlist", ids.acmeList, { description: "marker" });
    const next = await s.first();
    assert.equal(next.sub, "home", "the home hears the shared list's change, the gone views nothing");
    assert.equal(next.set[`shared:playlist:${ids.acmeList}`].fields.description, "marker");
    assert.doesNotMatch(words(next), /after unshare/);
    s.ws.close();
    b.ws.close();
  });

  test("removal from the group prunes everything; revocation closes the socket at once", async () => {
    const beta = await open("beta");
    const home = await sub(beta, "home", "home");
    assert.equal(home.body.projects[0].shared.length, 1);
    const list = await sub(beta, "list", "container", { type: "playlist", id: ids.acmeList });
    assert.equal(list.t, "view");
    ok(await call("admin", "DELETE", `/api/admin/client-groups/${ids.betaGroup}/members/${ids.beta}`));
    const msgs = [await beta.first(), await beta.first()];
    const by = Object.fromEntries(msgs.map((m) => [m.sub, m]));
    assert.ok(by.home.del.includes(`shared:playlist:${ids.acmeList}`));
    assert.ok(by.home.del.includes(`project:${ids.moon}`), "the project goes with its last group");
    assert.equal(by.list.t, "gone");

    const acme2 = await open("acme2");
    await sub(acme2, "home", "home");
    ok(await call("admin", "POST", `/api/admin/clients/${ids.acme2}/revoke`));
    assert.equal(await acme2.closedWith(), 4401);
    await assert.rejects(new Socket(`${base}${CLIENT_CHANNEL_PATH}`, tokens.acme2!).opened(), /HTTP 401/);
  });

  test("a project in the Trash ends its views", async () => {
    const s = await open("acme");
    await sub(s, "home", "home");
    await sub(s, "list", "container", { type: "playlist", id: ids.acmeList });
    await trash("project", ids.moon, "delete");
    const msgs = [await s.first(), await s.first()];
    const by = Object.fromEntries(msgs.map((m) => [m.sub, m]));
    assert.ok(by.home.del.includes(`project:${ids.moon}`));
    assert.equal(by.list.t, "gone");
    await trash("project", ids.moon, "restore");
    const back = await s.first();
    assert.ok(back.set[`shared:playlist:${ids.acmeList}`], "restored, the share shows again");
    // A reconnect after changes sends the view whole.
    const r = await sub(s, "home2", "home", {}, 0);
    assert.ok(r.body);
    s.ws.close();
  });

  {
    const notices = async (who: string) => ok(await call(who, "GET", "/api/client/notifications"));
    /** The unread notices of a listing (it lists read ones too). */
    const unread = (r: Record<string, any>) => r.notifications.filter((x: any) => !x.read);
    const setList = async (list: number | undefined, items: Array<number | undefined>) => update("playlist", list, { versions: items.map((id) => ({ type: "version", id })) });

    test("notifications: "+"versions added to a list on the site notify its project's clients, grouped into one notice, and live", async () => {
      // Beta back in its group (an earlier test removed it); everything so far is read.
      ok(await call("admin", "PUT", `/api/admin/client-groups/${ids.betaGroup}/members/${ids.beta}`));
      await notifier.runOnce();
      for (const who of ["acme", "beta"]) ok(await call(who, "POST", "/api/client/notifications/read", { all: true }));
      const acme = await open("acme");
      await acme.next((m) => m.t === "notifications" && m.unread === 0);

      await setList(ids.acmeList, [v.v1, v.v2, v.v3]);
      await setList(ids.acmeList, [v.v1, v.v2, v.v3, v.v4, v.v5]);
      // An addition to a list not on the site notifies nobody.
      await setList(ids.betaList, [v.v1, v.v4, v.v2]);
      assert.ok((await notifier.runOnce()) >= 2);
      assert.equal((await acme.next((m) => m.t === "notifications")).unread, 1, "two edits, one notice, pushed live");

      const a = await notices("acme");
      assert.equal(a.unread, 1);
      assert.equal(unread(a).length, 1);
      const n = unread(a)[0];
      assert.equal(n.kind, "items_added");
      assert.equal(n.count, 2, "v3 and v4; v5 is another project's and never shared");
      assert.deepEqual([n.container.type, n.container.id], ["playlist", ids.acmeList]);
      assert.equal(n.container.fields.code, "Acme dailies");
      assert.doesNotMatch(words(a), /v005|Beta dailies/);

      // Beta is a group of the same project: the list is on its site too, with the same count.
      const b = await notices("beta");
      assert.deepEqual(unread(b).map((x: any) => [x.kind, x.container.id, x.count]), [["items_added", ids.acmeList, 2]]);
      assert.doesNotMatch(words(b), /v005|Beta dailies/);

      // Read: the badge goes to 0; the next addition starts a new notice.
      ok(await call("acme", "POST", "/api/client/notifications/read", { ids: [n.id] }));
      assert.equal((await acme.next((m) => m.t === "notifications")).unread, 0);
      await setList(ids.acmeList, [v.v1, v.v2]);
      await notifier.runOnce();
      assert.equal((await notices("acme")).unread, 0, "removing items notifies nobody");
      acme.ws.close();
    });

    test("notifications: "+"a studio reply notifies the thread's clients; internal notes and other groups never", async () => {
      await notifier.runOnce();
      for (const who of ["acme", "beta"]) ok(await call(who, "POST", "/api/client/notifications/read", { all: true }));
      await batch([{ op: "create", type: "note", fields: { project: { type: "project", id: ids.moon }, subject: "internal", body: "internal again", about: { type: "version", id: v.v2 }, note_type: "internal" } }]);
      await reply(v.v2, "Reply for Acme", ids.acmeGroup);
      await reply(v.v2, "Second reply for Acme", ids.acmeGroup);
      await notifier.runOnce();
      const a = await notices("acme");
      assert.deepEqual(unread(a).map((x: any) => [x.kind, x.item.id, x.count, x.container.id]), [["studio_reply", v.v2, 2, ids.acmeList]]);
      assert.equal(unread(a)[0].item.fields.code, "v002");
      assert.doesNotMatch(words(a), /internal again|Reply for Acme/, "a notice carries no note text");
      assert.equal((await notices("beta")).unread, 0, "Beta sees v2 but not Acme's thread");
      // A notice another client may not see is not readable by marking: ids of other users change nothing.
      const before = (await db.pool.query("SELECT count(*)::int AS n FROM client_notifications WHERE read_at IS NULL")).rows[0].n;
      ok(await call("beta", "POST", "/api/client/notifications/read", { ids: [unread(a)[0].id] }));
      assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM client_notifications WHERE read_at IS NULL")).rows[0].n, before);
    });

    test("notifications: "+"a list taken off the site hides its notices at once", async () => {
      await setList(ids.acmeList, [v.v1, v.v2, v.v4]);
      await notifier.runOnce();
      assert.ok(unread(await notices("acme")).some((x: any) => x.kind === "items_added"));
      await update("playlist", ids.acmeList, { client_review: false });
      const a = await notices("acme");
      assert.equal(a.unread, 0);
      assert.deepEqual(a.notifications, []);
      assert.doesNotMatch(words(a), /Acme dailies|v002/);
      await update("playlist", ids.acmeList, { client_review: true });
    });

    test("notifications: "+"the badge follows a reply made internal, counts unread notices past the latest 50, and a broken event is skipped", async () => {
      await notifier.runOnce();
      for (const who of ["acme", "beta"]) ok(await call(who, "POST", "/api/client/notifications/read", { all: true }));
      // A socket with no views: its badge still follows changes in its projects.
      const acme = await open("acme");
      await acme.next((m) => m.t === "notifications" && m.unread === 0);
      await reply(v.v2, "Reply that turns internal", ids.acmeGroup);
      await notifier.runOnce();
      assert.equal((await acme.next((m) => m.t === "notifications")).unread, 1);
      const note = Number((await db.pool.query("SELECT note_id FROM client_notes WHERE group_id = $1 ORDER BY note_id DESC LIMIT 1", [ids.acmeGroup])).rows[0].note_id);
      await update("note", note, { note_type: "internal" });
      assert.equal((await acme.next((m) => m.t === "notifications")).unread, 0, "the reply is no longer the client's, so neither is its notice");
      assert.equal((await notices("acme")).unread, 0);

      // An unread notice older than 50 read ones is still counted, so "Mark all as read" can clear it.
      await setList(ids.acmeList, [v.v1, v.v2, v.v3]);
      await notifier.runOnce();
      assert.equal((await acme.next((m) => m.t === "notifications")).unread, 1);
      await db.pool.query(
        `INSERT INTO client_notifications (user_id, kind, target_type, target_id, container_type, container_id, ids, created_at, updated_at, read_at)
         SELECT $1, 'items_added', 'playlist', $2, 'playlist', $2, ARRAY[$3::bigint], now() + g * interval '1 second', now() + g * interval '1 second', now() + g * interval '1 second' FROM generate_series(1, 55) g`,
        [ids.acme, ids.acmeList, v.v1],
      );
      const listed = await notices("acme");
      assert.equal(listed.notifications.length, 50);
      assert.equal(unread(listed).length, 0, "the latest 50 are all read");
      assert.equal(listed.unread, 1, "the older unread notice still counts");
      ok(await call("acme", "POST", "/api/client/notifications/read", { all: true }));
      assert.equal((await notices("acme")).unread, 0);
      await db.pool.query("DELETE FROM client_notifications WHERE user_id = $1", [ids.acme]);

      // An event that fails to read is logged and skipped; the cursor moves and later events still notify.
      const feedback = (notifier as unknown as { feedback: { clientVisibleNotes: (...a: unknown[]) => Promise<Set<number>> } }).feedback;
      const real = feedback.clientVisibleNotes.bind(feedback);
      feedback.clientVisibleNotes = async () => {
        throw new Error("broken record");
      };
      const quiet = console.error;
      console.error = () => {};
      try {
        await reply(v.v2, "Reply that cannot be read", ids.acmeGroup);
        await notifier.runOnce();
      } finally {
        feedback.clientVisibleNotes = real;
        console.error = quiet;
      }
      await setList(ids.acmeList, [v.v1, v.v2, v.v3, v.v4]);
      await notifier.runOnce();
      assert.deepEqual(unread(await notices("acme")).map((x: any) => [x.kind, x.count]), [["items_added", 1]]);
      acme.ws.close();
    });
  }
});
