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
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService } from "../files/files.ts";
import { columnDependencies } from "../data/columns.ts";
import { exportSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("thumbnails (ADR-0028)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  let perms: PermissionService;
  let auth: AuthService;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const file = async (name: string, mime: string, size: number, renditions: Array<[string, string]> = []) => {
    const r = await db.pool.query("INSERT INTO files (storage, key, name, size, mime, sha256, status) VALUES ('disk', $1, $1, $2, $3, '', 'ready') RETURNING id", [name, size, mime]);
    const id = Number(r.rows[0].id);
    for (const [kind, m] of renditions) await db.pool.query("INSERT INTO renditions (file_id, kind, key, mime, size, width, height) VALUES ($1, $2, $3, $4, 1, 200, 100)", [id, kind, `${name}/${kind}`, m]);
    return { id, name, size, mime };
  };
  const create = async (type: string, fields: Record<string, unknown>) => {
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type, fields: { project: { type: "project", id: ids.project }, ...fields } }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records[0].id as number;
  };
  const thumbs = async (who: string, type: string) => {
    const r = await call(who, "POST", "/api/query", { type, sort: [{ field: "id" }], columns: [{ thumbnail: true }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return Object.fromEntries(r.body.records.map((rec: { id: number; columns: Record<string, any> }) => [rec.id, rec.columns["@thumbnail"]]));
  };

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", settings: { targets: ["shot"] } });
    await meta.createEntityType(null, { key: "version", label: "Version", thumbnailField: false });
    await meta.createField(null, "version", { key: "entity", label: "Link", type: "entity", settings: { targets: ["shot"] } });
    await meta.createField(null, "version", { key: "media", label: "Media", type: "file" });
    auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("shots", "Shots only", [{ entityType: "project", ops: ["view"] }, { entityType: "shot", ops: ["view"] }, { entityType: "task", ops: ["view"] }]);
    await perms.assignRole("shots", { userId: 2 });
    const storage = new DiskStorage(await mkdtemp(join(tmpdir(), "thumbs-")));
    const files = new FileService(db.pool, new StorageRegistry([storage]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }] });
    ids.project = p.body.records[0].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("new types get a thumbnail image field unless asked not to", async () => {
    const s = (await call("admin", "GET", "/api/schema")).body;
    const type = (key: string) => s.entityTypes.find((t: { key: string }) => t.key === key);
    assert.equal(type("shot").fields.find((f: { key: string }) => f.key === "thumbnail").type, "image");
    assert.deepEqual(type("shot").thumbnailSources, [{ field: "thumbnail" }]);
    assert.equal(type("shot").thumbnail, null);
    assert.equal(type("version").fields.some((f: { key: string }) => f.key === "thumbnail"), false);
    assert.deepEqual(type("version").thumbnailSources, []);
  });

  test("sources are checked when they are saved", async () => {
    const bad = [
      [{ field: "code" }],
      [{ field: "nope" }],
      [{ path: "thumbnail" }],
      [{ path: "entity.code" }],
      [{ latest: { type: "version", via: "media", field: "media" } }],
      [{ latest: { type: "version", via: "entity", field: "entity" } }],
      [{ latest: { type: "version", via: "entity", field: "media", filter: { field: "nope", op: "is_null" } } }],
      [{ field: "thumbnail", path: "entity.thumbnail" }],
      [{ link: "code" }],
    ];
    for (const thumbnail of bad) assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/shot", { thumbnail })).status, 400, JSON.stringify(thumbnail));
    const ok = await call("admin", "PATCH", "/api/schema/entity-types/shot", { thumbnail: [{ field: "thumbnail" }, { latest: { type: "version", via: "entity", field: "media" } }] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/task", { thumbnail: [{ field: "thumbnail" }, { path: "entity.thumbnail" }, { link: "entity" }] })).status, 200);
    // A version shows its shot's thumbnail, which comes from versions: links are followed two deep at most.
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/version", { thumbnail: [{ field: "media" }, { link: "entity" }] })).status, 200);
    assert.equal((await call("ann", "PATCH", "/api/schema/entity-types/task", { thumbnail: null })).status, 403);
  });

  test("the first source with a picture wins, through the reader's permissions", async () => {
    const png = await file("own.png", "image/png", 5000);
    const exr = await file("plate.exr", "image/x-exr", 9_000_000, [["thumb", "image/webp"], ["web", "image/webp"]]);
    const mov = await file("anim.mov", "video/quicktime", 50_000_000, [["web", "video/mp4"], ["poster", "image/jpeg"]]);
    const raw = await file("raw.exr", "image/x-exr", 9_000_000);
    ids.own = await create("shot", { code: "own", thumbnail: png });
    ids.fromVersion = await create("shot", { code: "from version" });
    ids.poster = await create("shot", { code: "poster" });
    ids.none = await create("shot", { code: "none" });
    await create("version", { entity: { type: "shot", id: ids.own }, media: exr });
    await create("version", { entity: { type: "shot", id: ids.fromVersion }, media: mov });
    await create("version", { entity: { type: "shot", id: ids.fromVersion }, media: exr });
    // The newest version has no file: the newest one with a file counts.
    await create("version", { entity: { type: "shot", id: ids.poster }, media: mov });
    await create("version", { entity: { type: "shot", id: ids.poster } });
    // A file browsers cannot show and that has no renditions gives no picture.
    await create("version", { entity: { type: "shot", id: ids.none }, media: raw });
    const task = await create("task", { entity: { type: "shot", id: ids.own } });
    const taskOfVersions = await create("task", { entity: { type: "shot", id: ids.fromVersion } });
    const empty = await create("version", { entity: { type: "shot", id: ids.poster } });

    const t = await thumbs("admin", "shot");
    assert.equal(t[ids.own].file, png.id);
    assert.match(t[ids.own].url, new RegExp(`^/api/media/${png.id}/original\\?exp=\\d+&sig=`));
    assert.equal(t[ids.fromVersion].file, exr.id);
    assert.match(t[ids.fromVersion].url, /\/thumb\?/);
    assert.deepEqual([t[ids.fromVersion].width, t[ids.fromVersion].height], [200, 100]);
    assert.equal(t[ids.poster].file, mov.id);
    assert.match(t[ids.poster].url, /\/poster\?/);
    assert.equal(t[ids.none], null);
    const tasks = await thumbs("admin", "task");
    assert.equal(tasks[task].file, png.id, "a task shows its shot's own picture");
    assert.equal(tasks[taskOfVersions].file, exr.id, "and the picture its shot shows from versions");
    assert.equal((await thumbs("admin", "version"))[empty].file, mov.id, "a version without media shows its shot's thumbnail");
    assert.equal(t[ids.poster].scrub, undefined, "a video without a scrub sprite has none");

    // Ann may not see versions: only pictures uploaded onto the shots themselves.
    const a = await thumbs("ann", "shot");
    assert.equal(a[ids.own].file, png.id);
    assert.equal(a[ids.fromVersion], null);

    const c = await call("admin", "POST", "/api/columns", { type: "shot", ids: [ids.fromVersion], columns: [{ thumbnail: true, key: "pic" }] });
    assert.equal(c.body.values[ids.fromVersion].pic.file, exr.id);
  });


  test("a video's poster comes with its scrub sprite, not while the file is processed again (ADR-0013)", async () => {
    const mov = await file("scrub.mov", "video/quicktime", 50_000_000, [["web", "video/mp4"], ["poster", "image/jpeg"], ["scrub", "image/jpeg"]]);
    const layout = { frames: 48, columns: 10, rows: 5, tileWidth: 240, tileHeight: 135, interval: 0.5 };
    await db.pool.query("UPDATE renditions SET extra = $2 WHERE file_id = $1 AND kind = 'scrub'", [mov.id, JSON.stringify(layout)]);
    const shot = await create("shot", { code: "scrub" });
    await create("version", { entity: { type: "shot", id: shot }, media: mov });
    const pic = (await thumbs("admin", "shot"))[shot];
    assert.match(pic.url, /\/poster\?/);
    assert.match(pic.scrub.url, new RegExp(`^/api/media/${mov.id}/scrub\\?exp=\\d+&sig=`));
    assert.deepEqual({ ...pic.scrub, url: undefined }, { url: undefined, frames: 48, columns: 10, rows: 5, tileWidth: 240, tileHeight: 135 });
    // The signed address serves the sprite.
    const served = await app.inject({ method: "GET", url: pic.scrub.url });
    assert.notEqual(served.statusCode, 403);

    await db.pool.query("UPDATE files SET status = 'processing' WHERE id = $1", [mov.id]);
    assert.equal((await thumbs("admin", "shot"))[shot].scrub, undefined, "the sprite may change while processed again");
    await db.pool.query("UPDATE files SET status = 'ready' WHERE id = $1", [mov.id]);
    await db.pool.query("UPDATE renditions SET extra = $2 WHERE file_id = $1 AND kind = 'scrub'", [mov.id, JSON.stringify({ frames: 60, columns: 10, rows: 5 })]);
    assert.equal((await thumbs("admin", "shot"))[shot].scrub, undefined, "an incomplete layout is left out");
  });
  test("a project's banner as a picture column: small and large pictures, its colour, the reader's permissions (ADR-0078)", async () => {
    await meta.createField(null, "project", { key: "banner", label: "Banner", type: "image" });
    const pano = await file("pano.png", "image/png", 50 * 1024 ** 2, [
      ["thumb", "image/webp"],
      ["web", "image/webp"],
    ]);
    await db.pool.query("UPDATE renditions SET extra = $2 WHERE file_id = $1 AND kind = 'thumb'", [pano.id, JSON.stringify({ color: "#3366aa" })]);
    const hidden = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Hidden", banner: { id: pano.id } } }] });
    assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
    const current = (await call("admin", "POST", "/api/query", { type: "project", filter: { field: "id", op: "is", value: ids.project } })).body.records[0];
    const set = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "project", id: ids.project, version: current.version, fields: { banner: { id: pano.id } } }] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const read = async (who: string, columns: unknown[]) => call(who, "POST", "/api/query", { type: "project", sort: [{ field: "id" }], columns });

    const big = await read("admin", [{ picture: { field: "banner", large: true } }]);
    assert.equal(big.status, 200, JSON.stringify(big.body));
    const pic = big.body.records.find((r: { id: number }) => r.id === ids.project).columns["@picture:banner"];
    assert.equal(pic.file, pano.id);
    assert.equal(pic.color, "#3366aa");
    assert.match(pic.url, new RegExp(`^/api/media/${pano.id}/thumb\\?`));
    assert.match(pic.large.url, new RegExp(`^/api/media/${pano.id}/web\\?`), "the web rendition, never the 50 MB original");
    // Without `large` only the small picture; the thumbnail column carries the colour too.
    const small = (await read("admin", [{ picture: { field: "banner" }, key: "b" }])).body.records.find((r: { id: number }) => r.id === ids.project).columns.b;
    assert.equal(small.large, undefined);
    assert.equal((await call("admin", "POST", "/api/columns", { type: "project", ids: [ids.project], columns: [{ picture: { field: "banner" } }] })).body.values[ids.project!]["@picture:banner"].color, "#3366aa");

    // Only readers of the project get its banner; a reader who may not see the field cannot ask for it.
    await perms.saveRole("one_project", "One project", [{ entityType: "project", ops: ["view"], where: { field: "id", op: "is", value: ids.project } }]);
    await perms.saveRole("no_banner", "No banner", [{ entityType: "project", ops: ["view"], fields: { view: ["name"] } }]);
    await auth.createUser({ login: "cid", name: "Cid", password: "cid-password-1" });
    await auth.createUser({ login: "dee", name: "Dee", password: "dee-password-1" });
    await perms.assignRole("one_project", { userId: 3 });
    await perms.assignRole("no_banner", { userId: 4 });
    tokens.cid = (await auth.login("cid", "cid-password-1"))!.token;
    tokens.dee = (await auth.login("dee", "dee-password-1"))!.token;
    const cid = await read("cid", [{ picture: { field: "banner", large: true } }]);
    assert.deepEqual(cid.body.records.map((r: { id: number }) => r.id), [ids.project], "the other project is not read at all");
    assert.equal((await read("dee", [{ picture: { field: "banner" } }])).status, 400);

    // Bad specs are refused.
    for (const spec of [{ picture: { field: "name" } }, { picture: { field: "nope" } }, { picture: "banner" }, { picture: { field: "banner", size: 1 } }, { picture: { field: "banner", large: "yes" } }])
      assert.equal((await read("admin", [spec])).status, 400, JSON.stringify(spec));
  });

  test("realtime marks thumbnails stale when their sources change, and export keeps the sources", async () => {
    const schema = await meta.load();
    const access = await perms.accessFor({ id: 1, isAdmin: true } as Parameters<PermissionService["accessFor"]>[0], schema);
    assert.deepEqual([...columnDependencies(db.pool, schema, access, "shot", [{ thumbnail: true }])], ["version"]);
    assert.deepEqual([...columnDependencies(db.pool, schema, access, "task", [{ thumbnail: true }])].sort(), ["shot", "version"]);
    const doc = await exportSchema(db.pool);
    assert.deepEqual(doc.entityTypes.find((t) => t.key === "task")!.thumbnail, [{ field: "thumbnail" }, { path: "entity.thumbnail" }, { link: "entity" }]);
    assert.equal(doc.entityTypes.find((t) => t.key === "shot")!.thumbnail?.length, 2);
  });

  test("a picture from the record's own field shows live: on upload and when its previews are made (ADR-0061)", async () => {
    // A type whose thumbnail is only its own field (as people are): its linked column depends on no other type.
    await meta.createEntityType(null, { key: "crew", label: "Crew" });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms, staleIntervalMs: 0 });
    await hub.start(app.server);
    const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`, { headers: { authorization: `Bearer ${tokens.admin}` } });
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
      const ann = await create("crew", {});
      const bob = await create("crew", {});
      ws.send(JSON.stringify({ t: "sub", sub: "crew", type: "crew", columns: [{ thumbnail: true }] }));
      await waitFor((m) => m.t === "view" && m.sub === "crew", 0);

      // An upload sets the field: the row's picture is stale although no other type changed.
      let mark = inbox.length;
      const png = await file("ann.png", "image/png", 5000);
      const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "crew", id: ann, version: 1, fields: { thumbnail: png } }] });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await waitFor((m) => m.t === "columns_stale", mark), { t: "columns_stale", sub: "crew", ids: [ann] });

      // A picture browsers cannot show appears once the media worker has made its previews, which it announces.
      const tif = await file("bob.tif", "image/tiff", 5000);
      await db.pool.query("UPDATE files SET status = 'processing' WHERE id = $1", [tif.id]);
      await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "crew", id: bob, version: 1, fields: { thumbnail: tif } }] });
      await waitFor((m) => m.t === "columns_stale" && m.ids?.includes(bob), mark);
      assert.deepEqual((await thumbs("admin", "crew"))[bob], { file: tif.id, processing: true }, "progress until the previews");
      await db.pool.query("INSERT INTO renditions (file_id, kind, key, mime, size, width, height) VALUES ($1, 'thumb', 'bob/thumb', 'image/webp', 1, 200, 100)", [tif.id]);
      await db.pool.query("UPDATE files SET status = 'ready' WHERE id = $1", [tif.id]);
      mark = inbox.length;
      await db.pool.query("SELECT pg_notify('files', $1)", [String(tif.id)]);
      assert.deepEqual(await waitFor((m) => m.t === "columns_stale", mark), { t: "columns_stale", sub: "crew", ids: [bob] });
      assert.match((await thumbs("admin", "crew"))[bob].url, /\/thumb\?/);

      // A file no record of the view holds sends nothing.
      mark = inbox.length;
      await db.pool.query("SELECT pg_notify('files', $1)", [String(png.id + 1000)]);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(inbox.slice(mark).some((m) => m.t === "columns_stale"), false);
    } finally {
      ws.close();
      await hub.stop();
    }
  });
});
