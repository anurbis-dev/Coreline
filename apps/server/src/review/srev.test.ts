import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService } from "../files/files.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const T0 = 1_790_000_000_000;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPG = Buffer.from("ffd8ffe000104a464946", "hex");
const dataUrl = (mime: string, b: Buffer) => `data:${mime};base64,${b.toString("base64")}`;

/** A package as Sight writes it (FORMAT.md "Example"), with a picture under a non-hex id. */
const sightPackage = () => ({
  format: "sight-review",
  version: 1,
  app: "Sight 0.120.0",
  exported_at: T0 + 1000,
  author: "Ann",
  asset: { id: "1f0c2a9e5b7d4c31", name: "shot_v002.png", path: "D:/proj/shot_v002.png", ext: ".png", kind: "image", size: 1843211, mtime: 1789990000, width: 1920, height: 1080, duration: null },
  annotations: [
    {
      id: "a1b2c3d4e5f60718",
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
      updated_at: T0 + 100,
      data: { text: "Sky too dark", author: "Ann", created: T0, status: "progress", status_at: T0 + 100, ctx: null, shots: ["0123456789abcdef", "pic-1"], replies: [{ id: "0f1e2d3c4b5a6978", text: "Lifting it", author: "Bob", created: T0 + 90 }] },
    },
    {
      id: "5566778899aabbcc",
      kind: "stroke",
      shape_kind: "brush",
      x: 97,
      y: 37,
      w: 206,
      h: 86,
      rotation: 0,
      z_index: 1,
      color: "#ff3b30",
      locked: 0,
      created_at: T0,
      updated_at: T0,
      data: { color: "#ff3b30", size: 6, opacity: 1, pts: [100, 40, 0.4, 180, 90, 0.8], ctx: null, note: "a1b2c3d4e5f60718", created: T0 },
    },
  ],
  deleted: [{ id: "deadbeefdeadbeef", deleted_at: T0 + 50 }],
  shots: { "0123456789abcdef": dataUrl("image/jpeg", JPG), "pic-1": dataUrl("image/png", PNG) },
});

