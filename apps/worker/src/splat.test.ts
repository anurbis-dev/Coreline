// Splat posters (ADR-0118): every reader on tiny generated files, the projection and blending, framing robust to
// outliers, the strided read of a huge file, failures, and the worker pipeline.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { DiskStorage, StorageRegistry } from "../../server/src/files/storage.ts";
import { makeZip } from "../../server/src/files/zip-testing.ts";
import { FinalError, MODEL_POSTER, MODEL_THUMB, processFile, renderModel, runTool } from "./media.ts";
import { bufferSource, parsePlyHeader, readSplats, webpSize, type SplatFormat } from "./splat.ts";
import { framePoints } from "./splat-render.ts";
import { renderSplat } from "./render3d.ts";
import { dotSplatFile, encodeWebp, hasZstd, ksplatFile, scene, sogFile, splatPlyFile, spzFile, type FixtureSplat } from "./splat-fixtures.ts";

const hasFfmpeg = await runTool("ffmpeg", ["-version"]).then(
  () => true,
  () => false,
);
if (!hasFfmpeg && process.env.CI) throw new Error("ffmpeg is required in CI");
const noFfmpeg = hasFfmpeg ? false : "ffmpeg not installed";

/** Every format's file of the same scene, with the reader's tolerance on centres. */
const files: { name: string; format: SplatFormat; bytes: () => Buffer | Promise<Buffer>; tol: number; skip?: string | false }[] = [
  { name: "scan.ply", format: "ply", bytes: () => splatPlyFile(scene()), tol: 1e-6 },
  { name: "big-endian.ply", format: "ply", bytes: () => splatPlyFile(scene(), { bigEndian: true }), tol: 1e-6 },
  { name: "scan.splat", format: "splat", bytes: () => dotSplatFile(scene()), tol: 1e-6 },
  { name: "v2.spz", format: "spz", bytes: () => spzFile(scene(), 2), tol: 1e-3 },
  { name: "v3.spz", format: "spz", bytes: () => spzFile(scene(), 3), tol: 1e-3 },
  { name: "v4.spz", format: "spz", bytes: () => spzFile(scene(), 4), tol: 1e-3, skip: hasZstd ? false : "no Zstandard in this Node.js" },
  { name: "level0.ksplat", format: "ksplat", bytes: () => ksplatFile(scene(), 0), tol: 1e-6 },
  { name: "level1.ksplat", format: "ksplat", bytes: () => ksplatFile(scene(), 1), tol: 1e-3 },
  { name: "wide-buckets.ksplat", format: "ksplat", bytes: () => ksplatFile(scene(), 1, 16), tol: 1e-3 },
  { name: "v2.sog", format: "sog", bytes: () => sogFile(scene(), 2), tol: 1e-3, skip: noFfmpeg },
  { name: "v1.sog", format: "sog", bytes: () => sogFile(scene(), 1), tol: 1e-3, skip: noFfmpeg },
  { name: "v3.sog", format: "sog", bytes: () => sogFile(scene(), 3), tol: 1e-3, skip: noFfmpeg },
  { name: "decoy.sog", format: "sog", bytes: () => sogFile(scene(), 2, { decoy: true }), tol: 1e-3, skip: noFfmpeg },
];

const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

/** A tiny gzip whose SPZ header claims 30 million splats: refused before anything is decompressed. */
function spzBomb(): Buffer {
  const h = Buffer.alloc(16);
  h.writeUInt32LE(0x5053474e, 0);
  h.writeUInt32LE(3, 4);
  h.writeUInt32LE(30_000_000, 8);
  return gzipSync(Buffer.concat([h, Buffer.alloc(1 << 20)]));
}

