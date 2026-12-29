// 3D posters (ADR-0112): the rasteriser, the renderer process on small generated models, and the worker pipeline.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { DiskStorage, StorageRegistry } from "../../server/src/files/storage.ts";
import { FileService } from "../../server/src/files/files.ts";
import { makeZip } from "../../server/src/files/zip-testing.ts";
import { updateSettings } from "../../server/src/settings.ts";
import { ARCHIVE_MODEL_EXT, isModelFile, MODEL3D_EXT, pickMainModel, plyHeaderIsSplat } from "../../server/src/files/model3d.ts";
import { coverage, createCanvas, drawPoint, drawTriangle, linearToSrgb8, srgb8ToLinear } from "./raster.ts";
import { frame } from "./render3d.ts";
import { FinalError, MODEL_POSTER, MODEL_THUMB, probe, processFile, renderModel, runTool } from "./media.ts";
import { cubeGlb, cubeGltfWithBin, cubeObj, cubeStl, splatPly } from "./model3d-fixtures.ts";

const hasFfmpeg = await runTool("ffmpeg", ["-version"]).then(
  () => true,
  () => false,
);
if (!hasFfmpeg && process.env.CI) throw new Error("ffmpeg is required in CI");

/** Distinct colours in raw RGB bytes (up to a cap). */
function colours(rgb: Uint8Array, cap = 64): number {
  const seen = new Set<number>();
  for (let i = 0; i + 2 < rgb.length && seen.size < cap; i += 3) seen.add((rgb[i]! << 16) | (rgb[i + 1]! << 8) | rgb[i + 2]!);
  return seen.size;
}

test("the server's model lists match the web client's (review-store.js, review-3d.js)", async () => {
  const web = join(import.meta.dirname, "..", "..", "web", "src", "lib");
  const store = await readFile(join(web, "review-store.js"), "utf8");
  const three = await readFile(join(web, "review-3d.js"), "utf8");
  const list = (src: string, name: string) => JSON.parse((new RegExp(`export const ${name} = (?:new Set\\()?(\\[[^\\]]*\\])`).exec(src)?.[1] ?? "null"));
  assert.deepEqual([...MODEL3D_EXT], list(store, "MODEL3D_EXT"));
  assert.deepEqual([...ARCHIVE_MODEL_EXT], list(three, "ARCHIVE_MODEL_EXT"));
  assert.equal(isModelFile({ name: "Chair.GLB" }), true);
  assert.equal(isModelFile({ name: "plate.exr" }), false);
});

test("an archive's main model: best format, shallowest, named like the archive; none without a model", () => {
  assert.equal(pickMainModel([{ path: "a/b/x.glb" }, { path: "y.obj" }, { path: "z.gltf" }], "set.zip"), "a/b/x.glb");
  assert.equal(pickMainModel([{ path: "deep/one.fbx" }, { path: "two.fbx" }], "set.zip"), "two.fbx");
  assert.equal(pickMainModel([{ path: "a.fbx" }, { path: "set.fbx" }], "set.zip"), "set.fbx");
  assert.equal(pickMainModel([{ path: "__MACOSX/x.glb" }, { path: "tex.png" }], "set.zip"), null);
  assert.equal(plyHeaderIsSplat(splatPly().toString("latin1")), true);
  assert.equal(plyHeaderIsSplat("ply\nproperty float x\nproperty uchar red\nend_header\n"), false);
});

test("the rasteriser keeps the nearer triangle, interpolates colours and samples textures perspective-correct", () => {
  const c = createCanvas(40, 20, [10, 10, 10], [10, 10, 10]);
  const red = [srgb8ToLinear(200), 0, 0];
  const blue = [0, 0, srgb8ToLinear(200)];
  const quad = (z: number, color: number[]) => {
    drawTriangle(c, { x: 0, y: 0, z }, { x: 40, y: 0, z }, { x: 0, y: 20, z }, { colors: [color, color, color] });
    drawTriangle(c, { x: 40, y: 0, z }, { x: 40, y: 20, z }, { x: 0, y: 20, z }, { colors: [color, color, color] });
  };
  quad(2, blue);
  quad(1, red);
  quad(3, blue);
  assert.equal(coverage(c), 800);
  assert.deepEqual([...c.rgb.subarray(0, 3)], [200, 0, 0], "the nearest (red) wins, whatever order");
  // A 2×1 texture, left black, right white, mapped across a quad: the left half is dark, the right half light.
  const t = createCanvas(40, 20, [0, 0, 0], [0, 0, 0]);
  const texture = { width: 2, height: 1, data: new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]) };
  const white = [1, 1, 1];
  drawTriangle(t, { x: 0, y: 0, z: 1 }, { x: 40, y: 0, z: 1 }, { x: 0, y: 20, z: 1 }, { colors: [white, white, white], texture, uvs: [[0, 0], [0.999, 0], [0, 0.999]] });
  drawTriangle(t, { x: 40, y: 0, z: 1 }, { x: 40, y: 20, z: 1 }, { x: 0, y: 20, z: 1 }, { colors: [white, white, white], texture, uvs: [[0.999, 0], [0.999, 0.999], [0, 0.999]] });
  const at = (x: number, y: number) => t.rgb[(y * 40 + x) * 3]!;
  assert.equal(at(5, 10), 0);
  assert.equal(at(35, 10), 255);
  // A point is a disc.
  const p = createCanvas(10, 10, [0, 0, 0], [0, 0, 0]);
  assert.ok(drawPoint(p, 5, 5, 1, 2, [255, 255, 255]) >= 12);
  assert.equal(linearToSrgb8(0.5), 188);
});