describe(".srev import and export (ADR-0037)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const call = async (who: string, method: "GET" | "POST", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any>, headers: res.headers };
  };
  const create = async (code: string) => {
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.project }, code } }] });
    return r.body.records[0].id as number;
  };
  const fileCount = async () => Number((await db.pool.query("SELECT count(*) AS n FROM files")).rows[0].n);
  const linkCount = async () => Number((await db.pool.query("SELECT count(*) AS n FROM review_shots")).rows[0].n);
  const upload = async (who: string, name: string, bytes: Buffer, mime: string) => {
    const h = { authorization: `Bearer ${tokens[who]}` };
    const id = (await app.inject({ method: "POST", url: "/api/uploads", headers: h, payload: { name, size: bytes.length, mime } })).json().id as string;
    await app.inject({ method: "PUT", url: `/api/uploads/${id}`, headers: { ...h, "content-type": "application/octet-stream", "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}` }, payload: bytes });
    return (await app.inject({ method: "POST", url: `/api/uploads/${id}/complete`, headers: h, payload: {} })).json().id as number;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "version", label: "Version", projectScoped: true });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "media", label: "Media", type: "file" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    for (const login of ["admin", "ann", "vera", "blind", "artist", "stater"]) await auth.createUser({ login, name: login === "ann" ? "Ann Lee" : login, password: `${login}-password-1`, isAdmin: login === "admin" });
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    const users = new Map((await db.pool.query("SELECT id, login FROM users")).rows.map((r) => [r.login as string, Number(r.id)]));
    await perms.assignRole("editor", { userId: users.get("ann")! });
    await perms.assignRole("viewer", { userId: users.get("vera")! });
    await perms.saveRole("blind", "Blind", [{ entityType: "*", ops: ["view", "edit"], fields: { view: ["code"], edit: ["code"] } }]);
    await perms.assignRole("blind", { userId: users.get("blind")! });
    // Review capabilities (ADR-0039): no review state; only note states.
    await perms.saveRole("artist", "Artist", [{ entityType: "*", ops: ["view", "create", "edit"], review: ["view", "write", "noteState"] }]);
    await perms.saveRole("stater", "Stater", [{ entityType: "*", ops: ["view", "edit"], review: ["view", "noteState"] }]);
    await perms.assignRole("artist", { userId: users.get("artist")! });
    await perms.assignRole("stater", { userId: users.get("stater")! });
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "srev-")))]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "9.9.9", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const login of users.keys()) tokens[login] = (await auth.login(login, `${login}-password-1`))!.token;
    ids.project = (await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }] })).body.records[0].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("an import a capability refuses stores no picture and writes no event (ADR-0039)", async () => {
    const id = await create("caps");
    const base = `/api/review/version/${id}/media`;
    const pkg = sightPackage();
    const status = { ...pkg.annotations[0], id: "57a7e57a7e57a7e5", kind: "status", data: { state: "approved", at: T0, history: [{ state: "approved", at: T0 }] } };
    const events = async () => Number((await db.pool.query("SELECT count(*) FROM events WHERE entity_type = '_review'")).rows[0].count);
    const uploads = async () => Number((await db.pool.query("SELECT count(*) FROM files")).rows[0].count);
    const [e0, u0] = [await events(), await uploads()];
    // The artist may not set the review state: the package with a state row is refused before any picture.
    const a = await call("artist", "POST", `${base}/import`, { ...pkg, annotations: [...pkg.annotations, status] });
    assert.equal(a.status, 403);
    assert.match(a.body.error.message, /"reviewState"/);
    // Note states only: no pictures, no notes.
    assert.equal((await call("stater", "POST", `${base}/import`, pkg)).status, 403);
    assert.deepEqual([await events(), await uploads()], [e0, u0]);
    const got = await call("ann", "GET", base);
    assert.deepEqual([got.body.rows.length, Object.keys(got.body.shots).length], [0, 0]);
    // Without the state row the artist's import lands.
    assert.equal((await call("artist", "POST", `${base}/import`, pkg)).status, 200);
  });

  test("a Sight package imports with its pictures, and exports back as the same review", async () => {
    const id = await create("import");
    const base = `/api/review/version/${id}/media`;
    const imp = await call("ann", "POST", `${base}/import`, sightPackage());
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    assert.deepEqual(imp.body.stats, { added: 2, updated: 0, deleted: 0, unchanged: 0 });
    assert.equal(imp.body.shotsAdded, 2);
    // A non-hex picture id is derived from the bytes, as Sight does, and the note points at it.
    const derived = createHash("sha1").update(PNG).digest("hex").slice(0, 16);
    const read = (await call("vera", "GET", base)).body;
    const n = read.rows.find((r: { kind: string }) => r.kind === "note");
    assert.deepEqual(n.data.shots, ["0123456789abcdef", derived]);
    assert.equal(n.data.author, "Ann", "authors are kept as given");
    assert.deepEqual(Object.keys(read.shots).sort(), ["0123456789abcdef", derived]);

    const exp = await call("vera", "GET", `${base}/export`);
    assert.equal(exp.status, 200);
    assert.match(String(exp.headers["content-disposition"]), /\.srev"$/);
    const pkg = exp.body;
    assert.equal(pkg.format, "sight-review");
    assert.equal(pkg.version, 1);
    assert.equal(pkg.app, "Coreline 9.9.9");
    assert.equal(pkg.author, "vera");
    const server = (await db.pool.query("SELECT id FROM server_identity")).rows[0].id;
    assert.match(server, /^[0-9a-f]{16}$/);
    assert.equal(pkg.asset.id, `coreline:${server}:version:${id}:media`, "no file in the field: the review names the asset");
    assert.deepEqual(pkg.annotations.map((r: { id: string }) => r.id).sort(), ["5566778899aabbcc", "a1b2c3d4e5f60718"]);
    assert.ok(pkg.annotations.every((r: Record<string, unknown>) => !("deleted_at" in r)));
    assert.equal(pkg.shots["0123456789abcdef"], dataUrl("image/jpeg", JPG));
    assert.equal(pkg.shots[derived], dataUrl("image/png", PNG));

    // The same file again: nothing changes, no picture is stored twice.
    const files = await fileCount();
    const again = await call("ann", "POST", `${base}/import`, sightPackage());
    assert.deepEqual(again.body.stats, { added: 0, updated: 0, deleted: 0, unchanged: 2 });
    assert.equal(again.body.shotsAdded, 0);
    assert.equal(again.body.seq, null);
    assert.equal(await fileCount(), files);

    // The export imports into another record as the same rows (Sight's round trip, here between two records).
    const other = await create("copy");
    assert.deepEqual((await call("ann", "POST", `/api/review/version/${other}/media/import`, pkg)).body.stats.added, 2);
    const copy = (await call("ann", "GET", `/api/review/version/${other}/media`)).body;
    assert.deepEqual(copy.rows, read.rows);
  });

  test("bundles, newer versions and other files are refused; a reader cannot import, and no picture is stored", async () => {
    const id = await create("refused");
    const url = `/api/review/version/${id}/media/import`;
    const files = await fileCount();
    assert.equal((await call("vera", "POST", url, sightPackage())).status, 403);
    assert.equal(await fileCount(), files, "nothing stored for a refused import");
    assert.match((await call("ann", "POST", url, { format: "sight-review-bundle", version: 1, packages: [sightPackage(), sightPackage()] })).body.error.message, /bundle/);
    assert.match((await call("ann", "POST", url, { format: "sight-review-bundle", version: 1, packages: [] })).body.error.message, /no clips/);
    assert.match((await call("ann", "POST", url, { format: "sight-review-bundle", version: 2, packages: [sightPackage()] })).body.error.message, /newer Sight/);
    assert.equal((await call("ann", "POST", url, { format: "sight-review-bundle", version: 1 })).status, 400);
    assert.equal((await call("vera", "POST", url, { format: "sight-review-bundle", version: 1, packages: [sightPackage()] })).status, 403);
    assert.match((await call("ann", "POST", url, { ...sightPackage(), version: 2 })).body.error.message, /newer Sight/);
    assert.equal((await call("ann", "POST", url, { format: "other" })).status, 400);
    assert.equal((await call("ann", "POST", url, { ...sightPackage(), annotations: "x" })).status, 400);
    assert.equal((await call("vera", "GET", `/api/review/version/${id}/media`)).body.rows.length, 0);
  });
  test("a bundle of one clip imports as that clip's package (Sight's HTML page answering one clip)", async () => {
    const id = await create("one-clip");
    const res = await call("ann", "POST", `/api/review/version/${id}/media/import`, { format: "sight-review-bundle", version: 1, app: "Sight 0.150.0", author: "Kim", packages: [sightPackage()] });
    assert.equal(res.status, 200);
    assert.equal(res.body.stats.added, 2);
    const read = (await call("ann", "GET", `/api/review/version/${id}/media`)).body;
    assert.deepEqual(read.rows.map((r: { id: string }) => r.id).sort(), ["5566778899aabbcc", "a1b2c3d4e5f60718"]);
  });

  test("a refused import stores nothing; a user who cannot see the field cannot import or export", async () => {
    const id = await create("refused-rows");
    const before = [await fileCount(), await linkCount()];
    const bad = { ...sightPackage(), annotations: [...sightPackage().annotations, { id: { bad: 1 }, kind: "note", data: {} }] };
    assert.equal((await call("ann", "POST", `/api/review/version/${id}/media/import`, bad)).status, 400);
    const nan = { ...sightPackage(), annotations: [{ ...sightPackage().annotations[1]!, x: "1e999" }] };
    assert.equal((await call("ann", "POST", `/api/review/version/${id}/media/import`, nan)).status, 400);
    assert.deepEqual([await fileCount(), await linkCount()], before);
    assert.equal((await call("blind", "POST", `/api/review/version/${id}/media/import`, sightPackage())).status, 404);
    assert.equal((await call("blind", "GET", `/api/review/version/${id}/media/export`)).status, 404);
    assert.deepEqual([await fileCount(), await linkCount()], before);
  });

  test("pictures are told by their bytes; ids in replies and reference images are remapped", async () => {
    const id = await create("pictures");
    const wrapped = JPG.toString("base64").replace(/(.{4})/g, "$1\r\n ");
    const pkg = {
      ...sightPackage(),
      annotations: [
        { ...sightPackage().annotations[0]!, data: { ...sightPackage().annotations[0]!.data, shots: ["ABCDEF0123456789"], replies: [{ id: "0f1e2d3c4b5a6978", text: "see", author: "Bob", created: T0 + 90, shots: ["reply-pic"] }] } },
        { id: "1111111111111111", kind: "image", created_at: T0, updated_at: T0, data: { shot: "ref-pic", x: 0, y: 0, w: 10, h: 10 } },
      ],
      deleted: [],
      shots: {
        ABCDEF0123456789: `data:image/jpeg;base64,${wrapped}`, // upper-case hex, base64 with line breaks
        "reply-pic": dataUrl("image/webp", PNG), // the bytes decide: a PNG
        "ref-pic": dataUrl("image/jpg", JPG),
        "not-a-picture": dataUrl("image/png", Buffer.from("hello not png")),
        empty: "data:image/png;base64,",
      },
    };
    const r = await call("ann", "POST", `/api/review/version/${id}/media/import`, pkg);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.shotsAdded, 3);
    assert.equal(r.body.shotsSkipped, 2);
    const read = (await call("ann", "GET", `/api/review/version/${id}/media`)).body;
    const n = read.rows.find((x: { kind: string }) => x.kind === "note");
    const img = read.rows.find((x: { kind: string }) => x.kind === "image");
    const sha = (b: Buffer) => createHash("sha1").update(b).digest("hex").slice(0, 16);
    assert.deepEqual(n.data.shots, ["abcdef0123456789"]);
    assert.deepEqual(n.data.replies[0].shots, [sha(PNG)]);
    assert.equal(img.data.shot, sha(JPG));
    assert.equal(read.shots[sha(PNG)].mime, "image/png");
    const exp = (await call("ann", "GET", `/api/review/version/${id}/media/export`)).body;
    assert.equal(exp.shots.abcdef0123456789, dataUrl("image/jpeg", JPG));
  });

  test("an export carries only the pictures of live rows, and names the field's file", async () => {
    const file = await upload("ann", "plate_v003.png", PNG, "image/png");
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.project }, code: "with file", media: { id: file } } }] });
    const id = r.body.records[0].id as number;
    await call("ann", "POST", `/api/review/version/${id}/media/import`, sightPackage());
    // Delete the note that holds both pictures.
    assert.equal((await app.inject({ method: "DELETE", url: `/api/review/version/${id}/media/rows/a1b2c3d4e5f60718?deletedAt=${T0 + 10_000}`, headers: { authorization: `Bearer ${tokens.ann}` } })).statusCode, 200);
    const exp = (await call("vera", "GET", `/api/review/version/${id}/media/export`)).body;
    assert.deepEqual(exp.shots, {});
    assert.deepEqual(exp.annotations.map((x: { id: string }) => x.id), ["5566778899aabbcc"]);
    const server = (await db.pool.query("SELECT id FROM server_identity")).rows[0].id;
    assert.equal(exp.asset.id, `coreline:${server}:${file}`);
    assert.equal(exp.asset.name, "plate_v003.png");
    assert.equal(exp.asset.ext, ".png");
    assert.equal(exp.asset.size, PNG.length);
  });

  test("many imports of one package at once store each picture once, and never lock up the pool", async () => {
    const id = await create("concurrent");
    const files = await fileCount();
    // More imports than the test pool has connections (8): waiting ones must not starve the one storing pictures.
    const res = await Promise.all(Array.from({ length: 12 }, () => call("ann", "POST", `/api/review/version/${id}/media/import`, sightPackage())));
    assert.deepEqual(res.map((x) => x.status), Array(12).fill(200));
    assert.equal(await fileCount(), files + 2);
    assert.equal(res.reduce((n, x) => n + x.body.shotsAdded, 0), 2);
  });

  test("imports into more reviews at once than the pool has connections all finish", async () => {
    const records = await Promise.all(Array.from({ length: 12 }, (_, i) => create(`parallel-${i}`)));
    const res = await Promise.all(records.map((id) => call("ann", "POST", `/api/review/version/${id}/media/import`, sightPackage())));
    assert.deepEqual(res.map((x) => x.status), Array(12).fill(200));
    assert.equal(Number((await db.pool.query("SELECT count(*) AS n FROM review_shot_leases")).rows[0].n), 0, "leases are given back");
  });

  test("upload limits answer as for any upload", async () => {
    const id = await create("limits");
    await db.pool.query("INSERT INTO settings (key, value) VALUES ('uploads.dailyBytesPerUser', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    try {
      const r = await call("ann", "POST", `/api/review/version/${id}/media/import`, sightPackage());
      assert.equal(r.status, 429);
      assert.equal(r.body.error.code, "limit_exceeded");
    } finally {
      await db.pool.query("DELETE FROM settings WHERE key = 'uploads.dailyBytesPerUser'");
    }
  });
});
