import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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
import { makeZip } from "../files/zip-testing.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("uploads and media delivery", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const data = randomBytes(300_000);
  const sha = createHash("sha256").update(data).digest("hex");

  const call = async (who: string | null, method: "GET" | "POST" | "PUT" | "PATCH", url: string, opts: { json?: unknown; body?: Buffer; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (who) headers.authorization = `Bearer ${tokens[who]}`;
    if (opts.body) headers["content-type"] = "application/octet-stream";
    const res = await app.inject({ method, url, headers, ...(opts.json !== undefined ? { payload: opts.json as object } : opts.body ? { payload: opts.body } : {}) });
    let body: unknown = res.rawPayload;
    if (String(res.headers["content-type"] ?? "").includes("json")) body = res.json();
    return { status: res.statusCode, body: body as Record<string, any>, raw: res.rawPayload, headers: res.headers };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "version", label: "Version" });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "movie", label: "Movie", type: "file" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.saveRole("blind", "Blind", [{ entityType: "version", ops: ["view"], fields: { view: ["code"] } }]);
    await perms.assignRole("editor", { userId: 2 });
    await perms.assignRole("editor", { userId: 3 });
    const storage = new DiskStorage(await mkdtemp(join(tmpdir(), "files-")));
    const files = new FileService(db.pool, new StorageRegistry([storage]), "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    await call("admin", "POST", "/api/batch", { json: { ops: [{ op: "create", type: "project", fields: { name: "P" } }] } });
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  let fileId = 0;
  let urls: Record<string, string> = {};

  test("a chunked upload resumes after a dropped chunk and completes with a checksum", async () => {
    const created = await call("ann", "POST", "/api/uploads", { json: { name: "plate.mov", size: data.length, mime: "video/quicktime" } });
    assert.equal(created.status, 201);
    const id = created.body.id as string;
    const put = (start: number, end: number, who = "ann") =>
      call(who, "PUT", `/api/uploads/${id}`, { body: data.subarray(start, end + 1), headers: { "content-range": `bytes ${start}-${end}/${data.length}` } });

    assert.equal((await put(0, 99_999)).body.received, 100_000);
    // A retry of an old chunk, or a gap, is refused with the offset to resume from.
    const wrong = await put(0, 99_999);
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error.details.received, 100_000);
    assert.equal((await put(150_000, 199_999)).status, 409);
    // Someone else cannot write into Ann's upload.
    assert.equal((await put(100_000, 199_999, "bob")).status, 404);
    assert.equal((await call("ann", "GET", `/api/uploads/${id}`)).body.received, 100_000);
    // Completing early is refused.
    assert.equal((await call("ann", "POST", `/api/uploads/${id}/complete`, { json: {} })).status, 409);
    await put(100_000, data.length - 1);
    assert.equal((await call("ann", "POST", `/api/uploads/${id}/complete`, { json: { sha256: "0".repeat(64) } })).status, 400);
    const done = await call("ann", "POST", `/api/uploads/${id}/complete`, { json: { sha256: sha } });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.sha256, sha);
    assert.equal(done.body.status, "ready");
    fileId = done.body.id;
    urls = done.body.urls;
  });

  test("media is served by signed URL with byte ranges", async () => {
    const path = new URL(urls.original!, "http://x");
    const full = await call(null, "GET", path.pathname + path.search);
    assert.equal(full.status, 200);
    assert.ok(Buffer.compare(full.raw, data) === 0);
    // Opened as a page, a file never runs a script (ADR-0067).
    assert.match(String(full.headers["content-security-policy"]), /^sandbox; default-src 'none'/);
    assert.equal(full.headers["x-content-type-options"], "nosniff");
    const part = await call(null, "GET", path.pathname + path.search, { headers: { range: "bytes=1000-1999" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-range"], `bytes 1000-1999/${data.length}`);
    assert.ok(Buffer.compare(part.raw, data.subarray(1000, 2000)) === 0);
    const tail = await call(null, "GET", path.pathname + path.search, { headers: { range: "bytes=-10" } });
    assert.ok(Buffer.compare(tail.raw, data.subarray(-10)) === 0);
    assert.equal((await call(null, "GET", path.pathname + path.search, { headers: { range: `bytes=${data.length}-` } })).status, 416);
    const forged = path.search.replace(/sig=[^&]+/, "sig=AAAA");
    assert.equal((await call(null, "GET", path.pathname + forged)).status, 403);
    assert.equal((await call(null, "GET", `/api/media/${fileId}/original?exp=1&sig=x`)).status, 403);
  });

  test("files are attached by their uploader and reached through records the reader may see", async () => {
    const steal = await call("bob", "POST", "/api/batch", { json: { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: 1 }, code: "v1", movie: { id: fileId } } }] } });
    assert.equal(steal.status, 403);
    const w = await call("ann", "POST", "/api/batch", { json: { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: 1 }, code: "v1", movie: { id: fileId } } }] } });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const rec = w.body.records[0];
    assert.deepEqual(rec.fields.movie, { id: fileId, name: "plate.mov", size: data.length, mime: "video/quicktime" });
    // Bob may edit the record and keep the file, even though he did not upload it.
    const keep = await call("bob", "POST", "/api/batch", { json: { ops: [{ op: "update", type: "version", id: rec.id, version: 1, fields: { code: "v1b", movie: { id: fileId } } }] } });
    assert.equal(keep.status, 200, JSON.stringify(keep.body));

    const viaRecord = await call("bob", "GET", `/api/records/version/${rec.id}/files/movie`);
    assert.equal(viaRecord.status, 200);
    assert.ok(viaRecord.body.urls.original);
    // A reader who cannot see the field gets no URL.
    await new PermissionService(db.pool).unassignRole("editor", { userId: 3 });
    await new PermissionService(db.pool).assignRole("blind", { userId: 3 });
    assert.equal((await call("bob", "GET", `/api/records/version/${rec.id}/files/movie`)).status, 404);

    // A file dropped on a cell (gap audit row 10) is an upload and a field write: without the edit right on the field
    // the schema says so (the web shows no drop target) and the write is refused.
    await new PermissionService(db.pool).saveRole("reader", "Reader", [{ entityType: "version", ops: ["view", "edit"], fields: { edit: ["code"] } }]);
    await new PermissionService(db.pool).unassignRole("blind", { userId: 3 });
    await new PermissionService(db.pool).assignRole("reader", { userId: 3 });
    const schema = (await call("bob", "GET", "/api/schema")).body;
    const movie = schema.entityTypes.find((t: { key: string }) => t.key === "version").fields.find((f: { key: string }) => f.key === "movie");
    assert.deepEqual([movie.editable, schema.entityTypes.find((t: { key: string }) => t.key === "version").fields.find((f: { key: string }) => f.key === "code").editable], [false, true]);
    const up = await call("bob", "POST", "/api/uploads", { json: { name: "drop.png", size: 4, mime: "image/png" } });
    assert.equal(up.status, 201);
    assert.equal((await call("bob", "PUT", `/api/uploads/${up.body.id}`, { body: Buffer.from("abcd"), headers: { "content-range": "bytes 0-3/4" } })).status, 200);
    const dropped = await call("bob", "POST", `/api/uploads/${up.body.id}/complete`, { json: {} });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
    const current = (await call("ann", "POST", "/api/query", { json: { type: "version", filter: { field: "id", op: "is", value: rec.id } } })).body.records[0];
    const refused = await call("bob", "POST", "/api/batch", { json: { ops: [{ op: "update", type: "version", id: rec.id, version: current.version, fields: { movie: { id: dropped.body.id } } }] } });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal((await call("ann", "POST", "/api/query", { json: { type: "version", filter: { field: "id", op: "is", value: rec.id } } })).body.records[0].fields.movie.id, fileId, "unchanged");
  });

  test("uploads need a signed-in user and sane input", async () => {
    assert.equal((await call(null, "POST", "/api/uploads", { json: { name: "x", size: 1 } })).status, 401);
    assert.equal((await call("ann", "POST", "/api/uploads", { json: { name: "../evil", size: 1 } })).status, 400);
    assert.equal((await call("ann", "POST", "/api/uploads", { json: { name: "huge", size: 10 ** 12 } })).status, 413);
  });

  test("administrators set upload limits; people see what is left and are stopped at the limit", async () => {
    assert.equal((await call("ann", "GET", "/api/settings")).status, 403);
    assert.equal((await call("ann", "PATCH", "/api/settings", { json: { "uploads.maxFileSize": 1 } })).status, 403);
    assert.equal((await call("admin", "PATCH", "/api/settings", { json: { "uploads.maxFileSize": "big" } })).status, 400);
    const set = await call("admin", "PATCH", "/api/settings", {
      json: { "uploads.maxFileSize": 1_000_000, "uploads.dailyBytesPerUser": data.length + 1_500_000, "uploads.maxActivePerUser": 2 },
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal((await call("admin", "GET", "/api/settings")).body.defaults["media.originals"], "keep");

    // Ann already uploaded the 300 KB plate today.
    const limits = (await call("ann", "GET", "/api/uploads/limits")).body;
    assert.deepEqual(limits, { maxFileSize: 1_000_000, dailyBytes: data.length + 1_500_000, usedToday: data.length, remainingToday: 1_500_000, maxActive: 2, active: 0 });

    const big = await call("ann", "POST", "/api/uploads", { json: { name: "big.mov", size: 1_000_001 } });
    assert.equal(big.status, 413);
    assert.equal(big.body.error.details.maxFileSize, 1_000_000);
    assert.equal((await call("ann", "POST", "/api/uploads", { json: { name: "a.mov", size: 900_000 } })).status, 201);
    // Unfinished uploads count toward the daily volume: 600 KB left, so 900 KB more is refused.
    const daily = await call("ann", "POST", "/api/uploads", { json: { name: "b.mov", size: 900_000 } });
    assert.equal(daily.status, 429);
    assert.equal(daily.body.error.code, "limit_exceeded");
    assert.equal((await call("ann", "POST", "/api/uploads", { json: { name: "c.mov", size: 10 } })).status, 201);
    assert.equal((await call("ann", "POST", "/api/uploads", { json: { name: "d.mov", size: 10 } })).status, 429, "two unfinished uploads at most");
    // Administrators have no daily limit; the per-file limit applies to everyone.
    assert.equal((await call("admin", "GET", "/api/uploads/limits")).body.remainingToday, null);
    assert.equal((await call("admin", "POST", "/api/uploads", { json: { name: "e.mov", size: 1_000_001 } })).status, 413);
    await call("admin", "PATCH", "/api/settings", { json: { "uploads.maxFileSize": null, "uploads.dailyBytesPerUser": null, "uploads.maxActivePerUser": null } });
  });

  test("a zip's members by a signed URL in the path: listed, found by name, never served as a page (ADR-0040)", async () => {
    const tex = Buffer.alloc(3000, 9);
    const zip = makeZip([
      { name: "car/car.gltf", data: '{"asset":{"version":"2.0"}}', deflate: true },
      { name: "car/Tex/Paint.PNG", data: tex, deflate: true },
      { name: "readme.html", data: "<script>alert(1)</script>" },
      { name: "100% a#b.png", data: "pct" },
    ]);
    const up = await call("ann", "POST", "/api/uploads", { json: { name: "car.zip", size: zip.length, mime: "application/zip" } });
    await call("ann", "PUT", `/api/uploads/${up.body.id}`, { body: zip, headers: { "content-range": `bytes 0-${zip.length - 1}/${zip.length}` } });
    const done = await call("ann", "POST", `/api/uploads/${up.body.id}/complete`, { json: {} });
    const base = String(done.body.urls.zip);
    assert.match(base, /^\/api\/media\/\d+\/zip\/\d+\/[\w-]+\/$/);
    // No session needed, as for other media; the signature is the key.
    const list = await call(null, "GET", base);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.members, [
      { path: "car/car.gltf", size: 27 },
      { path: "car/Tex/Paint.PNG", size: 3000 },
      { path: "readme.html", size: 25 },
      { path: "100% a#b.png", size: 3 },
    ]);
    // A name with %, a space and #: encoded once by the client, decoded once by the router.
    assert.equal(String((await call(null, "GET", base + encodeURIComponent("100% a#b.png"))).raw), "pct");
    const gltf = await call(null, "GET", `${base}car/car.gltf`);
    assert.equal(gltf.headers["content-type"], "model/gltf+json");
    assert.equal(String(gltf.raw), '{"asset":{"version":"2.0"}}');
    // A texture named relative to the model, in another letter case or folder, is still found.
    for (const name of ["car/Tex/Paint.PNG", "car/tex/paint.png", "car/textures/Paint.png"]) {
      const r = await call(null, "GET", base + name.split("/").map(encodeURIComponent).join("/"));
      assert.equal(r.status, 200, name);
      assert.equal(r.headers["content-type"], "image/png");
      assert.deepEqual(r.raw, tex);
    }
    const page = await call(null, "GET", `${base}readme.html`);
    assert.equal(page.headers["content-type"], "application/octet-stream");
    assert.match(String(page.headers["content-security-policy"]), /sandbox/);
    assert.match(String(page.headers["content-disposition"]), /^attachment/);
    assert.equal((await call(null, "GET", `${base}missing.png`)).status, 404);
    assert.equal((await call(null, "GET", `${base}..%2F..%2Fetc%2Fpasswd`)).status, 404);
    // A wrong or expired signature, or another file's: 403 (the review screen re-reads its URLs on a 403).
    const [, id, exp, sig] = /\/api\/media\/(\d+)\/zip\/(\d+)\/([\w-]+)\//.exec(base)!;
    assert.equal((await call(null, "GET", `/api/media/${id}/zip/${exp}/${sig}x/car/car.gltf`)).status, 403);
    assert.equal((await call(null, "GET", `/api/media/${id}/zip/${Number(exp) - 1}/${sig}/car/car.gltf`)).status, 403);
    assert.equal((await call(null, "GET", `/api/media/${Number(id) + 1}/zip/${exp}/${sig}/car/car.gltf`)).status, 403);
    // A file that is not an archive has no zip URL.
    assert.equal(fileId > 0 ? (await call("ann", "GET", `/api/files/${fileId}`)).body.urls.zip : undefined, undefined);
  });
});
