// Query fields that return the latest linked record (ADR-0097): the link, its filters, groups and permissions, its
// thumbnail column, refusals of paths through it, and realtime refreshes when a newer record appears or goes away.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { RealtimeHub } from "../realtime/hub.ts";
import { SchemaCache } from "./schema-cache.ts";
import { buildApp } from "../app.ts";
import { MetaError, MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService } from "../files/files.ts";
import { columnDependencies } from "../data/columns.ts";
import { queryFieldTypes } from "../data/query-fields.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("latest record query fields (ADR-0097)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  let perms: PermissionService;
  let auth: AuthService;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const files: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const file = async (name: string) => {
    const r = await db.pool.query("INSERT INTO files (storage, key, name, size, mime, sha256, status) VALUES ('disk', $1, $1, 10, 'image/png', '', 'ready') RETURNING id", [name]);
    return { id: Number(r.rows[0].id), name, size: 10, mime: "image/png" };
  };
  const create = async (type: string, fields: Record<string, unknown>) => {
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type, fields: { project: { type: "project", id: ids.project }, ...fields } }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records[0] as { id: number; version: number };
  };
  const shots = async (who: string, body: Record<string, unknown> = {}) => {
    const r = await call(who, "POST", "/api/query", { type: "shot", sort: [{ field: "code" }], ...body });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records as Array<{ id: number; fields: Record<string, any>; columns?: Record<string, any> }>;
  };
  const shot = (code: string) => ({ type: "shot", id: ids[code]! });
  const version = (code: string) => ({ type: "version", id: ids[code]! });

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "shot", label: "Shot", thumbnailField: false });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text" });
    await meta.createEntityType(null, { key: "version", label: "Version", thumbnailField: false });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "version", { key: "media", label: "Media", type: "file" });
    await meta.createField(null, "version", { key: "public", label: "Public", type: "checkbox" });
    await meta.createField(null, "shot", { key: "latest_version", label: "Latest version", settings: { query: { type: "version", via: "entity", op: "latest" } } } as never);
    await meta.createField(null, "shot", { key: "latest_public", label: "Latest public", settings: { query: { type: "version", via: "entity", op: "latest", filter: { field: "public", op: "is", value: true } } } } as never);
    await meta.createField(null, "shot", { key: "blank", label: "No version", type: "checkbox", settings: { formula: "isblank({latest_version})" } } as never);
    auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    const base = [{ entityType: "project", ops: ["view"] as const }, { entityType: "shot", ops: ["view"] as const }];
    // Ann sees public versions only; Bob sees no versions at all.
    await perms.saveRole("public", "Public versions", [...base, { entityType: "version", ops: ["view"], where: { field: "public", op: "is", value: true } }]);
    await perms.saveRole("noversions", "No versions", base);
    await perms.assignRole("public", { userId: 2 });
    await perms.assignRole("noversions", { userId: 3 });
    const storage = new DiskStorage(await mkdtemp(join(tmpdir(), "latest-")));
    const fileService = new FileService(db.pool, new StorageRegistry([storage]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files: fileService } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }] });
    ids.project = p.body.records[0].id;
    for (const code of ["s1", "s2", "s3"]) ids[code] = (await create("shot", { code })).id;
    for (const name of ["a", "b", "c"]) files[name] = (await file(`${name}.png`)).id;
    // s1: v1 public with a picture, then v2 private with another; s2: v3 private; s3: none.
    ids.v1 = (await create("version", { code: "v1", entity: shot("s1"), public: true, media: { id: files.a } })).id;
    ids.v2 = (await create("version", { code: "v2", entity: shot("s1"), public: false, media: { id: files.b } })).id;
    ids.v3 = (await create("version", { code: "v3", entity: shot("s2"), public: false })).id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the definition derives a single link to the child type, read-only", async () => {
    const s = (await call("admin", "GET", "/api/schema")).body;
    const f = s.entityTypes.find((t: { key: string }) => t.key === "shot").fields.find((x: { key: string }) => x.key === "latest_version");
    assert.equal(f.type, "entity");
    assert.equal(f.computed, true);
    assert.deepEqual(f.targets ?? f.settings.targets, ["version"]);
    // A field still goes with the other operations, and a sort only with latest.
    await assert.rejects(meta.createField(null, "shot", { key: "bad", label: "Bad", settings: { query: { type: "version", via: "entity", op: "max" } } } as never), MetaError);
    // Writes to it are refused.
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: ids.s3, version: 1, fields: { latest_version: version("v1") } }] });
    assert.equal(r.status, 400);
  });

  test("values are the latest record each reader may see (rule 3)", async () => {
    const pick = (rs: Array<{ fields: Record<string, any> }>, key: string) => rs.map((r) => r.fields[key]);
    assert.deepEqual(pick(await shots("admin"), "latest_version"), [version("v2"), version("v3"), null]);
    assert.deepEqual(pick(await shots("admin"), "latest_public"), [version("v1"), null, null]);
    assert.deepEqual(pick(await shots("admin"), "blank"), [false, false, true]);
    // Ann sees public versions only: v1 is her latest on s1, and s2 has none for her.
    assert.deepEqual(pick(await shots("ann"), "latest_version"), [version("v1"), null, null]);
    // Bob may not see versions: no value, never an id of a record he may not see.
    assert.deepEqual(pick(await shots("bob"), "latest_version"), [null, null, null]);
    const byId = await call("ann", "GET", `/api/records/shot/${ids.s1}`);
    assert.equal(byId.status, 200, JSON.stringify(byId.body));
    assert.deepEqual((byId.body.record ?? byId.body).fields.latest_version, version("v1"));
  });

  test("filters and group counts read the same per-reader link", async () => {
    const codes = (rs: Array<{ fields: Record<string, any> }>) => rs.map((r) => r.fields.code);
    assert.deepEqual(codes(await shots("admin", { filter: { field: "latest_version", op: "is", value: version("v2") } })), ["s1"]);
    assert.deepEqual(codes(await shots("admin", { filter: { field: "latest_version", op: "in", value: [version("v1"), version("v3")] } })), ["s2"]);
    assert.deepEqual(codes(await shots("admin", { filter: { field: "latest_version", op: "is_null" } })), ["s3"]);
    assert.deepEqual(codes(await shots("admin", { filter: { field: "latest_version", op: "is_not_null" } })), ["s1", "s2"]);
    assert.deepEqual(codes(await shots("admin", { filter: { field: "latest_version", op: "type_is", value: "version" } })), ["s1", "s2"]);
    // Ann: her latest on s1 is v1, so v2 matches nothing, and a filter tells nothing about the hidden version.
    assert.deepEqual(codes(await shots("ann", { filter: { field: "latest_version", op: "is", value: version("v2") } })), []);
    assert.deepEqual(codes(await shots("ann", { filter: { field: "latest_version", op: "is_not", value: version("v1") } })), ["s2", "s3"]);
    // Group by groups by the linked record.
    const agg = await call("admin", "POST", "/api/aggregate", { type: "shot", groupBy: ["latest_version"], aggregates: [{ op: "count" }] });
    assert.equal(agg.status, 200, JSON.stringify(agg.body));
    const groups = new Map(agg.body.groups.map((g: { by: Array<{ id: number } | null>; count: number }) => [g.by[0]?.id ?? null, [g.by[0], g.count]]));
    assert.deepEqual(groups, new Map([[ids.v2, [version("v2"), 1]], [ids.v3, [version("v3"), 1]], [null, [null, 1]]]));
    // Ann's groups are her own latest records.
    const annAgg = await call("ann", "POST", "/api/aggregate", { type: "shot", groupBy: ["latest_version"], aggregates: [{ op: "count" }] });
    assert.deepEqual(annAgg.body.groups.map((g: { by: unknown[]; count: number }) => [g.by[0], g.count]).sort((a: [unknown, number], b: [unknown, number]) => a[1] - b[1]), [[version("v1"), 1], [null, 2]]);
  });

  test("links are not sorted, and paths do not go through a computed link", async () => {
    assert.equal((await call("admin", "POST", "/api/query", { type: "shot", sort: [{ field: "latest_version" }] })).status, 400);
    assert.equal((await call("admin", "POST", "/api/query", { type: "shot", filter: { field: "latest_version.code", op: "is", value: "v2" } })).status, 400);
    assert.equal((await call("admin", "POST", "/api/query", { type: "shot", columns: [{ path: "latest_version.code" }] })).status, 400);
    await assert.rejects(meta.createField(null, "shot", { key: "f", label: "F", type: "text", settings: { formula: "{latest_version.code}" } } as never), MetaError);
    // Nothing looks records up by a computed link: related filters, summaries, step columns, thumbnail sources.
    const versions = (body: Record<string, unknown>) => call("admin", "POST", "/api/query", { type: "version", ...body });
    assert.equal((await versions({ filter: { related: "shot.latest_version", match: "any" } })).status, 400);
    assert.equal((await versions({ columns: [{ summary: { type: "shot", via: "latest_version", op: "count" } }] })).status, 400);
    assert.equal((await versions({ columns: [{ stepTasks: { type: "shot", via: "latest_version", step: "latest_version", fields: [] } }] })).status, 400);
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/version", { thumbnail: [{ latest: { type: "shot", via: "latest_version", field: "code" } }] })).status, 400);
  });

  test("the thumbnail of the linked record, for the page, through the reader's access", async () => {
    const spec = { thumbnail: true as const, link: "latest_version" };
    // Versions show their media.
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/version", { thumbnail: [{ field: "media" }] })).status, 200);
    const admin = await shots("admin", { columns: [spec] });
    assert.deepEqual(admin.map((r) => r.columns?.["@thumbnail:latest_version"]?.file ?? null), [files.b, null, null]);
    const ann = await shots("ann", { columns: [spec] });
    assert.deepEqual(ann.map((r) => r.columns?.["@thumbnail:latest_version"]?.file ?? null), [files.a, null, null]);
    const bob = await shots("bob", { columns: [spec] });
    assert.deepEqual(bob.map((r) => r.columns?.["@thumbnail:latest_version"] ?? null), [null, null, null]);
    // The refresh after columns_stale.
    const c = await call("ann", "POST", "/api/columns", { type: "shot", ids: [ids.s1], columns: [spec] });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.values[ids.s1!]["@thumbnail:latest_version"].file, files.a);
    // Only single links.
    for (const bad of [{ thumbnail: true, link: "code" }, { thumbnail: true, link: "nope" }, { thumbnail: true, link: 3 }])
      assert.equal((await call("admin", "POST", "/api/query", { type: "shot", columns: [bad] })).status, 400, JSON.stringify(bad));
    // A type's thumbnail may come from it too.
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/shot", { thumbnail: [{ link: "latest_version" }] })).status, 200);
    const own = await shots("ann", { columns: [{ thumbnail: true }] });
    assert.equal(own[0]!.columns?.["@thumbnail"]?.file, files.a);
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/shot", { thumbnail: null })).status, 200);

    const schema = await meta.load();
    const access = await perms.accessFor({ id: 1, isAdmin: true } as Parameters<PermissionService["accessFor"]>[0], schema);
    assert.deepEqual([...columnDependencies(db.pool, schema, access, "shot", [spec])], ["version"]);
    assert.deepEqual(queryFieldTypes(schema, access, "shot", "latest_version"), ["version"]);
  });

  test("realtime: a newer record, or the latest one deleted, marks the link and its thumbnail stale", async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms, staleIntervalMs: 0 });
    await hub.start(app.server);
    const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`, { headers: { authorization: `Bearer ${tokens.ann}` } });
    try {
      const inbox: Array<Record<string, any>> = [];
      ws.on("message", (d) => inbox.push(JSON.parse(d.toString())));
      await new Promise((r) => ws.once("open", r));
      const waitFor = async (pred: (m: Record<string, any>) => boolean, after: number) => {
        for (let i = 0; i < 100; i++) {
          const m = inbox.slice(after).find(pred);
          if (m) return m;
          await new Promise((r) => setTimeout(r, 30));
        }
        throw new Error(`no matching message in ${JSON.stringify(inbox.slice(after))}`);
      };
      ws.send(JSON.stringify({ t: "sub", sub: "shots", type: "shot", columns: [{ field: "latest_version" }, { thumbnail: true, link: "latest_version" }] }));
      await waitFor((m) => m.t === "view" && m.sub === "shots", 0);
      // A grid without extra columns: its query fields alone are re-read after columns_stale.
      ws.send(JSON.stringify({ t: "sub", sub: "plain", type: "shot" }));
      await waitFor((m) => m.t === "view" && m.sub === "plain", 0);

      // A new public version: Ann's latest changes.
      let mark = inbox.length;
      const v4 = await create("version", { code: "v4", entity: shot("s2"), public: true, media: { id: files.c } });
      await waitFor((m) => m.t === "columns_stale" && m.sub === "shots", mark);
      const fresh = await call("ann", "POST", "/api/columns", { type: "shot", ids: [ids.s2], columns: [{ field: "latest_version" }, { thumbnail: true, link: "latest_version" }] });
      assert.deepEqual(fresh.body.values[ids.s2!].latest_version, { type: "version", id: v4.id });
      assert.equal(fresh.body.values[ids.s2!]["@thumbnail:latest_version"].file, files.c);

      // Deleted (to Trash): the one before it is the latest again.
      mark = inbox.length;
      const del = await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "version", id: v4.id, version: v4.version }] });
      assert.equal(del.status, 200, JSON.stringify(del.body));
      await waitFor((m) => m.t === "columns_stale" && m.sub === "shots", mark);
      await waitFor((m) => m.t === "columns_stale" && m.sub === "plain", mark);
      const back = await call("ann", "POST", "/api/columns", { type: "shot", ids: [ids.s2], columns: [{ field: "latest_version" }] });
      assert.equal(back.body.values[ids.s2!].latest_version, null);

      // A private version is not Ann's: her query fields are not re-read for it. (Extra columns, like the thumbnail,
      // are marked stale on any change of their types, ADR-0020: a record that just left her view changes them too.)
      mark = inbox.length;
      await create("version", { code: "v5", entity: shot("s3"), public: false });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(inbox.slice(mark).some((m) => m.t === "columns_stale" && m.sub === "plain"), false, JSON.stringify(inbox.slice(mark)));
    } finally {
      ws.close();
      await hub.stop();
    }
  });
});