test("framing fits the model's projected bounds into the frame, whatever its size and place", () => {
  for (const [scale, offset] of [[1, 0], [1000, 5000], [0.001, -3]] as const) {
    const pts = new Float64Array([-1, -1, -1, 1, 1, 1, -1, 1, -1, 1, -1, 1, -1, -1, 1, 1, 1, -1, -1, 1, 1, 1, -1, -1].map((v) => v * scale + offset));
    const cam = frame(pts, 16 / 9);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i += 3) {
      const v = [pts[i]! - cam.pos[0], pts[i + 1]! - cam.pos[1], pts[i + 2]! - cam.pos[2]];
      const z = v[0]! * cam.f[0] + v[1]! * cam.f[1] + v[2]! * cam.f[2];
      assert.ok(z > 0, "in front of the camera");
      const x = (v[0]! * cam.r[0] + v[1]! * cam.r[1] + v[2]! * cam.r[2]) / (z * cam.tan * cam.aspect);
      const y = (v[0]! * cam.u[0] + v[1]! * cam.u[1] + v[2]! * cam.u[2]) / (z * cam.tan);
      [x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
    }
    assert.ok(x0 >= -1 && x1 <= 1 && y0 >= -1 && y1 <= 1, "inside the frame");
    assert.ok(Math.max(x1 - x0, y1 - y0) / 2 > 0.75, "and filling it");
    assert.ok(Math.abs((x0 + x1) / 2) < 0.05 && Math.abs((y0 + y1) / 2) < 0.05, "centred");
  }
  assert.throws(() => frame(new Float64Array([1, 2, 3, 1, 2, 3]), 1), /no size/);
});

