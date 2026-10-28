import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { DiskStorage, StorageRegistry } from "../../server/src/files/storage.ts";
import { MEDIA_QUEUE, PgBossMediaQueue } from "../../server/src/files/queue.ts";
import { fit, probe, processFile, runTool } from "./media.ts";
import { deleteDueOriginals, FileService } from "../../server/src/files/files.ts";
import { updateSettings } from "../../server/src/settings.ts";

const hasFfmpeg = await runTool("ffmpeg", ["-version"]).then(
  () => true,
  () => false,
);
if (!hasFfmpeg && process.env.CI) throw new Error("ffmpeg is required in CI");

test("fit keeps aspect ratio, even sizes, and never upscales", () => {
  assert.deepEqual(fit(3840, 2160, 1920), { width: 1920, height: 1080 });
  assert.deepEqual(fit(640, 360, 1920), { width: 640, height: 360 });
  assert.deepEqual(fit(1000, 4000, 480, true), { width: 120, height: 480 });
  assert.deepEqual(fit(1001, 333, 240), { width: 240, height: 80 });
});

describe("media processing", { skip: skipWithoutDb || (hasFfmpeg ? false : "ffmpeg not installed") }, () => {
  let db: TestDb;
  let root = "";
  let storages: StorageRegistry;
  const src = join(tmpdir(), `media-src-${process.pid}`);

  /** Puts a local file into storage and registers it as uploaded. */
  const addFile = async (path: string, name: string, mime: string): Promise<number> => {
    const key = `originals/test/${name}`;
    await storages.default.put(key, (await import("node:fs")).createReadStream(path), (await (await import("node:fs/promises")).stat(path)).size);
    const r = await db.pool.query(`INSERT INTO files (storage, key, name, size, mime, sha256) VALUES ('disk', $1, $2, 1, $3, 'x') RETURNING id`, [key, name, mime]);
    return Number(r.rows[0].id);
  };

  before(async () => {
    db = await createTestDb();
    root = await mkdtemp(join(tmpdir(), "media-store-"));
    storages = new StorageRegistry([new DiskStorage(root)]);
    await (await import("node:fs/promises")).mkdir(src, { recursive: true });
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(src, "clip.mov")]);
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1000x500", "-frames:v", "1", join(src, "still.png")]);
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240", "-frames:v", "1", "-c:v", "exr", join(src, "plate.exr")]);
    await writeFile(join(src, "notes.txt"), "not media");
  });
  after(() => db.drop());

  test("probe tells video, image, and other apart", async () => {
    const v = await probe(join(src, "clip.mov"));
    assert.equal(v.kind, "video");
    assert.equal(v.width, 640);
    assert.equal(Math.round(v.fps!), 30);
    assert.ok(Math.abs(v.duration! - 4) < 0.2);
    assert.equal(v.hasAudio, true);
    assert.equal((await probe(join(src, "still.png"))).kind, "image");
    assert.equal((await probe(join(src, "plate.exr"))).kind, "image");
    assert.equal((await probe(join(src, "notes.txt"))).kind, "other");
  });

  test("a video gets a fast-start web version, a poster, and a scrub sprite", async () => {
    const id = await addFile(join(src, "clip.mov"), "clip.mov", "video/quicktime");
    await processFile(db.pool, storages, id);
    const f = (await db.pool.query("SELECT * FROM files WHERE id = $1", [id])).rows[0];
    assert.equal(f.status, "ready");
    assert.equal(f.kind, "video");
    const r = Object.fromEntries((await db.pool.query("SELECT * FROM renditions WHERE file_id = $1", [id])).rows.map((x) => [x.kind, x]));
    assert.deepEqual(Object.keys(r).sort(), ["poster", "scrub", "web"]);

    const web = join(root, r.web.key);
    const webProbe = await probe(web);
    assert.equal(webProbe.kind, "video");
    assert.equal(webProbe.hasAudio, true);
    const bytes = await readFile(web);
    assert.ok(bytes.indexOf("moov") < bytes.indexOf("mdat"), "moov atom first: playback starts before the download ends");

    // 4 s at 30 fps = 120 frames, capped at 60: 10 per row, 6 rows of 240x136 tiles.
    assert.deepEqual(r.scrub.extra, { frames: 60, columns: 10, rows: 6, tileWidth: 240, tileHeight: 136, interval: f.duration / 60 });
    const sprite = await probe(join(root, r.scrub.key));
    assert.equal(sprite.width, 2400);
    assert.equal(sprite.height, 816);
    assert.equal((await probe(join(root, r.poster.key))).kind, "image");
  });

  test("images get web and thumbnail versions; other files are kept as they are", async () => {
    for (const name of ["still.png", "plate.exr"]) {
      const id = await addFile(join(src, name), name, "image/png");
      await processFile(db.pool, storages, id);
      const r = (await db.pool.query("SELECT kind, width, height FROM renditions WHERE file_id = $1 ORDER BY kind", [id])).rows;
      assert.deepEqual(r.map((x) => x.kind), ["thumb", "web"], name);
    }
    const thumb = (await db.pool.query("SELECT r.width, r.height FROM renditions r JOIN files f ON f.id = r.file_id WHERE f.name = 'still.png' AND r.kind = 'thumb'")).rows[0];
    assert.deepEqual(thumb, { width: 480, height: 240 });
    const id = await addFile(join(src, "notes.txt"), "notes.txt", "text/plain");
    await processFile(db.pool, storages, id);
    const f = (await db.pool.query("SELECT status, kind FROM files WHERE id = $1", [id])).rows[0];
    assert.deepEqual(f, { status: "ready", kind: "other" });
  });

  test("files past the size or duration ceiling are kept without previews", async () => {
    await updateSettings(db.pool, null, { "media.maxProcessDuration": 2 });
    const id = await addFile(join(src, "clip.mov"), "long.mov", "video/quicktime");
    await processFile(db.pool, storages, id);
    const f = (await db.pool.query("SELECT status, kind, skipped, processed_at FROM files WHERE id = $1", [id])).rows[0];
    assert.equal(f.status, "ready");
    assert.equal(f.kind, "video");
    assert.equal(f.skipped, "too_large");
    assert.ok(f.processed_at);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM renditions WHERE file_id = $1", [id])).rows[0].n, 0);
    await updateSettings(db.pool, null, { "media.maxProcessDuration": null });
  });

  test("in delete mode, originals of processed media go after the delay; other files stay", async () => {
    const files = new FileService(db.pool, storages, "test-secret-long-enough", null);
    const media = await addFile(join(src, "still.png"), "sweep.png", "image/png");
    const other = await addFile(join(src, "notes.txt"), "sweep.txt", "text/plain");
    for (const id of [media, other]) await processFile(db.pool, storages, id);
    const key = (await files.get(media))!.key;

    assert.equal(await deleteDueOriginals(db.pool, storages), 0, "keep mode deletes nothing");
    await updateSettings(db.pool, null, { "media.originals": "delete" });
    assert.equal(await deleteDueOriginals(db.pool, storages), 0, "the 24-hour delay has not passed");
    await updateSettings(db.pool, null, { "media.deleteOriginalsAfterHours": 0 });
    const deleted = await deleteDueOriginals(db.pool, storages);
    assert.ok(deleted >= 1);

    assert.equal(await storages.default.stat(key), null);
    const d = (await files.describe(media))!;
    assert.equal(d.originalDeleted, true);
    assert.equal("original" in (d.urls as object), false);
    assert.ok((d.urls as Record<string, string>).web);
    assert.equal(await files.locate(media, "original"), null);
    assert.ok(await files.locate(media, "web"));
    // Not media: no other copy exists, so it is never deleted.
    assert.equal((await files.describe(other))!.originalDeleted, false);
    assert.ok(await storages.default.stat((await files.get(other))!.key));
    await updateSettings(db.pool, null, { "media.originals": null, "media.deleteOriginalsAfterHours": null });
  });

  test("jobs flow through the pg-boss queue", async () => {
    await copyFile(join(src, "still.png"), join(src, "queued.png"));
    const id = await addFile(join(src, "queued.png"), "queued.png", "image/png");
    const queue = new PgBossMediaQueue(db.url);
    await queue.start();
    await queue.boss.work<{ fileId: number }>(MEDIA_QUEUE, { pollingIntervalSeconds: 0.5 }, async ([job]) => processFile(db.pool, storages, job!.data.fileId));
    await queue.enqueue(id);
    let status = "processing";
    for (let i = 0; i < 60 && status !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = (await db.pool.query("SELECT status FROM files WHERE id = $1", [id])).rows[0].status;
    }
    await queue.stop();
    assert.equal(status, "ready");
  });
});