describe("splat readers", () => {
  for (const f of files) {
    test(`${f.name}: centres, colours, opacity, scales and rotation as written`, { skip: f.skip }, async () => {
      const want = scene();
      const s = await readSplats(bufferSource(await f.bytes()), f.format, 1e9);
      assert.equal(s.total, want.length);
      assert.equal(s.count, want.length);
      assert.equal(s.stride, 1);
      // A splat in each colour region (top green, red bottom left, blue bottom right).
      for (const i of [5, want.length - 35, want.length - 5]) {
        const w = want[i]!;
        assert.ok(near(s.pos[i * 3]!, w.x, f.tol) && near(s.pos[i * 3 + 1]!, w.y, f.tol) && near(s.pos[i * 3 + 2]!, w.z, f.tol), `centre of ${i}`);
        for (let k = 0; k < 3; k++) assert.ok(near(s.rgb[i * 3 + k]!, w.c[k]!, 0.02), `colour ${k} of ${i}: ${s.rgb[i * 3 + k]} vs ${w.c[k]}`);
        assert.ok(near(s.alpha[i]!, w.a, 0.01), `opacity of ${i}: ${s.alpha[i]}`);
        for (let k = 0; k < 3; k++) assert.ok(Math.abs(Math.log(s.scale[i * 3 + k]! / w.s[k]!)) < 0.06, `scale ${k} of ${i}: ${s.scale[i * 3 + k]} vs ${w.s[k]}`);
        // Same rotation up to sign: |q · q'| ≈ 1.
        const ql = Math.hypot(s.rot[i * 4]!, s.rot[i * 4 + 1]!, s.rot[i * 4 + 2]!, s.rot[i * 4 + 3]!);
        const d = (s.rot[i * 4]! * w.q[0] + s.rot[i * 4 + 1]! * w.q[1] + s.rot[i * 4 + 2]! * w.q[2] + s.rot[i * 4 + 3]! * w.q[3]) / ql;
        assert.ok(Math.abs(d) > 0.995, `rotation of ${i}: ${[...s.rot.subarray(i * 4, i * 4 + 4)]}`);
      }
    });
  }

  test("a huge file is read with a stride: every k-th splat, at most about the budget", async () => {
    const want = scene();
    const s = await readSplats(bufferSource(splatPlyFile(want)), "ply", 100);
    assert.equal(s.stride, 16);
    assert.equal(s.count, 100);
    assert.ok(near(s.pos[3 * 7]!, want[7 * 16]!.x, 1e-6));
    const k = await readSplats(bufferSource(ksplatFile(want, 1)), "ksplat", 100);
    assert.equal(k.count, 100);
    assert.ok(near(k.pos[3 * 99 + 1]!, want[99 * 16]!.y, 1e-3));
    const z = await readSplats(bufferSource(spzFile(want, 3)), "spz", 100);
    assert.ok(near(z.pos[3 * 50]!, want[50 * 16]!.x, 1e-3));
  });

  test("PLY headers: elements, properties, CRLF lines; WebP sizes from their header", async () => {
    const bytes = Buffer.from("ply\r\nformat binary_little_endian 1.0\r\nelement vertex 3\r\nproperty float x\r\nproperty list uchar int idx\r\nend_header\r\nrest");
    const h = parsePlyHeader(bytes);
    assert.equal(h.format, "binary_little_endian");
    assert.deepEqual(h.elements[0], { name: "vertex", count: 3, props: [{ name: "x", type: "float", list: false }, { name: "idx", type: "int", list: true }] });
    assert.equal(bytes.toString("latin1", h.body), "rest");
    if (hasFfmpeg) assert.deepEqual(webpSize(await encodeWebp(Buffer.alloc(7 * 5 * 4, 200), 7, 5)), { width: 7, height: 5 });
  });

  test("the framing ignores a few far splats (under 0.5 %: percentile bounds) and faint haze", async () => {
    const outliers: FixtureSplat[] = Array.from({ length: 6 }, (_, i) => ({ x: 500 + i, y: -800, z: 900, s: [1, 1, 1], q: [1, 0, 0, 0], c: [1, 1, 1], a: 0.9 }));
    const haze: FixtureSplat[] = Array.from({ length: 400 }, (_, i) => ({ x: -60 + i * 0.3, y: 40, z: -50, s: [3, 3, 3], q: [1, 0, 0, 0], c: [1, 1, 1], a: 0.02 }));
    const s = await readSplats(bufferSource(splatPlyFile([...scene(), ...outliers, ...haze])), "ply", 1e9);
    const p = framePoints(s);
    let max = 0;
    for (let i = 0; i < p.length; i++) max = Math.max(max, Math.abs(p[i]!));
    assert.ok(max <= 1.0001, `framed points stay on the subject (max |coordinate| ${max})`);
    // The scene is turned upright: the file's y < 0 (green) is the scene's y > 0.
    assert.ok(p.length > 1000);
  });
});