describe("the 3D renderer process", { skip: hasFfmpeg ? false : "ffmpeg not installed" }, () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "render3d-"));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const render = async (name: string, bytes: Buffer | string, w = 320, h = 180) => {
    const input = join(dir, `in-${name}`);
    await writeFile(input, bytes);
    const out = join(dir, `${name}.rgb`);
    const r = await renderModel(input, name, out, w, h);
    return { r, rgb: r.drawn ? new Uint8Array(await readFile(out)) : null };
  };

  for (const [name, bytes] of [
    ["cube.glb", () => cubeGlb()],
    ["cube.obj", () => cubeObj()],
    ["cube.stl", () => cubeStl()],
  ] as const) {
    test(`draws ${name}: the frame is filled sensibly and not one colour`, async () => {
      const { r, rgb } = await render(name, bytes());
      assert.ok(r.drawn, JSON.stringify(r));
      assert.equal(r.triangles, 12);
      assert.ok(r.coverage > 0.15 && r.coverage < 0.8, `coverage ${r.coverage}`);
      assert.equal(rgb!.length, 320 * 180 * 3);
      assert.ok(colours(rgb!) > 4, "faces and background differ");
    });
  }

  test("a GLB's material colours show: its red and blue faces", async () => {
    const { rgb } = await render("colours.glb", cubeGlb());
    let red = 0;
    let blue = 0;
    for (let i = 0; i < rgb!.length; i += 3) {
      if (rgb![i]! > rgb![i + 2]! + 60) red++;
      if (rgb![i + 2]! > rgb![i]! + 60) blue++;
    }
    assert.ok(red > 100 && blue > 100, `red ${red}, blue ${blue}`);
  });

  test("a model archive: the .gltf's buffer is found in the archive by name in another case, its texture decoded", async () => {
    const g = cubeGltfWithBin("buffers/cube.bin");
    // A 2×2 PNG texture, made by ffmpeg: the archive's picture goes through the same decoder as a GLB's.
    const png = join(dir, "tex.png");
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=yellow:s=2x2", "-frames:v", "1", png]);
    const json = JSON.parse(g.gltf);
    json.images = [{ uri: "textures/tex.png" }];
    json.textures = [{ source: 0 }];
    json.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
    json.materials[0].pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1];
    // The cube has no UVs: a texture without them draws with the material's colour, never fails.
    const zip = makeZip([
      { name: "set/scene.gltf", data: JSON.stringify(json) },
      { name: "set/buffers/CUBE.bin", data: g.bin, deflate: true },
      { name: "set/textures/tex.png", data: await readFile(png) },
    ]);
    const { r, rgb } = await render("set.zip", zip);
    assert.ok(r.drawn, JSON.stringify(r));
    assert.equal(r.triangles, 12);
    assert.ok(colours(rgb!) > 4);
  });

  test("an archive folder with # ? % in its name still finds the model's buffer", async () => {
    const g = cubeGltfWithBin("cube%20data.bin");
    const zip = makeZip([
      { name: "Chair #2 ?100%/scene.gltf", data: g.gltf },
      { name: "Chair #2 ?100%/cube data.bin", data: g.bin },
    ]);
    const { r } = await render("chair.zip", zip);
    assert.ok(r.drawn, JSON.stringify(r));
    assert.equal(r.triangles, 12);
  });

  test("Gaussian splats and archives without a model are not drawn: they keep their icon", async () => {
    assert.deepEqual((await render("scan.ply", splatPly())).r, { drawn: false, reason: "a Gaussian splat" });
    assert.deepEqual((await render("scan.spz", Buffer.alloc(10))).r, { drawn: false, reason: "a Gaussian splat" });
    assert.deepEqual((await render("pics.zip", makeZip([{ name: "a.png", data: "x" }]))).r, { drawn: false, reason: "the archive holds no model" });
  });

  test("a broken file fails with the reader's reason, as a final failure (no retry)", async () => {
    const e = await render("broken.glb", Buffer.from("glTF this is not a model")).then(
      () => null,
      (x: unknown) => x,
    );
    assert.ok(e instanceof FinalError, String(e));
    assert.match((e as Error).message, /^3D preview: /);
    const empty = await render("empty.obj", "# nothing\n").then(
      () => null,
      (x: unknown) => x as Error,
    );
    assert.ok(empty instanceof FinalError);
    assert.match(empty.message, /no meshes|no size|nothing/);
  });

  test("a renderer that takes too long is stopped and says so, as a failure worth trying again", async () => {
    const input = join(dir, "slow.glb");
    await writeFile(input, cubeGlb());
    const e = await renderModel(input, "slow.glb", join(dir, "slow.rgb"), 320, 180, 1).then(
      () => null,
      (x: unknown) => x as Error,
    );
    assert.ok(e instanceof Error && !(e instanceof FinalError), "a timeout may pass under load: retried");
    assert.match(e.message, /took longer than/);
  });

  test("the renderer reaches no network: a .gltf naming a URL fails instead of fetching it", async () => {
    const g = cubeGltfWithBin("http://127.0.0.1:9/cube.bin");
    const e = await render("remote.gltf", g.gltf).then(
      () => null,
      (x: unknown) => x as Error,
    );
    assert.ok(e instanceof FinalError, String(e));
  });
});

