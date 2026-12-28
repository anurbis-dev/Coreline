// Colour-managed renditions (ADR-0106): linear EXR and log video come out in sRGB / Rec.709, other inputs unchanged.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { DiskStorage, StorageRegistry } from "../../server/src/files/storage.ts";
import { cinespaceLut, type ColorPlan } from "../../server/src/files/color.ts";
import { updateSettings } from "../../server/src/settings.ts";
import { checkColorSupport, filterPath, setColorSupport, isSceneLinear, makeImageRenditions, makeVideoRenditions, probe, processFile, runTool, type ColorStep } from "./media.ts";
import { mediaOptions } from "../../server/src/files/media-settings.ts";
import { SETTINGS } from "../../server/src/settings.ts";

const hasFfmpeg = await runTool("ffmpeg", ["-version"]).then(
  () => true,
  () => false,
);
const skipFfmpeg = hasFfmpeg ? false : "ffmpeg not installed";

/** Linear grey patches, 16 px each, left to right; the last patch is a pure ACEScg-style red (0.18, 0, 0). */
const PATCHES: Array<[number, number, number]> = [[0.01, 0.01, 0.01], [0.18, 0.18, 0.18], [0.5, 0.5, 0.5], [1, 1, 1], [4, 4, 4], [0.18, 0, 0]];
const PATCH = 16;

/** Writes a 32-bit float EXR of the patches (ffmpeg's own EXR encoder; planes are G, B, R). */
async function linearExr(path: string): Promise<void> {
  const w = PATCH * PATCHES.length;
  const h = PATCH;
  const planes = [1, 2, 0].map((channel) => {
    const plane = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) plane[y * w + x] = PATCHES[Math.floor(x / PATCH)]![channel]!;
    return Buffer.from(plane.buffer);
  });
  const raw = `${path}.raw`;
  await writeFile(raw, Buffer.concat(planes));
  await runTool("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gbrpf32le", "-s", `${w}x${h}`, "-i", raw, "-c:v", "exr", "-compression", "0", path]);
}