/** Counts pixels by colour, with their mean row and column. */
function regions(rgb: Uint8Array, width: number) {
  const out = { red: { n: 0, x: 0, y: 0 }, green: { n: 0, x: 0, y: 0 }, blue: { n: 0, x: 0, y: 0 } };
  for (let p = 0; p * 3 < rgb.length; p++) {
    const [r, g, b] = [rgb[p * 3]!, rgb[p * 3 + 1]!, rgb[p * 3 + 2]!];
    const k = r > g + 60 && r > b + 60 ? "red" : g > r + 60 && g > b + 60 ? "green" : b > r + 60 && b > g + 60 ? "blue" : null;
    if (!k) continue;
    out[k].n++;
    out[k].x += p % width;
    out[k].y += Math.floor(p / width);
  }
  for (const v of Object.values(out)) if (v.n) [v.x, v.y] = [v.x / v.n, v.y / v.n];
  return out;
}

describe("the splat poster, drawn by the renderer process", { skip: noFfmpeg }, () => {
  let dir = "";
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "splat-"));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const render = async (name: string, bytes: Buffer | string) => {
    const input = join(dir, `in-${name}`);
    await writeFile(input, bytes);
    const out = join(dir, `${name}.rgb`);
    const r = await renderModel(input, name, out, 320, 180);
    return { r, rgb: r.drawn ? new Uint8Array(await readFile(out)) : null };
  };

  for (const f of files) {
    test(`${f.name}: drawn upright with its colours where they belong`, { skip: f.skip }, async () => {
      const { r, rgb } = await render(f.name, await f.bytes());
      assert.ok(r.drawn, JSON.stringify(r));
      assert.deepEqual([r.width, r.height, r.splats], [160, 90, 1600], "splats are drawn at half the asked size");
      assert.equal(rgb!.length, 160 * 90 * 3);
      assert.ok(r.coverage > 0.1 && r.coverage < 0.6, `coverage ${r.coverage}`);
      const g = regions(rgb!, 160);
      assert.ok(g.green.n > 300 && g.red.n > 100 && g.blue.n > 100, JSON.stringify(g));
      assert.ok(g.green.y < g.red.y && g.green.y < g.blue.y, "the file's y < 0 is up, as Sight turns a splat");
      assert.ok(g.red.x < g.blue.x, "x grows to the right");
    });
  }

  test("a splat in a model archive is drawn", async () => {
    const { r } = await render("scan.zip", makeZip([{ name: "scan/point_cloud.ply", data: splatPlyFile(scene()), deflate: true }, { name: "readme.txt", data: "x" }]));
    assert.ok(r.drawn && r.splats === 1600, JSON.stringify(r));
  });

  test("variants that are not read keep the icon (no failure)", async () => {
    const ascii = "ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty float f_dc_0\nproperty float opacity\nend_header\n0 0 0 0 0\n";
    assert.deepEqual((await render("ascii.ply", ascii)).r, { drawn: false, reason: "a ascii splat file is not drawn (binary only)" });
    const sog = makeZip([{ name: "meta.json", data: JSON.stringify({ version: 9, count: 1 }) }]);
    assert.deepEqual((await render("future.sog", sog)).r, { drawn: false, reason: "SOG version 9 is not drawn" });
    const v1 = Buffer.alloc(16);
    v1.writeUInt32LE(0x5053474e, 0);
    v1.writeUInt32LE(1, 4);
    assert.deepEqual((await render("old.spz", gzipSync(v1))).r, { drawn: false, reason: "SPZ version 1 is not drawn" });
    // Readable, but nothing to show: one splat has no size to frame.
    assert.deepEqual((await render("one.splat", dotSplatFile(scene().slice(0, 1)))).r, { drawn: false, reason: "the splats have no size to frame" });
  });

  test("broken files fail finally with the reader's reason", async () => {
    const fail = (name: string, bytes: Buffer | string) =>
      render(name, bytes).then(
        () => null,
        (x: unknown) => x as Error,
      );
    const cases: [string, Buffer | string, RegExp][] = [
      ["short.ply", splatPlyFile(scene(), { count: 5000 }), /shorter than its header/],
      ["junk.spz", Buffer.from("not an spz at all, not gzip either........"), /not an SPZ/],
      ["cut.ksplat", ksplatFile(scene(), 1).subarray(0, 6000), /shorter than its header|broken/],
      ["empty.splat", Buffer.alloc(10), /empty/],
      ["bomb.spz", spzBomb(), /far more splats/],
      ["nometa.sog", makeZip([{ name: "a.webp", data: "x" }]), /no meta.json/],
      ["notzip.sog", "PK not a zip", /cannot be read/],
    ];
    for (const [name, bytes, why] of cases) {
      const e = await fail(name, bytes);
      assert.ok(e instanceof FinalError, `${name}: ${e}`);
      assert.match(e.message, /^3D preview: /);
      assert.match(e.message, why, name);
    }
  });
});

