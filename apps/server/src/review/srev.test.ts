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

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "version", label: "Version", projectScoped: true });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "media", label: "Media", type: "file" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    for (const login of ["admin", "ann", "vera"]) await auth.createUser({ login, name: login === "ann" ? "Ann Lee" : login, password: `${login}-password-1`, isAdmin: login === "admin" });
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    const users = new Map((await db.pool.query("SELECT id, login FROM users")).rows.map((r) => [r.login as string, Number(r.id)]));
    await perms.assignRole("editor", { userId: users.get("ann")! });
    await perms.assignRole("viewer", { userId: users.get("vera")! });
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "srev-")))]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "9.9.9", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const login of users.keys()) tokens[login] = (await auth.login(login, `${login}-password-1`))!.token;
    ids.project = (await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }] })).body.records[0].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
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
    assert.equal(pkg.asset.id, `coreline:localhost:version:${id}:media`, "no file in the field: the review names the asset");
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
    assert.match((await call("ann", "POST", url, { format: "sight-review-bundle", version: 1, packages: [] })).body.error.message, /bundle/);
    assert.match((await call("ann", "POST", url, { ...sightPackage(), version: 2 })).body.error.message, /newer Sight/);
    assert.equal((await call("ann", "POST", url, { format: "other" })).status, 400);
    assert.equal((await call("ann", "POST", url, { ...sightPackage(), annotations: "x" })).status, 400);
    assert.equal((await call("vera", "GET", `/api/review/version/${id}/media`)).body.rows.length, 0);
  });
});
