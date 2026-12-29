import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { localizeSchema } from "../meta/localize.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "./schema-cache.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { exportSchema, importSchema, planImport, type SchemaDocument } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

// Schema display names per language (ADR-0119): storage, fallback, the reader's language on every path, the journal,
// and schema transfer.
describe("schema display names per language", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  let auth: AuthService;
  let hub: RealtimeHub;
  let wsUrl = "";
  const tokens: Record<string, string> = {};

  const call = async (method: "GET" | "POST" | "PATCH" | "PUT", url: string, json?: unknown, who = "admin", headers: Record<string, string> = {}) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}`, ...headers }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: (res.headers["content-type"]?.toString().includes("json") ? res.json() : res.body) as any, headers: res.headers };
  };
  const schemaOf = async (who: string, query = "", headers: Record<string, string> = {}) => (await call("GET", `/api/schema${query}`, undefined, who, headers)).body;
  const shotOf = (s: any) => s.entityTypes.find((t: { key: string }) => t.key === "shot");
  const fieldOf = (s: any, key: string) => shotOf(s).fields.find((f: { key: string }) => f.key === key);
  const schemaEvents = async () =>
    (await db.pool.query("SELECT changes FROM events WHERE op = 'schema' ORDER BY seq")).rows.map((r) => r.changes as Record<string, any>);

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, {
      key: "st",
      label: "Shot status",
      names: { ru: "Статус шота" },
      statuses: [
        { key: "wtg", label: "Waiting", names: { ru: "Ожидает" } },
        { key: "ip", label: "In progress" },
      ],
    });
    await meta.createEntityType(null, { key: "shot", label: "Shot", labelPlural: "Shots", names: { ru: "Шот" }, pluralNames: { ru: "Шоты" } });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true, names: { ru: "Код" } });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", settings: { statusList: "st" } });
    await meta.createField(null, "shot", {
      key: "kind",
      label: "Kind",
      type: "enum",
      settings: { values: [{ key: "cg", label: "CG", names: { ru: "Графика" } }, { key: "live", label: "Live" }] },
    });
    auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.setLanguage(ann.id, "ru");
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await perms.saveRole("all", "All", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.assignRole("all", { userId: ann.id });
    await perms.assignRole("all", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    wsUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const made = await call("POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", fields: { name: "Moon" } },
        { op: "create", type: "shot", fields: { project: { type: "project", id: 1 }, code: "sh010", status: "wtg", kind: "cg" } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("names are stored, and a reader sees their language with the primary name as fallback", async () => {
    const loaded = await meta.load();
    assert.deepEqual(loaded.types.get("shot")!.names, { ru: "Шот" });
    const ru = localizeSchema(loaded, "ru");
    assert.equal(ru.types.get("shot")!.label, "Шот");
    assert.equal(ru.types.get("shot")!.labelPlural, "Шоты");
    assert.equal(ru.types.get("shot")!.fields.get("code")!.label, "Код");
    assert.equal(ru.types.get("shot")!.fields.get("kind")!.label, "Kind", "no translation: the primary name");
    assert.equal(ru.statusLists.get("st")!.statuses[1]!.label, "In progress");
    assert.equal(localizeSchema(loaded, "ru"), ru, "one copy per schema and language");
    assert.equal(localizeSchema(loaded, "en"), loaded, "nothing translated to English: the stored schema");
    assert.equal(loaded.types.get("shot")!.label, "Shot", "the stored schema is not changed");
  });

  test("REST: the account language, else Accept-Language, else English; ?language overrides", async () => {
    const ann = await schemaOf("ann");
    assert.equal(ann.language, "ru");
    assert.equal(shotOf(ann).label, "Шот");
    assert.equal(shotOf(ann).primaryLabel, "Shot");
    assert.deepEqual(shotOf(ann).names, { ru: "Шот" });
    assert.equal(fieldOf(ann, "kind").settings.values[0].label, "Графика");
    assert.equal(fieldOf(ann, "kind").settings.values[0].primaryLabel, "CG");
    assert.equal(ann.statusLists.st.statuses[0].label, "Ожидает");
    assert.equal(ann.statusLists.st.label, "Статус шота");

    assert.equal(shotOf(await schemaOf("bob")).label, "Shot");
    const bobRu = await schemaOf("bob", "", { "accept-language": "ru-RU,ru;q=0.9,en;q=0.5" });
    assert.equal(bobRu.language, "ru");
    assert.equal(shotOf(bobRu).labelPlural, "Шоты");
    // The account's choice wins over the header.
    assert.equal(shotOf(await schemaOf("ann", "", { "accept-language": "en" })).label, "Шот");
    assert.equal(shotOf(await schemaOf("ann", "?language=en")).label, "Shot");
    const primary = await schemaOf("ann", "?language=primary");
    assert.equal(primary.language, null);
    assert.equal(shotOf(primary).label, "Shot");
    assert.equal(primary.statusLists.st.statuses[0].label, "Waiting");
    assert.equal((await call("GET", "/api/schema?language=de", undefined, "ann")).status, 400);
  });

  test("CSV export headers and global search groups follow the reader", async () => {
    const csv = async (who: string) => (await call("POST", "/api/export/csv", { type: "shot", columns: ["code", "status", "kind"] }, who)).body as string;
    const ru = await csv("ann");
    assert.match(ru.split("\n")[0]!, /Код/);
    assert.match(ru, /Ожидает/);
    assert.match(ru, /Графика/);
    const en = await csv("bob");
    assert.match(en.split("\n")[0]!, /Code/);
    assert.match(en, /Waiting/);
    const search = await call("GET", "/api/search?q=sh010", undefined, "ann");
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.match(JSON.stringify(search.body), /Шоты/);
  });

  test("CSV import matches a choice by any of its names", async () => {
    const run = (who: string, value: string) =>
      call("POST", "/api/import", { type: "shot", project: 1, columns: ["code", "kind"], rows: [[`imp_${value}`, value]], dryRun: true }, who);
    for (const [who, value] of [["bob", "Графика"], ["ann", "CG"], ["ann", "графика"]] as const) {
      const r = await run(who, value);
      assert.equal(r.status, 200, `${who} ${value}: ${JSON.stringify(r.body)}`);
      assert.deepEqual(r.body.errors, [], `${who} ${value}`);
      assert.deepEqual(r.body.rows[0].changes.kind, [null, "cg"], `${who} ${value}`);
    }
  });

  test("edits merge translations, are journaled in the same transaction, and keep keys", async () => {
    const before = (await schemaEvents()).length;
    const r = await call("PATCH", "/api/schema/entity-types/shot", { names: { en: "Shot (EN)", ru: null } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(shotOf(r.body).names, { en: "Shot (EN)" }, "ru removed, en added");
    assert.deepEqual(shotOf(r.body).pluralNames, { ru: "Шоты" }, "the plural is untouched");
    assert.equal(shotOf(r.body).label, "Shot", "the editor's response holds primary names");
    const events = await schemaEvents();
    assert.equal(events.length, before + 1);
    assert.deepEqual(events.at(-1)!.entity_type, [{ key: "shot", label: "Shot", names: { ru: "Шот" } }, { key: "shot", names: { en: "Shot (EN)", ru: null } }]);

    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/code", { names: { ru: "Шифр" } })).status, 200);
    assert.deepEqual(events.length + 1, (await schemaEvents()).length);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/kind", { settings: { values: [{ key: "cg", label: "CG", names: { ru: "CG-графика" } }, { key: "live", label: "Live", names: { ru: "Натура" } }] } })).status, 200);
    assert.equal((await call("PATCH", "/api/schema/status-lists/st", { names: { ru: "Статус" }, statuses: [{ key: "wtg", label: "Waiting", names: {} }, { key: "ip", label: "In progress", names: { ru: "В работе" } }] })).status, 200);
    const ann = await schemaOf("ann");
    assert.equal(shotOf(ann).label, "Shot", "no Russian name any more");
    assert.equal(fieldOf(ann, "code").label, "Шифр");
    assert.deepEqual(fieldOf(ann, "kind").settings.values.map((v: { label: string }) => v.label), ["CG-графика", "Натура"]);
    assert.deepEqual(ann.statusLists.st.statuses.map((s: { key: string; label: string }) => [s.key, s.label]), [["wtg", "Waiting"], ["ip", "В работе"]]);
    assert.equal(ann.statusLists.st.label, "Статус");
    // Refused: unknown language, empty name on create.
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot", { names: { de: "Aufnahme" } })).status, 400);
    assert.equal((await call("POST", "/api/schema/entity-types", { key: "seq", label: "Sequence", names: { ru: " " } })).status, 400);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot", { names: { ru: "Шот" } }, "ann")).status, 403, "administrators only");
    // Put the Russian name back for the tests after this one.
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot", { names: { ru: "Шот", en: null } })).status, 200);
  });

  test("realtime: a translation edit reaches every reader as a schema notice, and each reads its own language", async () => {
    const open = (who: string, headers: Record<string, string> = {}) =>
      new Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>> }>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${tokens[who]}`, ...headers } });
        const messages: Array<Record<string, unknown>> = [];
        ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
        ws.once("open", () => resolve({ ws, messages }));
        ws.once("error", reject);
      });
    const waitFor = async (messages: Array<Record<string, unknown>>, t: string) => {
      for (let i = 0; i < 100 && !messages.some((m) => m.t === t); i++) await new Promise((r) => setTimeout(r, 30));
      assert.ok(messages.some((m) => m.t === t), `a ${t} message`);
    };
    const ann = await open("ann");
    const bobRu = await open("bob", { "accept-language": "ru" });
    const bob = await open("bob");
    try {
      for (const c of [ann, bobRu, bob]) await waitFor(c.messages, "hello");
      // Each connection's access reads the names of its reader's language.
      const conns = [...(hub as unknown as { conns: Set<{ user: { login: string }; acceptLanguage?: string; access: { schema: ReturnType<typeof localizeSchema> } }> }).conns];
      const label = (pred: (c: (typeof conns)[number]) => boolean) => conns.find(pred)!.access.schema.types.get("shot")!.label;
      assert.equal(label((c) => c.user.login === "ann"), "Шот");
      assert.equal(label((c) => c.user.login === "bob" && c.acceptLanguage === "ru"), "Шот");
      assert.equal(label((c) => c.user.login === "bob" && c.acceptLanguage === undefined), "Shot");

      assert.equal((await call("PATCH", "/api/schema/entity-types/shot", { names: { ru: "Шот!" } })).status, 200);
      for (const c of [ann, bobRu, bob]) await waitFor(c.messages, "schema");
      assert.equal(shotOf(await schemaOf("ann")).label, "Шот!");
      assert.equal(shotOf(await schemaOf("bob")).label, "Shot");
      const after = [...(hub as unknown as { conns: Set<(typeof conns)[number]> }).conns];
      assert.equal(after.find((c) => c.user.login === "ann")!.access.schema.types.get("shot")!.label, "Шот!");
      assert.equal((await call("PATCH", "/api/schema/entity-types/shot", { names: { ru: "Шот" } })).status, 200);
    } finally {
      for (const c of [ann, bobRu, bob]) c.ws.close();
    }
  });

  test("realtime: hello carries the account language, and a change reaches only that account's sockets (ADR-0120)", async () => {
    const open = (who: string) =>
      new Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>> }>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${tokens[who]}` } });
        const messages: Array<Record<string, unknown>> = [];
        ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
        ws.once("open", () => resolve({ ws, messages }));
        ws.once("error", reject);
      });
    const waitFor = async (messages: Array<Record<string, unknown>>, t: string) => {
      for (let i = 0; i < 100 && !messages.some((m) => m.t === t); i++) await new Promise((r) => setTimeout(r, 30));
      return messages.find((m) => m.t === t);
    };
    const ann = await open("ann");
    const bob = await open("bob");
    try {
      assert.equal((await waitFor(ann.messages, "hello"))?.language, "ru");
      assert.equal((await waitFor(bob.messages, "hello"))?.language, null);
      const bobConn = () =>
        [...(hub as unknown as { conns: Set<{ user: { login: string }; access: { schema: ReturnType<typeof localizeSchema> } }> }).conns].find((c) => c.user.login === "bob")!;
      assert.equal(bobConn().access.schema.types.get("shot")!.label, "Shot");
      assert.equal((await call("PUT", "/api/auth/language", { language: "ru" }, "bob")).status, 200);
      assert.deepEqual(await waitFor(bob.messages, "language"), { t: "language", language: "ru" });
      assert.equal(bobConn().access.schema.types.get("shot")!.label, "Шот", "the socket reads the new language");
      // An unrelated account's socket hears nothing.
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(ann.messages.some((m) => m.t === "language"), false);
      assert.equal((await call("PUT", "/api/auth/language", { language: null }, "bob")).status, 200);
      for (let i = 0; i < 100 && bob.messages.filter((m) => m.t === "language").length < 2; i++) await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(bob.messages.filter((m) => m.t === "language").at(-1), { t: "language", language: null });
    } finally {
      for (const c of [ann, bob]) c.ws.close();
    }
  });

  test("export carries translations; import creates them and only adds missing ones to existing items", async () => {
    const doc = await exportSchema(db.pool);
    const shot = doc.entityTypes.find((t) => t.key === "shot")!;
    assert.deepEqual(shot.names, { ru: "Шот" });
    assert.deepEqual(shot.pluralNames, { ru: "Шоты" });
    assert.deepEqual(shot.fields.find((f) => f.key === "code")!.names, { ru: "Шифр" });
    assert.equal(shot.fields.find((f) => f.key === "status")!.names, undefined, "no empty maps in the file");
    // The server's own items carry built-in translations (ADR-0122).
    assert.deepEqual(doc.entityTypes.find((t) => t.key === "project")!.names, { ru: "Проект" });

    // Round trip to an empty server.
    const other = await createTestDb();
    try {
      const otherMeta = new MetaService(other.pool);
      await otherMeta.ensureBuiltins();
      await importSchema(other.pool, otherMeta, null, doc);
      const back = await exportSchema(other.pool);
      const strip = (d: SchemaDocument) => ({ statusLists: d.statusLists, entityTypes: d.entityTypes });
      assert.deepEqual(strip(back), strip(doc));
    } finally {
      await other.drop();
    }

    // Additive: an existing translation stays, a missing one is added, a conflict-free plan lists them.
    const edited = structuredClone(doc) as SchemaDocument;
    const t = edited.entityTypes.find((x) => x.key === "shot")!;
    t.names = { ru: "Кадр", en: "Shot EN" };
    t.fields.find((f) => f.key === "status")!.names = { ru: "Статус" };
    (t.fields.find((f) => f.key === "kind")!.settings.values as Array<{ key: string; names?: object }>)[0]!.names = { ru: "Другое", en: "Computer graphics" };
    edited.statusLists[0]!.statuses[0]!.names = { ru: "Ждёт" };
    const { plan } = await planImport(db.pool, edited);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(plan.names.sort(), ["choice shot.kind.cg", "field shot.status", "status st.wtg", "type shot"]);
    const before = (await schemaEvents()).length;
    await importSchema(db.pool, meta, null, edited);
    assert.equal((await schemaEvents()).length, before + 4, "one journaled change per item");
    const after = await exportSchema(db.pool);
    const shotAfter = after.entityTypes.find((x) => x.key === "shot")!;
    assert.deepEqual(shotAfter.names, { en: "Shot EN", ru: "Шот" }, "Russian kept, English added");
    assert.deepEqual(shotAfter.fields.find((f) => f.key === "status")!.names, { ru: "Статус" });
    assert.deepEqual((shotAfter.fields.find((f) => f.key === "kind")!.settings.values as Array<{ names?: object }>)[0]!.names, { en: "Computer graphics", ru: "CG-графика" });
    assert.deepEqual(after.statusLists[0]!.statuses[0]!.names, { ru: "Ждёт" });
    // Importing the same file again changes nothing.
    assert.deepEqual((await planImport(db.pool, edited)).plan.names, []);
  });

  test("a list or choices saved without names keep their translations; a bad translation blocks a whole import", async () => {
    // A script that knows nothing of translations (e.g. `coreline schema update-status-list --statuses`) loses none.
    const st = (await schemaOf("admin", "?language=primary")).statusLists.st;
    assert.equal((await call("PATCH", "/api/schema/status-lists/st", { statuses: st.statuses.map((s: { key: string; label: string }) => ({ key: s.key, label: s.label })) })).status, 200);
    assert.deepEqual((await schemaOf("ann")).statusLists.st.statuses.map((s: { label: string }) => s.label), ["Ждёт", "В работе"]);
    assert.equal((await call("PATCH", "/api/schema/entity-types/shot/fields/kind", { settings: { values: [{ key: "cg", label: "CG" }, { key: "live", label: "Live" }] } })).status, 200);
    assert.deepEqual(fieldOf(await schemaOf("ann"), "kind").settings.values.map((v: { label: string }) => v.label), ["CG-графика", "Натура"]);

    // Checked in the plan, before anything changes: nothing of the document is created.
    const doc = await exportSchema(db.pool);
    doc.entityTypes.push({ key: "seq", label: "Sequence", labelPlural: "Sequences", projectScoped: true, fields: [] } as unknown as SchemaDocument["entityTypes"][number]);
    const shot = doc.entityTypes.find((t) => t.key === "shot")!;
    (shot.fields.find((f) => f.key === "kind")!.settings.values as Array<{ names?: object }>)[1]!.names = { de: "Realfilm" };
    doc.statusLists[0]!.statuses[1]!.names = { ru: "" };
    const { plan } = await planImport(db.pool, doc);
    assert.equal(plan.conflicts.length, 2, JSON.stringify(plan.conflicts));
    assert.match(plan.conflicts.join("\n"), /choice "shot\.kind\.live".*"de"/);
    assert.match(plan.conflicts.join("\n"), /status "st\.ip"/);
    await assert.rejects(importSchema(db.pool, meta, null, doc), /import blocked by conflicts/);
    assert.equal((await exportSchema(db.pool)).entityTypes.some((t) => t.key === "seq"), false);
  });
});