/** RGB of each patch's centre in a picture (any format ffmpeg reads), at the picture's own size. */
async function patchColours(file: string, width: number, height: number, patches: number): Promise<Array<[number, number, number]>> {
  const raw = `${file}.rgb`;
  await runTool("ffmpeg", ["-v", "error", "-y", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", raw]);
  const px = new Uint8Array(await readFile(raw));
  const y = Math.floor(height / 2);
  return Array.from({ length: patches }, (_, i) => {
    const x = Math.floor(((i + 0.5) * width) / patches);
    const o = (y * width + x) * 3;
    return [px[o]!, px[o + 1]!, px[o + 2]!];
  });
}

const close = (actual: Array<[number, number, number]>, expected: Array<[number, number, number]>, tolerance: number, what: string) =>
  actual.forEach((c, i) => c.forEach((v, k) => assert.ok(Math.abs(v - expected[i]![k]!) <= tolerance, `${what}: patch ${i} channel ${k} is ${v}, expected ${expected[i]![k]} (±${tolerance})`)));

async function step(dir: string, plan: ColorPlan): Promise<ColorStep> {
  const lut = join(dir, "color.csp");
  await writeFile(lut, cinespaceLut(plan));
  return { plan, lut };
}

test("filter paths are escaped for the option and the graph parser", () => {
  assert.equal(filterPath("/tmp/coreline-media-ab12/color.csp"), "/tmp/coreline-media-ab12/color.csp");
  assert.equal(filterPath("C:\\Temp\\color.csp"), "C\\\\:/Temp/color.csp");
  assert.equal(filterPath("/a,b/c.csp"), "/a\\,b/c.csp");
});

test("scene-linear sources are EXR, Radiance HDR, or tagged linear", () => {
  assert.equal(isSceneLinear({ codec: "exr", colorTransfer: null }), true);
  assert.equal(isSceneLinear({ codec: "png", colorTransfer: "linear" }), true);
  assert.equal(isSceneLinear({ codec: "mjpeg", colorTransfer: null }), false);
});

describe("colour conversion with ffmpeg", { skip: skipFfmpeg }, () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "media-color-"));
    await linearExr(join(dir, "linear.exr"));
  });

  test("this ffmpeg converts colours", async () => {
    assert.equal(await checkColorSupport(dir), null);
  });

  test("a linear EXR's web and thumbnail versions land on sRGB values; unconverted, they stay dark", async () => {
    const input = join(dir, "linear.exr");
    const p = await probe(input);
    assert.equal(p.kind, "image");
    assert.equal(isSceneLinear(p), true, "ffmpeg tags EXR linear");
    const w = PATCH * PATCHES.length;
    const out = await makeImageRenditions(input, dir, p, await step(dir, { space: "lin_rec709", view: "standard", display: "srgb" }));
    const web = out.find((r) => r.kind === "web")!;
    assert.deepEqual([web.width, web.height], [w, PATCH]);
    // 0.01 → 25, 0.18 → 118, 0.5 → 188, 1 → 255, 4 → 255 (clipped), red (0.18, 0, 0) → (118, 0, 0). WebP is lossy: ±6.
    close(await patchColours(web.file, w, PATCH, PATCHES.length), [[25, 25, 25], [118, 118, 118], [188, 188, 188], [255, 255, 255], [255, 255, 255], [118, 0, 0]], 6, "linear Rec.709");

    // ACEScg: the same greys; the AP1 red is wider than Rec.709 and lands at (150, 0, 0).
    const aces = await makeImageRenditions(input, dir, p, await step(dir, { space: "acescg", view: "standard", display: "srgb" }));
    const acesColours = await patchColours(aces.find((r) => r.kind === "web")!.file, w, PATCH, PATCHES.length);
    close(acesColours.slice(1, 3), [[118, 118, 118], [188, 188, 188]], 6, "ACEScg greys");
    close(acesColours.slice(5), [[150, 0, 0]], 8, "ACEScg red");

    // Filmic: middle grey lower (about 105), 1.0 and 4.0 no longer clipped to white and still apart.
    const film = await makeImageRenditions(input, dir, p, await step(dir, { space: "lin_rec709", view: "filmic", display: "srgb" }));
    const filmColours = await patchColours(film.find((r) => r.kind === "web")!.file, w, PATCH, PATCHES.length);
    close(filmColours.slice(1, 2), [[105, 105, 105]], 6, "filmic grey");
    assert.ok(filmColours[3]![0] < filmColours[4]![0] && filmColours[4]![0] < 255, `filmic keeps highlights apart: ${filmColours[3]} < ${filmColours[4]}`);

    // Without conversion (the old behaviour) the picture shows linear values as code values: 0.18 → 46.
    const raw = await makeImageRenditions(input, dir, p, null);
    close((await patchColours(raw.find((r) => r.kind === "web")!.file, w, PATCH, PATCHES.length)).slice(1, 2), [[46, 46, 46]], 6, "unconverted");
  });

  test("an RGBA EXR keeps its alpha through the conversion", async () => {
    const input = join(dir, "rgba.exr");
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray@0.5:s=8x8,format=rgba", "-frames:v", "1", "-pix_fmt", "gbrapf32le", "-c:v", "exr", input]);
    const p = await probe(input);
    assert.equal(p.alpha, true);
    const out = await makeImageRenditions(input, dir, p, await step(dir, { space: "lin_rec709", view: "standard", display: "srgb" }));
    const raw = join(dir, "rgba.raw");
    await runTool("ffmpeg", ["-v", "error", "-y", "-i", out.find((r) => r.kind === "web")!.file, "-f", "rawvideo", "-pix_fmt", "rgba", raw]);
    const px = new Uint8Array(await readFile(raw));
    // Linear 0.5 grey → 188; alpha 0.5 → about 128.
    assert.ok(Math.abs(px[0]! - 188) <= 4 && Math.abs(px[3]! - 128) <= 4, `rgba ${[...px.slice(0, 4)]}`);
  });

  test("a log video's web version, scrub copy, poster and scrub sprite are converted; poster stays unchanged without a plan", async () => {
    // ACEScct code value 0.41176 (105/255) is scene-linear 0.1763, sRGB 0.457 (117).
    const clip = join(dir, "acescct.mkv");
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x696969:s=320x240:r=24:d=1", "-c:v", "ffv1", "-pix_fmt", "gbrp16le", clip]);
    const p = await probe(clip);
    assert.equal(p.kind, "video");
    const defaults = Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v.default])) as unknown as Parameters<typeof mediaOptions>[0];
    const out = await makeVideoRenditions(clip, dir, p, mediaOptions(defaults), await step(dir, { space: "acescct", view: "standard", display: "srgb" }));
    const kinds = Object.fromEntries(out.map((r) => [r.kind, r]));
    close(await patchColours(kinds.poster!.file, kinds.poster!.width!, kinds.poster!.height!, 1), [[117, 117, 117]], 4, "poster");
    close(await patchColours(kinds.scrub!.file, kinds.scrub!.width!, kinds.scrub!.height!, 1), [[117, 117, 117]], 4, "scrub sprite");
    close(await patchColours(kinds.web!.file, kinds.web!.width!, kinds.web!.height!, 1), [[117, 117, 117]], 4, "web version");
    close(await patchColours(kinds.scrub_copy!.file, kinds.scrub_copy!.width!, kinds.scrub_copy!.height!, 1), [[117, 117, 117]], 4, "scrub copy (ADR-0107)");
    const tags = JSON.parse(await runTool("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_space,color_primaries,color_transfer", "-print_format", "json", kinds.web!.file])).streams[0];
    assert.deepEqual(tags, { color_space: "bt709", color_primaries: "bt709", color_transfer: "bt709" });

    const plain = await makeVideoRenditions(clip, await mkdtemp(join(tmpdir(), "media-color-plain-")), p, mediaOptions(defaults), null);
    const poster = plain.find((r) => r.kind === "poster")!;
    close(await patchColours(poster.file, poster.width!, poster.height!, 1), [[105, 105, 105]], 4, "unconverted poster");
  });
});