describe("the strided read draws a closed surface", () => {
  test("a strided render covers about as much as the full one", async () => {
    // 14,400 splats in no spatial order, as a trained scan stores them (a stride over a row-major grid would draw
    // stripes, not a thinner surface).
    const big = scene(120);
    let seed = 7;
    for (let i = big.length - 1; i > 0; i--) {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      const j = seed % (i + 1);
      [big[i], big[j]] = [big[j]!, big[i]!];
    }
    const src = bufferSource(splatPlyFile(big));
    const full = await renderSplat(src, "ply", 320, 180, 1e9);
    const thin = await renderSplat(src, "ply", 320, 180, 1000);
    assert.equal(full.splats, 14_400);
    assert.ok(thin.splats <= 1000 && thin.of === 14_400);
    assert.ok(thin.coverage > full.coverage * 0.85, `coverage ${thin.coverage} vs ${full.coverage}`);
  });
});

describe("splat posters in the media pipeline", { skip: skipWithoutDb || noFfmpeg }, () => {
  let db: TestDb;
  let root = "";
  let src = "";
  let storages: StorageRegistry;
  before(async () => {
    db = await createTestDb();
    root = await mkdtemp(join(tmpdir(), "splat-store-"));
    src = await mkdtemp(join(tmpdir(), "splat-src-"));
    storages = new StorageRegistry([new DiskStorage(root)]);
  });
  after(async () => {
    await db.drop();
    await rm(src, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });

  test("a splat gets a poster and a thumbnail at their sizes, with a dominant colour", async () => {
    const path = join(src, "scan.spz");
    await writeFile(path, spzFile(scene(), 3));
    const key = "originals/test/scan.spz";
    await storages.default.put(key, createReadStream(path), (await stat(path)).size);
    const id = Number((await db.pool.query(`INSERT INTO files (storage, key, name, size, mime, sha256) VALUES ('disk', $1, 'scan.spz', $2, 'application/octet-stream', 'x') RETURNING id`, [key, (await stat(path)).size])).rows[0].id);
    await processFile(db.pool, storages, id);
    const f = (await db.pool.query("SELECT status, kind, error FROM files WHERE id = $1", [id])).rows[0];
    assert.deepEqual(f, { status: "ready", kind: "other", error: null });
    const r = Object.fromEntries((await db.pool.query("SELECT * FROM renditions WHERE file_id = $1", [id])).rows.map((x) => [x.kind, x]));
    assert.deepEqual(Object.keys(r).sort(), ["poster", "thumb"]);
    for (const [kind, size] of [["poster", MODEL_POSTER], ["thumb", MODEL_THUMB]] as const) {
      assert.deepEqual([r[kind].mime, r[kind].width, r[kind].height], ["image/webp", size.width, size.height]);
      const raw = Buffer.from(await runTool("ffmpeg", ["-v", "error", "-i", join(root, r[kind].key), "-vf", `scale=${size.width}:${size.height}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]), "latin1");
      const g = regions(new Uint8Array(raw), size.width);
      assert.ok(g.green.n > 100 && g.red.n > 30 && g.blue.n > 30, `${kind}: ${JSON.stringify(g)}`);
    }
    assert.match(String(r.thumb.extra.color), /^#[0-9a-f]{6}$/);
  });
});
