import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { DiskStorage, StorageRegistry } from "../../server/src/files/storage.ts";
import { MEDIA_QUEUE, PgBossMediaQueue } from "../../server/src/files/queue.ts";
import { dominantColor, fit, fitBox, isWideColour, makeScrubAudio, makeVideoRenditions, probe, processFile, runTool, SCRUB_AUDIO, scrubAudioArgs, SCRUB_COPY, scrubCopyArgs, sourceMatrix, webVideoArgs, type Probe } from "./media.ts";
import { mediaOptions } from "../../server/src/files/media-settings.ts";
import { emptyTrash } from "../../server/src/files/files.ts";
import { loadSettings, SETTINGS } from "../../server/src/settings.ts";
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

test("fitBox caps the long and the short side in either orientation, never upscaling", () => {
  assert.deepEqual(fitBox(3840, 2160, 1920, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(fitBox(2160, 3840, 1920, 1080), { width: 1080, height: 1920 }, "portrait keeps its 1080 width");
  assert.deepEqual(fitBox(4096, 1716, 1920, 1080), { width: 1920, height: 804 }, "scope is capped by its width");
  assert.deepEqual(fitBox(1440, 1080, 1920, 1080), { width: 1440, height: 1080 });
  assert.deepEqual(fitBox(640, 360, 3840, 2160), { width: 640, height: 360 });
});

test("the dominant colour is the most saturated bucket's mean, not the grey that covers more of the picture", () => {
  const px = (r: number, g: number, b: number, n: number) => Array.from({ length: n }, () => [r, g, b]).flat();
  // 60 % mid grey, 30 % orange, 10 % near-white: orange wins.
  assert.equal(dominantColor(new Uint8Array([...px(128, 128, 128, 60), ...px(230, 120, 20, 20), ...px(226, 124, 24, 10), ...px(250, 250, 250, 10)])), "#e57915");
  // A grey picture gives its grey; nothing gives null.
  assert.equal(dominantColor(new Uint8Array(px(100, 100, 100, 9))), "#646464");
  assert.equal(dominantColor(new Uint8Array(0)), null);
  // Near-black pixels count little even when "saturated".
  assert.equal(dominantColor(new Uint8Array([...px(20, 0, 0, 80), ...px(40, 90, 200, 20)])), "#285ac8");
});

test("untagged sources are read as players read them: BT.709 for HD, BT.601 below", () => {
  assert.equal(sourceMatrix({ colorSpace: null, width: 1920, height: 1080 }), "bt709");
  assert.equal(sourceMatrix({ colorSpace: null, width: 1280, height: 534 }), "bt709", "widescreen HD below 720 lines");
  assert.equal(sourceMatrix({ colorSpace: null, width: 720, height: 576 }), "smpte170m");
  assert.equal(sourceMatrix({ colorSpace: "bt470bg", width: 1920, height: 1080 }), "bt601", "swscale's constant name");
  assert.equal(sourceMatrix({ colorSpace: "bt2020nc", width: 3840, height: 2160 }), "bt2020");
});

test("HDR and wide-gamut sources keep their own colour tags instead of a BT.709 label", () => {
  const hlg = { kind: "video" as const, width: 1920, height: 1080, duration: 4, fps: 30, hasAudio: false, colorSpace: "bt2020nc", colorPrimaries: "bt2020", colorTransfer: "arib-std-b67" };
  assert.equal(isWideColour(hlg), true);
  assert.equal(isWideColour({ colorSpace: "bt709", colorPrimaries: "bt709", colorTransfer: "bt709" }), false);
  const defaults = Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v.default])) as unknown as Parameters<typeof mediaOptions>[0];
  const { args } = webVideoArgs("in.mov", "web.mp4", hlg, mediaOptions(defaults));
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual([after("-colorspace"), after("-color_primaries"), after("-color_trc")], ["bt2020nc", "bt2020", "arib-std-b67"]);
  assert.match(after("-vf")!, /in_color_matrix=bt2020:out_color_matrix=bt2020/);
  assert.match(after("-vf")!, /setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67$/);
});