describe("colour settings in processing", { skip: skipWithoutDb || skipFfmpeg }, () => {
  let db: TestDb;
  let root = "";
  let src = "";
  let storages: StorageRegistry;

  const addFile = async (path: string, name: string, extra: { colorSpace?: string; project?: number } = {}): Promise<number> => {
    const key = `originals/test/${name}`;
    await storages.default.put(key, (await import("node:fs")).createReadStream(path), (await (await import("node:fs/promises")).stat(path)).size);
    const r = await db.pool.query(`INSERT INTO files (storage, key, name, size, mime, sha256, color_space, project_id) VALUES ('disk', $1, $2, 1, 'image/x-exr', 'x', $3, $4) RETURNING id`, [
      key,
      name,
      extra.colorSpace ?? null,
      extra.project ?? null,
    ]);
    return Number(r.rows[0].id);
  };
  const webGrey = async (id: number) => {
    const r = (await db.pool.query("SELECT key, width, height FROM renditions WHERE file_id = $1 AND kind = 'web'", [id])).rows[0];
    return (await patchColours(join(root, r.key), r.width, r.height, PATCHES.length))[1]![0];
  };

  before(async () => {
    db = await createTestDb();
    root = await mkdtemp(join(tmpdir(), "media-color-store-"));
    src = await mkdtemp(join(tmpdir(), "media-color-src-"));
    storages = new StorageRegistry([new DiskStorage(root)]);
    await linearExr(join(src, "linear.exr"));
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x2e2e2e:s=64x16", "-frames:v", "1", join(src, "grey.png")]);
  });
  after(() => db.drop());

  test("a linear EXR is converted with the studio default and the result is recorded", async () => {
    const id = await addFile(join(src, "linear.exr"), "default.exr");
    await processFile(db.pool, storages, id);
    const f = (await db.pool.query("SELECT status, color FROM files WHERE id = $1", [id])).rows[0];
    assert.deepEqual(f, { status: "ready", color: { space: "lin_rec709", view: "standard", display: "srgb" } });
    assert.ok(Math.abs((await webGrey(id)) - 118) <= 6);
  });

  test("non-linear inputs are unchanged and record no conversion", async () => {
    const id = await addFile(join(src, "grey.png"), "grey.png");
    await processFile(db.pool, storages, id);
    assert.equal((await db.pool.query("SELECT color FROM files WHERE id = $1", [id])).rows[0].color, null);
    const r = (await db.pool.query("SELECT key, width, height FROM renditions WHERE file_id = $1 AND kind = 'web'", [id])).rows[0];
    close(await patchColours(join(root, r.key), r.width, r.height, 1), [[46, 46, 46]], 3, "PNG grey");
  });

  test("a worker whose ffmpeg cannot convert makes previews unconverted and records why", async () => {
    setColorSupport("this ffmpeg cannot apply a colour LUT");
    try {
      const id = await addFile(join(src, "linear.exr"), "unsupported.exr");
      await processFile(db.pool, storages, id);
      const f = (await db.pool.query("SELECT status, color FROM files WHERE id = $1", [id])).rows[0];
      assert.deepEqual(f, { status: "ready", color: { space: "lin_rec709", view: "standard", display: "srgb", warning: "this ffmpeg cannot apply a colour LUT" } });
      assert.ok(Math.abs((await webGrey(id)) - 46) <= 6, "unconverted");
    } finally {
      setColorSupport(undefined);
    }
  });

  test("a colour space changed while the file is processed makes its previews again with the new space", async () => {
    const id = await addFile(join(src, "linear.exr"), "changed.exr");
    const disk = storages.default as DiskStorage;
    const localPath = disk.localPath.bind(disk);
    let hook: (() => void) | null = () => void db.pool.query("UPDATE files SET color_space = 'srgb' WHERE id = $1", [id]);
    disk.localPath = (key: string) => {
      const h = hook;
      hook = null;
      h?.();
      return localPath(key);
    };
    try {
      await processFile(db.pool, storages, id);
    } finally {
      disk.localPath = localPath;
    }
    assert.equal((await db.pool.query("SELECT color FROM files WHERE id = $1", [id])).rows[0].color, null, "made again as sRGB");
    assert.ok(Math.abs((await webGrey(id)) - 46) <= 6);
  });

  test("the project's override and the file's own space win over the studio default; 'srgb' turns conversion off", async () => {
    await updateSettings(db.pool, null, { "media.projectColor": { "5": { colorView: "filmic" } } });
    try {
      const inProject = await addFile(join(src, "linear.exr"), "project.exr", { project: 5 });
      await processFile(db.pool, storages, inProject);
      assert.deepEqual((await db.pool.query("SELECT color FROM files WHERE id = $1", [inProject])).rows[0].color, { space: "lin_rec709", view: "filmic", display: "srgb" });
      assert.ok(Math.abs((await webGrey(inProject)) - 105) <= 6, "filmic grey");

      const own = await addFile(join(src, "linear.exr"), "own.exr", { project: 5, colorSpace: "acescg" });
      await processFile(db.pool, storages, own);
      assert.deepEqual((await db.pool.query("SELECT color FROM files WHERE id = $1", [own])).rows[0].color, { space: "acescg", view: "filmic", display: "srgb" });

      const off = await addFile(join(src, "linear.exr"), "off.exr", { colorSpace: "srgb" });
      await processFile(db.pool, storages, off);
      assert.equal((await db.pool.query("SELECT color FROM files WHERE id = $1", [off])).rows[0].color, null);
      assert.ok(Math.abs((await webGrey(off)) - 46) <= 6, "shown as it is");
    } finally {
      await updateSettings(db.pool, null, { "media.projectColor": null });
    }
  });
});
