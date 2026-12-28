// Mirrored review notes follow the review's permissions (ADR-0110): a reader who may not view a review gets none of
// its mirrored notes on any path, and cannot change them.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { importSchema, type SchemaDocument } from "../meta/transfer.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { Notifier } from "../notifications/notifier.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const T0 = 1_790_000_000_000;
const hex = (n: number) => n.toString(16).padStart(16, "0");
const note = (id: string, text: string) => ({
  id,
  kind: "note",
  shape_kind: null,
  x: null,
  y: null,
  w: null,
  h: null,
  rotation: 0,
  z_index: 0,
  color: null,
  locked: 0,
  created_at: T0,
  updated_at: T0,
  data: { text, created: T0, status: "open", ctx: null, shots: [] },
});
const templates = new URL("../../../../templates/", import.meta.url);

type Msg = { t: string; [k: string]: unknown };

/** A socket that queues server messages and waits for the next one matching a predicate. */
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
      const timer = setTimeout(() => reject(new Error(`no matching message within ${timeoutMs} ms; inbox: ${JSON.stringify(this.inbox)}`)), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
  /** Changes for a subscription in the next delta that has any. */
  async changes(sub: string): Promise<Array<[string, number]>> {
    const m = await this.next((x) => x.t === "delta" && (x.changes as Array<{ sub: string }>).some((c) => c.sub === sub));
    return (m.changes as Array<{ sub: string; op: string; id: number }>).filter((c) => c.sub === sub).map((c) => [c.op, c.id]);
  }
  close(): void {
    this.ws.close();
  }
}