describe("3D posters in the media pipeline", { skip: skipWithoutDb || (hasFfmpeg ? false : "ffmpeg not installed") }, () => {
  let db: TestDb;
  let root = "";
  let storages: StorageRegistry;
  let src = "";

  const addFile = async (name: string, bytes: Buffer | string, mime: string): Promise<number> => {
    const path = join(src, name);
    await writeFile(path, bytes);
    const key = `originals/test/${name}`;
    await storages.default.put(key, createReadStream(path), (await stat(path)).size);
    const r = await db.pool.query(`INSERT INTO files (storage, key, name, size, mime, sha256) VALUES ('disk', $1, $2, $3, $4, 'x') RETURNING id`, [key, name, (await stat(path)).size, mime]);
    return Number(r.rows[0].id);
  };

  before(async () => {
    db = await createTestDb();
    root = await mkdtemp(join(tmpdir(), "model-store-"));
    src = await mkdtemp(join(tmpdir(), "model-src-"));
    storages = new StorageRegistry([new DiskStorage(root)]);
  });
  after(async () => {
    await db.drop();
    await rm(src, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  test("a GLB gets a poster and a thumbnail through the renditions table, served as its pictures", async () => {
    const id = await addFile("chair.glb", cubeGlb(), "model/gltf-binary");
    await processFile(db.pool, storages, id);
    const f = (await db.pool.query("SELECT * FROM files WHERE id = $1", [id])).rows[0];
    assert.equal(f.status, "ready");
    assert.equal(f.kind, "other", "a model keeps kind other: its original is never deleted as media's can be (ADR-0015)");
    const r = Object.fromEntries((await db.pool.query("SELECT * FROM renditions WHERE file_id = $1", [id])).rows.map((x) => [x.kind, x]));
    assert.deepEqual(Object.keys(r).sort(), ["poster", "thumb"]);
    for (const [kind, size] of [["poster", MODEL_POSTER], ["thumb", MODEL_THUMB]] as const) {
      assert.equal(r[kind].mime, "image/webp");
      assert.deepEqual([r[kind].width, r[kind].height], [size.width, size.height]);
      const path = join(root, r[kind].key);
      assert.ok((await stat(path)).size > 500, `${kind} is not empty`);
      const p = await probe(path);
      assert.deepEqual([p.kind, p.width, p.height], ["image", size.width, size.height]);
      const raw = Buffer.from(await runTool("ffmpeg", ["-v", "error", "-i", path, "-vf", "scale=32:18", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]), "latin1");
      assert.ok(colours(new Uint8Array(raw)) > 8, `${kind} is not one colour`);
    }
    assert.match(String(r.thumb.extra.color), /^#[0-9a-f]{6}$/);
    // Thumbnails take the thumb; the large picture (record header, client site) takes the poster.
    const files = new FileService(db.pool, storages, "test-secret-long-enough", null);
    const pic = (await files.pictures([id], "", { large: true })).get(id) as { url?: string; large?: { url: string } };
    assert.match(String(pic.url), new RegExp(`/api/media/${id}/thumb\\?`));
    assert.match(String(pic.large?.url), new RegExp(`/api/media/${id}/poster\\?`));
    // The model itself is what the viewer opens: there is no `web` rendition to be mistaken for it.
    assert.equal(r.web, undefined);
  });

  test("a model archive gets a poster; an archive without a model and a splat get none and are ready", async () => {
    const g = cubeGltfWithBin("cube.bin");
    const archive = await addFile("set.zip", makeZip([{ name: "scene.gltf", data: g.gltf }, { name: "cube.bin", data: g.bin }]), "application/zip");
    await processFile(db.pool, storages, archive);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM renditions WHERE file_id = $1", [archive])).rows[0].n, 2);
    for (const [name, bytes] of [["pictures.zip", makeZip([{ name: "a.txt", data: "x" }])], ["broken.zip", "PK this is not an archive"], ["scan.ply", splatPly()]] as const) {
      const id = await addFile(name, bytes, "application/octet-stream");
      await processFile(db.pool, storages, id);
      const f = (await db.pool.query("SELECT status, error FROM files WHERE id = $1", [id])).rows[0];
      assert.deepEqual(f, { status: "ready", error: null }, name);
      assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM renditions WHERE file_id = $1", [id])).rows[0].n, 0);
    }
  });

  test("a model that cannot be drawn fails finally with its reason and leaves no renditions or temp files", async () => {
    const id = await addFile("broken.fbx", "not an fbx at all", "application/octet-stream");
    // A temp folder of this test's own: the other test files process media at the same time (node --test runs files
    // in parallel), so the shared temp folder would show their work as well. os.tmpdir() reads TMPDIR on each call.
    const own = await mkdtemp(join(tmpdir(), "model-leak-"));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = own;
    let e: Error | null;
    try {
      e = await processFile(db.pool, storages, id).then(
        () => null,
        (x: unknown) => x as Error,
      );
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    assert.ok(e instanceof FinalError, String(e));
    assert.match(e.message, /^3D preview: /);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM renditions WHERE file_id = $1", [id])).rows[0].n, 0);
    const left = await readdir(own);
    await rm(own, { recursive: true, force: true });
    assert.deepEqual(left, [], "nothing left in the temp folder");
  });

  test("the processing size ceiling applies to models too, not to archives without one", async () => {
    const id = await addFile("big.glb", cubeGlb(), "model/gltf-binary");
    const plain = await addFile("delivery.zip", makeZip([{ name: "notes.pdf", data: "x".repeat(100) }]), "application/zip");
    await updateSettings(db.pool, null, { "media.maxProcessSize": 10 });
    try {
      await processFile(db.pool, storages, id);
      await processFile(db.pool, storages, plain);
    } finally {
      await updateSettings(db.pool, null, { "media.maxProcessSize": null });
    }
    const f = (await db.pool.query("SELECT status, skipped FROM files WHERE id = $1", [id])).rows[0];
    assert.deepEqual(f, { status: "ready", skipped: "too_large" });
    const z = (await db.pool.query("SELECT status, skipped FROM files WHERE id = $1", [plain])).rows[0];
    assert.deepEqual(z, { status: "ready", skipped: null }, "a plain archive is just a file");
  });
});