test("the default settings give H.264 High, CRF 20 capped at 16 Mbit/s, 1 s keyframes, BT.709 tags, AAC 128k", () => {
  const defaults = Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v.default])) as unknown as Parameters<typeof mediaOptions>[0];
  const o = mediaOptions(defaults);
  const probeOf = { kind: "video" as const, width: 3840, height: 2160, duration: 10, fps: 23.976, hasAudio: true, colorSpace: null };
  const { args, width, height } = webVideoArgs("in.mov", "web.mp4", probeOf, o);
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual([width, height], [1920, 1080]);
  assert.equal(after("-c:v"), "libx264");
  assert.equal(after("-profile:v"), "high");
  assert.equal(after("-preset"), "faster");
  assert.equal(after("-crf"), "20");
  assert.equal(after("-maxrate"), "16000k");
  assert.equal(after("-bufsize"), "32000k");
  assert.equal(after("-g"), "24");
  assert.equal(after("-colorspace"), "bt709");
  assert.equal(after("-color_primaries"), "bt709");
  assert.equal(after("-color_trc"), "bt709");
  assert.equal(after("-b:a"), "128k");
  assert.match(after("-vf")!, /in_color_matrix=bt709:out_color_matrix=bt709/);
  // ffmpeg 7.1+ takes the encoder's colour tags from the frames: they are set there too.
  assert.match(after("-vf")!, /,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709$/);
  assert.deepEqual([o.posterPosition, o.posterWidth, o.filmstripFrames, o.filmstripTileWidth], [10, 1280, 60, 240]);

  const fourK = mediaOptions({ ...defaults, "media.videoSize": "2160p", "media.videoMaxBitrate": 0 });
  const big = webVideoArgs("in.mov", "web.mp4", probeOf, fourK);
  assert.deepEqual([big.width, big.height], [3840, 2160]);
  assert.equal(big.args[big.args.indexOf("-maxrate") + 1], "40000k");
  const own = mediaOptions({ ...defaults, "media.videoMaxBitrate": 9000, "media.videoKeyframeSeconds": 2 });
  const capped = webVideoArgs("in.mov", "web.mp4", { ...probeOf, fps: 25 }, own).args;
  assert.equal(capped[capped.indexOf("-maxrate") + 1], "9000k");
  assert.equal(capped[capped.indexOf("-g") + 1], "50");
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

  test("a video gets a scrub copy: the picture only, a keyframe every 4 frames, no B-frames (ADR-0107)", async () => {
    const id = await addFile(join(src, "clip.mov"), "scrub.mov", "video/quicktime");
    await processFile(db.pool, storages, id);
    const r = (await db.pool.query("SELECT * FROM renditions WHERE file_id = $1 AND kind = 'scrub_copy'", [id])).rows[0];
    assert.ok(r, "a scrub_copy rendition");
    assert.equal(r.mime, "video/mp4");
    assert.deepEqual([r.width, r.height], [640, 360], "never upscaled");
    const file = join(root, r.key);
    const p = await probe(file);
    assert.equal(p.kind, "video");
    assert.equal(p.hasAudio, false);
    const bytes = await readFile(file);
    assert.ok(bytes.indexOf("moov") < bytes.indexOf("mdat"), "fast start");
    const frames = (await runTool("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pict_type,key_frame", "-of", "csv=p=0", file]))
      .trim()
      .split("\n");
    // 4 s at 30 fps: 120 frames, keyframes at 0, 4, 8, ...; I and P frames only.
    assert.equal(frames.length, 120);
    const keys = frames.flatMap((line, i) => (line.startsWith("1") ? [i] : []));
    assert.deepEqual(keys, Array.from({ length: 30 }, (_, i) => i * 4));
    assert.ok(frames.every((line) => !line.includes("B")), "no B-frames");
  });

  test("a video with sound gets a scrub sound: headerless mono 16-bit PCM at 16 kHz from time 0 (ADR-0116)", async () => {
    const id = await addFile(join(src, "clip.mov"), "sound.mov", "video/quicktime");
    await processFile(db.pool, storages, id);
    const rows = Object.fromEntries((await db.pool.query("SELECT * FROM renditions WHERE file_id = $1", [id])).rows.map((x) => [x.kind, x]));
    const r = rows.scrub_audio;
    assert.ok(r, "a scrub_audio rendition");
    assert.equal(r.mime, "application/octet-stream");
    assert.match(r.key, /scrub_audio\.pcm$/);
    assert.deepEqual([r.width, r.height], [null, null]);
    const bytes = await readFile(join(root, r.key));
    assert.equal(Number(r.size), bytes.length);
    assert.deepEqual(r.extra, { sampleRate: 16000, channels: 1, format: "s16le", samples: bytes.length / 2 });
    // 4 s of a 440 Hz sine: about 64 000 samples, no header (the first bytes are samples, not "RIFF"), and loud.
    assert.ok(Math.abs(bytes.length / 2 / SCRUB_AUDIO.sampleRate - 4) < 0.1, `${bytes.length / 2} samples`);
    assert.notEqual(bytes.subarray(0, 4).toString("latin1"), "RIFF");
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
    const mid = pcm.subarray(16000, 32000);
    assert.ok(Math.max(...mid.map(Math.abs)) > 3000, "the sine is there");
    // A 440 Hz sine crosses zero 880 times a second.
    let crossings = 0;
    for (let i = 1; i < mid.length; i++) if ((mid[i - 1]! < 0) !== (mid[i]! < 0)) crossings++;
    assert.ok(Math.abs(crossings - 880) < 20, `${crossings} zero crossings`);
    assert.equal(rows.web.extra.audio, true);
    assert.equal(rows.web.extra.scrubAudioError, undefined);
  });

  test("a silent video gets no scrub sound, and its web version says it has none (ADR-0116)", async () => {
    const silent = join(src, "silent.mov");
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent]);
    const id = await addFile(silent, "silent.mov", "video/quicktime");
    await processFile(db.pool, storages, id);
    const rows = Object.fromEntries((await db.pool.query("SELECT * FROM renditions WHERE file_id = $1", [id])).rows.map((x) => [x.kind, x]));
    assert.deepEqual(Object.keys(rows).sort(), ["poster", "scrub", "scrub_copy", "web"]);
    assert.equal(rows.web.extra.audio, false);
    assert.equal((await db.pool.query("SELECT status FROM files WHERE id = $1", [id])).rows[0].status, "ready");
  });

  test("a scrub sound that fails leaves the file's other renditions and records why (ADR-0116)", async () => {
    const silent = join(src, "silent.mov");
    const dir = await mkdtemp(join(tmpdir(), "media-sound-"));
    // A probe that claims sound the file does not have: ffmpeg finds no audio stream to map.
    const p = { ...(await probe(silent)), hasAudio: true };
    const alone = await makeScrubAudio(silent, dir, p);
    assert.equal(alone.rendition, null);
    assert.match(alone.error!, /ffmpeg failed/);
    const defaults = Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v.default])) as unknown as Parameters<typeof mediaOptions>[0];
    const out = await makeVideoRenditions(silent, dir, p, mediaOptions(defaults));
    assert.deepEqual(out.map((r) => r.kind).sort(), ["poster", "scrub", "scrub_copy", "web"]);
    const web = out.find((r) => r.kind === "web")!;
    assert.equal(web.extra?.audio, true);
    assert.match(String(web.extra?.scrubAudioError), /ffmpeg failed/);
    await rm(dir, { recursive: true, force: true });
  });

  test("scrub sound arguments: the first audio stream, mono, 16 kHz, raw s16le, aligned to time 0", () => {
    const a = scrubAudioArgs("in.mov", "out.pcm");
    const after = (flag: string) => a[a.indexOf(flag) + 1];
    assert.equal(after("-map"), "0:a:0");
    assert.equal(after("-ac"), "1");
    assert.equal(after("-ar"), "16000");
    assert.equal(after("-c:a"), "pcm_s16le");
    assert.equal(after("-f"), "s16le");
    assert.equal(after("-af"), "aresample=async=1:first_pts=0");
    assert.equal(a.at(-1), "out.pcm");
  });

  test("scrub copy arguments: capped at 960x540 either orientation, no audio, the web version's colour handling", () => {
    const base: Probe = { kind: "video", width: 3840, height: 2160, fps: 24, duration: 10, hasAudio: true, colorSpace: "bt709", colorPrimaries: "bt709", colorTransfer: "bt709", videoDuration: 10 };
    const wide = scrubCopyArgs("in.mov", "out.mp4", base);
    assert.deepEqual([wide.width, wide.height], [SCRUB_COPY.long, SCRUB_COPY.short]);
    const tall = scrubCopyArgs("in.mov", "out.mp4", { ...base, width: 1080, height: 1920 });
    assert.deepEqual([tall.width, tall.height], [SCRUB_COPY.short, SCRUB_COPY.long]);
    const a = wide.args;
    assert.ok(a.includes("-an"));
    assert.equal(a[a.indexOf("-g") + 1], "4");
    assert.equal(a[a.indexOf("-bf") + 1], "0");
    assert.equal(a[a.indexOf("-sc_threshold") + 1], "0");
    assert.match(a[a.indexOf("-vf") + 1]!, /^scale=960:540:.*out_color_matrix=bt709.*setparams=/);
    assert.equal(a.at(-1), "out.mp4");
  });

  test("a video gets a fast-start web version, a poster, and a scrub sprite", async () => {
    const id = await addFile(join(src, "clip.mov"), "clip.mov", "video/quicktime");
    await processFile(db.pool, storages, id);
    const f = (await db.pool.query("SELECT * FROM files WHERE id = $1", [id])).rows[0];
    assert.equal(f.status, "ready");
    assert.equal(f.kind, "video");
    const r = Object.fromEntries((await db.pool.query("SELECT * FROM renditions WHERE file_id = $1", [id])).rows.map((x) => [x.kind, x]));
    assert.deepEqual(Object.keys(r).sort(), ["poster", "scrub", "scrub_audio", "scrub_copy", "web"]);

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
    assert.match(String(r.poster.extra.color), /^#[0-9a-f]{6}$/, "a poster carries its dominant colour (ADR-0078)");
  });

  test("the web version carries BT.709 tags and a keyframe every second; settings change the poster and filmstrip", async () => {
    const id = await addFile(join(src, "clip.mov"), "tagged.mov", "video/quicktime");
    await updateSettings(db.pool, null, { "media.filmstripFrames": 20, "media.filmstripTileWidth": 160, "media.posterWidth": 320 });
    try {
      await processFile(db.pool, storages, id);
    } finally {
      await updateSettings(db.pool, null, { "media.filmstripFrames": null, "media.filmstripTileWidth": null, "media.posterWidth": null });
    }
    const r = Object.fromEntries((await db.pool.query("SELECT * FROM renditions WHERE file_id = $1", [id])).rows.map((x) => [x.kind, x]));
    const stream = JSON.parse(
      await runTool("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=profile,color_space,color_primaries,color_transfer", "-print_format", "json", join(root, r.web.key)]),
    ).streams[0];
    assert.deepEqual(stream, { profile: "High", color_space: "bt709", color_primaries: "bt709", color_transfer: "bt709" });
    const keyframes = (await runTool("ffprobe", ["-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey", "-show_entries", "frame=pts_time", "-of", "csv=p=0", join(root, r.web.key)]))
      .trim()
      .split("\n")
      .map((line) => Number.parseFloat(line));
    // 4 s at 30 fps with a 30-frame GOP: keyframes at 0, 1, 2, 3 s.
    assert.deepEqual(keyframes.map((t) => Math.round(t)), [0, 1, 2, 3]);
    assert.deepEqual(r.scrub.extra.frames, 20);
    assert.deepEqual([r.scrub.extra.columns, r.scrub.extra.rows, r.scrub.extra.tileWidth], [10, 2, 160]);
    assert.equal(r.poster.width, 320);
    assert.equal((await loadSettings(db.pool))["media.filmstripFrames"], 60);
  });

  test("a poster asked for past the last frame (audio longer than the picture) falls back to the first frame", async () => {
    const clip = join(src, "short-picture.mov");
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip]);
    const p = await probe(clip);
    assert.ok(p.videoDuration! < 2.5 && p.duration! > 3.5, "the picture is shorter than the container");
    const dir = await mkdtemp(join(tmpdir(), "media-poster-"));
    const defaults = Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v.default])) as unknown as Parameters<typeof mediaOptions>[0];
    // Taken from the container's duration, 90 % would be 3.6 s: past the picture.
    const out = await makeVideoRenditions(clip, dir, { ...p, videoDuration: null }, { ...mediaOptions(defaults), posterPosition: 90 });
    assert.equal((await probe(out.find((r) => r.kind === "poster")!.file)).kind, "image");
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
    // The thumb carries the picture's dominant colour (ADR-0078); the web version does not need it.
    const colors = (await db.pool.query("SELECT r.kind, r.extra FROM renditions r JOIN files f ON f.id = r.file_id WHERE f.name = 'still.png' ORDER BY r.kind")).rows;
    assert.match(String(colors[0].extra.color), /^#[0-9a-f]{6}$/);
    assert.equal(colors[1].extra.color, undefined);
    // Made again (a regenerate): new keys, the rows moved to them, the old objects removed; nothing overwritten in place.
    const still = Number((await db.pool.query("SELECT id FROM files WHERE name = 'still.png'")).rows[0].id);
    const before = (await db.pool.query("SELECT kind, key FROM renditions WHERE file_id = $1 ORDER BY kind", [still])).rows;
    await processFile(db.pool, storages, still);
    const after = (await db.pool.query("SELECT kind, key FROM renditions WHERE file_id = $1 ORDER BY kind", [still])).rows;
    assert.deepEqual(after.map((x) => x.kind), ["thumb", "web"]);
    for (const [i, b] of before.entries()) {
      assert.notEqual(after[i].key, b.key);
      assert.ok(await storages.default.stat(b.key), `old ${b.kind} still readable while signed links to it last`);
      assert.ok(await storages.default.stat(after[i].key), `new ${b.kind} stored`);
    }
    assert.equal(await emptyTrash(db.pool, storages), 0, "not due yet");
    await db.pool.query("UPDATE storage_trash SET remove_after = now() - interval '1 second'");
    assert.equal(await emptyTrash(db.pool, storages), 2);
    for (const b of before) assert.equal(await storages.default.stat(b.key), null, `old ${b.kind} removed`);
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