describe("mirrored review notes follow the review's permissions (ADR-0110)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let notifier: Notifier;
  let url = "";
  const clients: Client[] = [];
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const inject = (who: string, method: "GET" | "POST" | "PUT" | "PATCH", path: string, json?: unknown) =>
    app.inject({ method, url: path, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
  const call = async (who: string, method: "GET" | "POST" | "PUT" | "PATCH", path: string, json?: unknown) => {
    const res = await inject(who, method, path, json);
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const batch = (who: string, ops: unknown[]) => call(who, "POST", "/api/batch", { ops });
  const putRow = async (version: number, row: Record<string, unknown>) => {
    const r = await call("admin", "PUT", `/api/review/version/${version}/media/rows/${row.id}`, row);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const linkOf = async (rowId: string) => Number((await db.pool.query("SELECT note_id FROM review_note_links WHERE row_id = $1 AND reply_id = ''", [rowId])).rows[0].note_id);
  const noteIds = async (who: string, filter?: unknown) => {
    const r = await call(who, "POST", "/api/query", { type: "note", ...(filter ? { filter } : {}), limit: 1000 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return (r.body.records as Array<{ id: number }>).map((x) => x.id).sort((a, b) => a - b);
  };
  const sorted = (...xs: number[]) => [...xs].sort((a, b) => a - b);
  const connect = async (who: string) => {
    const c = new Client(url, tokens[who]!);
    clients.push(c);
    await c.opened();
    await c.next((m) => m.t === "hello");
    return c;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const doc = JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")) as SchemaDocument;
    await importSchema(db.pool, meta, null, doc);
    // A query field over notes, for query field values and drill-down.
    await meta.createField(null, "version", { key: "n_notes", label: "Notes", settings: { query: { type: "note", via: "about", op: "count" } } } as never);
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    const schemas = new SchemaCache(db.pool, meta);
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas, auth, perms });
    await hub.start(app.server);
    notifier = new Notifier({ pool: db.pool, schemas, perms });

    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password-1", isAdmin: true });
    tokens.admin = (await auth.login("admin", "admin-password-1"))!.token;
    const seeded = await batch("admin", [
      { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
      { op: "create", type: "person", ref: "seer", fields: { name: "Sam" } },
      { op: "create", type: "person", ref: "blind", fields: { name: "Bea" } },
      { op: "create", type: "version", fields: { project: { type: "project", ref: "p" }, code: "v1", artist: { type: "person", ref: "blind" } } },
      { op: "create", type: "version", fields: { project: { type: "project", ref: "p" }, code: "v2", artist: { type: "person", ref: "seer" } } },
    ]);
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    ["p", "seerP", "blindP", "v1", "v2"].forEach((k, i) => (ids[k] = seeded.body.records[i].id));
    for (const [login, person] of [["seer", ids.seerP], ["blind", ids.blindP], ["partial", null]] as const) {
      ids[login] = (await auth.createUser({ login, name: login, password: `${login}-password-1`, person: person ? { type: "person", id: person } : null })).id;
      tokens[login] = (await auth.login(login, `${login}-password-1`))!.token;
    }
    // Sees and writes everything, reviews included (rules without a review list: ADR-0039's default).
    await perms.saveRole("seer", "Seer", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    // Sees and edits records and notes, but no review.
    await perms.saveRole("blind", "Blind", [{ entityType: "*", ops: ["view", "create", "edit"], review: [] }]);
    // Sees the reviews of versions coded v1 only.
    await perms.saveRole("partial", "Partial", [
      { entityType: "*", ops: ["view", "create", "edit"], review: [] },
      { entityType: "version", ops: ["view"], where: { field: "code", op: "is", value: "v1" }, review: ["view"] },
    ]);
    for (const k of ["seer", "blind", "partial"]) await perms.assignRole(k, { userId: ids[k]! });
    const rules = JSON.parse(await readFile(new URL("notification-rules.json", templates), "utf8")).rules as Record<string, object>;
    for (const [key, rule] of Object.entries(rules)) assert.equal((await call("admin", "PUT", `/api/notification-rules/${key}`, rule)).status, 200, key);

    // One ordinary note and one mirrored note on each version.
    const plain = await batch("admin", [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, subject: "zebra plain", body: "zebra plain", about: { type: "version", id: ids.v1 } } }]);
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    ids.plain = plain.body.records[0].id;
    await putRow(ids.v1!, note(hex(1), "zebra on v1"));
    await putRow(ids.v2!, note(hex(2), "zebra on v2"));
    ids.m1 = await linkOf(hex(1));
    ids.m2 = await linkOf(hex(2));
  });
  after(async () => {
    for (const c of clients) c.close();
    await notifier.stop();
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("lists, gets, counts, group counts, search and history", async () => {
    assert.deepEqual(await noteIds("seer"), sorted(ids.plain!, ids.m1!, ids.m2!));
    assert.deepEqual(await noteIds("blind"), [ids.plain!], "no mirrored note without review access");
    assert.deepEqual(await noteIds("partial"), sorted(ids.plain!, ids.m1!), "only the notes of reviews the reader may view");
    // Asked for by id, through a filter, or by a path through the note.
    assert.deepEqual(await noteIds("blind", { field: "id", op: "in", value: [ids.m1, ids.m2] }), []);
    assert.deepEqual(await noteIds("blind", { field: "about:version.code", op: "is", value: "v1" }), [ids.plain!]);

    for (const [who, mirrored] of [["blind", []], ["partial", [ids.m1!]], ["seer", [ids.m1!, ids.m2!]]] as const) {
      for (const id of [ids.m1!, ids.m2!]) {
        const seen = (mirrored as readonly number[]).includes(id);
        assert.equal((await call(who, "GET", `/api/records/note/${id}`)).status, seen ? 200 : 404, `${who} get ${id}`);
        assert.equal((await call(who, "GET", `/api/records/note/${id}/history`)).status, seen ? 200 : 404, `${who} history ${id}`);
      }
      const count = await call(who, "POST", "/api/count", { type: "note" });
      assert.equal(count.body.count, 1 + mirrored.length, `${who} count`);
      const groups = await call(who, "POST", "/api/group-counts", { type: "note", field: "status" });
      assert.equal(groups.status, 200, JSON.stringify(groups.body));
      assert.equal((groups.body.groups as Array<{ count: number }>).reduce((n, g) => n + g.count, 0), 1 + mirrored.length, `${who} group counts`);
      const search = await call(who, "GET", "/api/search?q=zebra&types=note");
      assert.equal(search.status, 200, JSON.stringify(search.body));
      const found = ((search.body.results as Array<{ type: string; records: Array<{ id: number }> }>).find((g) => g.type === "note")?.records ?? []).map((r) => r.id);
      assert.deepEqual(found.sort((a, b) => a - b), sorted(ids.plain!, ...mirrored), `${who} search`);
    }
  });

  test("query field values and their drill-down count only notes the reader may see", async () => {
    for (const [who, v1, v2] of [["blind", 1, 0], ["partial", 2, 0], ["seer", 2, 1]] as const) {
      const d1 = await call(who, "GET", `/api/records/version/${ids.v1}/query-fields/n_notes`);
      assert.equal(d1.status, 200, JSON.stringify(d1.body));
      assert.equal(d1.body.value, v1, `${who} v1`);
      assert.deepEqual(await noteIds(who, d1.body.filter), who === "blind" ? [ids.plain!] : sorted(ids.plain!, ids.m1!), `${who} drill-down list`);
      const d2 = await call(who, "GET", `/api/records/version/${ids.v2}/query-fields/n_notes`);
      assert.equal(d2.body.value, v2, `${who} v2`);
    }
  });

  test("CSV export and the activity feed leave mirrored notes out", async () => {
    for (const [who, shown, hidden] of [["blind", [], ["zebra on v1", "zebra on v2"]], ["partial", ["zebra on v1"], ["zebra on v2"]], ["seer", ["zebra on v1", "zebra on v2"], []]] as const) {
      const csv = await inject(who, "POST", "/api/export/csv", { type: "note", columns: ["subject"] });
      assert.equal(csv.statusCode, 200, csv.body);
      assert.match(csv.body, /zebra plain/);
      for (const s of shown) assert.ok(csv.body.includes(s), `${who} exports ${s}`);
      for (const s of hidden) assert.ok(!csv.body.includes(s), `${who} does not export ${s}`);

      const feed = await call(who, "GET", `/api/activity?project=${ids.p}&limit=200`);
      assert.equal(feed.status, 200, JSON.stringify(feed.body));
      const noted = new Set((feed.body.events as Array<{ type: string; id: number }>).filter((e) => e.type === "note").map((e) => e.id));
      assert.ok(noted.has(ids.plain!), `${who} sees the ordinary note's event`);
      assert.equal(noted.has(ids.m1!), who !== "blind", `${who} activity m1`);
      assert.equal(noted.has(ids.m2!), who === "seer", `${who} activity m2`);
      assert.ok(!JSON.stringify(feed.body).includes("zebra on v2") || who === "seer", `${who} feed text`);
    }
  });

  test("notifications go only to readers who may see the review", async () => {
    // v1's artist (blind) is in the note's `to`, and so is v2's (seer): only the seer is told.
    await notifier.runOnce();
    const told = async (who: string) => {
      const r = await call(who, "GET", "/api/notifications");
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return JSON.stringify(r.body);
    };
    assert.equal((await call("blind", "GET", "/api/notifications/unread")).body.unread, 0);
    assert.ok(!(await told("blind")).includes("zebra on v1"));
    assert.equal((await call("seer", "GET", "/api/notifications/unread")).body.unread, 1);
    assert.match(await told("seer"), /zebra on v2/);
  });

  test("a reader who may not see the review cannot change the note's status or reply to it", async () => {
    const version = async (id: number) => Number((await call("admin", "GET", `/api/records/note/${id}`)).body.version);
    for (const [who, id] of [["blind", ids.m1!], ["partial", ids.m2!]] as const) {
      const st = await batch(who, [{ op: "update", type: "note", id, version: await version(id), fields: { status: "done" } }]);
      assert.ok(st.status === 403 || st.status === 404 || st.status === 409, `${who} status: ${st.status} ${JSON.stringify(st.body)}`);
      assert.ok(!JSON.stringify(st.body).includes("zebra"), "a refusal tells nothing of the note");
      const tags = await batch(who, [{ op: "update", type: "note", id, version: await version(id), fields: { tags: ["x"] } }]);
      assert.notEqual(tags.status, 200, `${who} cannot edit other fields either`);
      const reply = await batch(who, [
        { op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, body: "me too", reply_to: { type: "note", id }, about: { type: "version", id: id === ids.m1 ? ids.v1 : ids.v2 } } },
      ]);
      assert.notEqual(reply.status, 200, `${who} reply: ${JSON.stringify(reply.body)}`);
    }
    const rows = (await call("admin", "GET", `/api/review/version/${ids.v1}/media`)).body.rows as Array<{ id: string; data: { status?: string; replies?: unknown[] } }>;
    const row = rows.find((r) => r.id === hex(1))!;
    assert.equal(row.data.status, "open");
    assert.equal((row.data.replies ?? []).length, 0);
    // The partial reader may answer the note of the review they see.
    const ok = await batch("partial", [
      { op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, body: "partial reply", reply_to: { type: "note", id: ids.m1 }, about: { type: "version", id: ids.v1 } } },
    ]);
    assert.notEqual(ok.status, 500, JSON.stringify(ok.body));
  });

  test("realtime views: no upsert for a hidden mirrored note; a reviewed record's change shows and hides its notes", async () => {
    const blind = await connect("blind");
    blind.send({ t: "sub", sub: "notes", type: "note" });
    const bv = await blind.next((m) => m.t === "view");
    assert.ok(!(bv.ids as number[]).includes(ids.m1!) && !(bv.ids as number[]).includes(ids.m2!));
    const partial = await connect("partial");
    partial.send({ t: "sub", sub: "notes", type: "note" });
    const pv = await partial.next((m) => m.t === "view");
    assert.ok((pv.ids as number[]).includes(ids.m1!) && !(pv.ids as number[]).includes(ids.m2!));

    // A new mirrored note on v1, then an ordinary note: the blind reader's next delta is the ordinary one only.
    await putRow(ids.v1!, note(hex(3), "zebra again on v1"));
    const m3 = await linkOf(hex(3));
    assert.deepEqual(await partial.changes("notes"), [["upsert", m3]]);
    const plain = await batch("admin", [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, subject: "second plain", body: "second plain" } }]);
    const p2 = plain.body.records[0].id as number;
    assert.deepEqual(await blind.changes("notes"), [["upsert", p2]], "the mirrored note never reached the blind reader");
    assert.ok(!blind.inbox.some((m) => JSON.stringify(m).includes("zebra again")));
    assert.deepEqual(await partial.changes("notes"), [["upsert", p2]]);

    // v2 becomes v1: the partial reader now sees v2's review, and its note arrives; back again, it goes.
    const v2 = (await call("admin", "GET", `/api/records/version/${ids.v2}`)).body;
    const renamed = await batch("admin", [{ op: "update", type: "version", id: ids.v2, version: v2.version, fields: { code: "v1" } }]);
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.deepEqual(await partial.changes("notes"), [["upsert", ids.m2!]]);
    await batch("admin", [{ op: "update", type: "version", id: ids.v2, version: v2.version + 1, fields: { code: "v2" } }]);
    assert.deepEqual(await partial.changes("notes"), [["remove", ids.m2!]]);
    const heard = blind.inbox.flatMap((m) => (m.t === "delta" ? (m.changes as Array<{ id: number }>) : [])).map((c) => c.id);
    assert.ok(!heard.includes(ids.m2!) && !heard.includes(m3), "the blind reader heard nothing of them");
  });

  test("access: no condition for a reader who sees every review, nor for an administrator; saving the mirror setting recompiles", async () => {
    const perms = new PermissionService(db.pool);
    const auth = new AuthService(db.pool);
    const schema = await new MetaService(db.pool).load();
    const user = async (id: number) => (await auth.getUser(id))!;
    assert.equal((await perms.accessFor(await user(ids.seer!), schema)).rows("note", "view"), null);
    const blind = (await perms.accessFor(await user(ids.blind!), schema)).rows("note", "view");
    assert.deepEqual(blind, { kind: "reviewSource", visible: [] });
    assert.equal((await perms.accessFor(await user(ids.blind!), schema)).rows("version", "view"), null, "other types are untouched");
    const before = Number((await db.pool.query("SELECT version FROM permissions_version")).rows[0].version);
    const cfg = (await call("admin", "GET", "/api/review/note-mirror")).body.config;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "review.noteMirror": { ...cfg, set: { note_type: "internal" } } })).status, 200);
    assert.equal(Number((await db.pool.query("SELECT version FROM permissions_version")).rows[0].version), before + 1);
  });
});
