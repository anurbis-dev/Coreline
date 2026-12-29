import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { S3Storage } from "../files/s3.ts";
import { FileService, moveFile } from "../files/files.ts";
import { fakeS3, type FakeServer } from "../files/fake-storage-servers.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const KEYS = { bucket: "media", accessKeyId: "AKIDTEST", secretAccessKey: "secret", region: "auto" };

describe("files in an object storage", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let s3: FakeServer;
  let disk: DiskStorage;
  let storages: StorageRegistry;
  const tokens: Record<string, string> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT", url: string, opts: { json?: unknown; body?: Buffer; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { authorization: `Bearer ${tokens[who]}`, ...(opts.headers ?? {}) };
    if (opts.body) headers["content-type"] = "application/octet-stream";
    const res = await app.inject({ method, url, headers, ...(opts.json !== undefined ? { payload: opts.json as object } : opts.body ? { payload: opts.body } : {}) });
    return { status: res.statusCode, body: String(res.headers["content-type"] ?? "").includes("json") ? res.json() : {}, headers: res.headers };
  };
  const upload = async (data: Buffer, name = "plate.mov") => {
    const created = await call("ann", "POST", "/api/uploads", { json: { name, size: data.length, mime: "video/quicktime" } });
    const id = created.body.id as string;
    await call("ann", "PUT", `/api/uploads/${id}`, { body: data, headers: { "content-range": `bytes 0-${data.length - 1}/${data.length}` } });
    const done = await call("ann", "POST", `/api/uploads/${id}/complete`, { json: {} });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return done.body as { id: number; urls: Record<string, string> };
  };

  before(async () => {
    db = await createTestDb();
    s3 = await fakeS3(KEYS);
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    disk = new DiskStorage(await mkdtemp(join(tmpdir(), "files-")));
    storages = new StorageRegistry([disk, new S3Storage({ endpoint: s3.url, ...KEYS })], "s3");
    const files = new FileService(db.pool, storages, "test-secret-long-enough", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
  });
  after(async () => {
    await app.close();
    await s3.close();
    await db.drop();
  });

  test("an upload is staged on disk, then lands in the default storage; media links go straight to it", async () => {
    const data = randomBytes(50_000);
    const file = await upload(data);
    const row = (await db.pool.query("SELECT storage, key FROM files WHERE id = $1", [file.id])).rows[0];
    assert.equal(row.storage, "s3");
    assert.ok(s3.objects.get(row.key)?.equals(data));
    assert.equal(await disk.stat(row.key), null, "the staged copy is gone");

    const media = await app.inject({ method: "GET", url: file.urls.original!.replace(/^https?:\/\/[^/]+/, "") });
    assert.equal(media.statusCode, 302);
    assert.equal(media.headers["cache-control"], "no-store");
    const direct = await fetch(String(media.headers.location), { headers: { range: "bytes=0-9" } });
    assert.equal(direct.status, 206);
    assert.ok(Buffer.from(await direct.arrayBuffer()).equals(data.subarray(0, 10)));
  });

  test("the scrub sound is sent from the server, not redirected, so the player's fetch stays on this origin (ADR-0116)", async () => {
    const file = await upload(randomBytes(1000), "sound.mov");
    const pcm = Buffer.from(Int16Array.from({ length: 4000 }, (_, i) => i).buffer);
    s3.objects.set(`media/${file.id}/scrub_audio.pcm`, pcm);
    await db.pool.query(`INSERT INTO renditions (file_id, kind, key, mime, size, extra) VALUES ($1, 'scrub_audio', $2, 'application/octet-stream', $3, '{"sampleRate":16000}')`, [file.id, `media/${file.id}/scrub_audio.pcm`, pcm.length]);
    const described = (await call("ann", "GET", `/api/files/${file.id}`)).body as { urls: Record<string, string> };
    const url = described.urls.scrub_audio!.replace(/^https?:\/\/[^/]+/, "");
    const res = await app.inject({ method: "GET", url, headers: { range: "bytes=2000-2999" } });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers["content-range"], `bytes 2000-2999/${pcm.length}`);
    assert.ok(res.rawPayload.equals(pcm.subarray(2000, 3000)));
    // Other renditions of the same file still go straight to the storage.
    assert.equal((await app.inject({ method: "GET", url: described.urls.original!.replace(/^https?:\/\/[^/]+/, "") })).statusCode, 302);
  });

  test("administrators see storages, check them, and move older files", async () => {
    // A file written before S3 became the default, with a rendition.
    const old = Buffer.from("old file on disk");
    await disk.put("originals/00/00/old", Readable.from([old]), old.length);
    await disk.put("media/old/web.mp4", Readable.from([Buffer.from("web")]), 3);
    const f = await db.pool.query(`INSERT INTO files (storage, key, name, size, mime, sha256, status) VALUES ('disk', 'originals/00/00/old', 'old.mov', $1, 'video/quicktime', 'x', 'ready') RETURNING id`, [old.length]);
    const id = Number(f.rows[0].id);
    await db.pool.query(`INSERT INTO renditions (file_id, kind, key, mime, size) VALUES ($1, 'web', 'media/old/web.mp4', 'video/mp4', 3)`, [id]);

    assert.equal((await call("ann", "GET", "/api/admin/storage")).status, 403);
    const summary = (await call("admin", "GET", "/api/admin/storage")).body;
    assert.equal(summary.default, "s3");
    assert.deepEqual(summary.storages.find((x: { name: string }) => x.name === "disk"), { name: "disk", files: 1, bytes: old.length + 3 });

    for (const name of ["disk", "s3"]) assert.equal((await call("admin", "POST", "/api/admin/storage/check", { json: { storage: name } })).body.ok, true, name);
    assert.equal((await call("admin", "POST", "/api/admin/storage/check", { json: { storage: "gdrive" } })).status, 404);
    assert.equal([...s3.objects.keys()].filter((k) => k.startsWith("checks/")).length, 0, "check objects are removed");

    const moved = await call("admin", "POST", "/api/admin/storage/move", { json: { to: "s3" } });
    assert.deepEqual(moved.body, { queued: 0, moved: 1 });
    assert.equal((await db.pool.query("SELECT storage FROM files WHERE id = $1", [id])).rows[0].storage, "s3");
    assert.equal(s3.objects.get("media/old/web.mp4")?.toString(), "web");
    assert.equal(await disk.stat("originals/00/00/old"), null);
    assert.equal(await moveFile(db.pool, storages, id, "s3"), false, "already there");
  });

  test("a failed copy leaves the file where it was", async () => {
    const data = Buffer.from("stays on disk");
    await disk.put("originals/00/00/stay", Readable.from([data]), data.length);
    const f = await db.pool.query(`INSERT INTO files (storage, key, name, size, mime, sha256, status) VALUES ('disk', 'originals/00/00/stay', 's.mov', $1, 'video/quicktime', 'x', 'ready') RETURNING id`, [data.length]);
    const broken = new StorageRegistry([disk, new S3Storage({ endpoint: s3.url, ...KEYS, secretAccessKey: "wrong" })]);
    await assert.rejects(moveFile(db.pool, broken, Number(f.rows[0].id), "s3"), /HTTP 403/);
    assert.equal((await db.pool.query("SELECT storage FROM files WHERE id = $1", [f.rows[0].id])).rows[0].storage, "disk");
    assert.ok(await disk.stat("originals/00/00/stay"));
  });
});
