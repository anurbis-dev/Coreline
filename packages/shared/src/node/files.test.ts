import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pipeline, type PipelineConfig } from "../paths/index.ts";
import { copyExclusive, createFolders, expandSource, frameRange, nextVersionOnDisk } from "./files.ts";

test("frame ranges are compact", () => {
  assert.equal(frameRange([1001, 1002, 1003]), "1001-1003");
  assert.equal(frameRange([1, 2, 4, 6, 7]), "1-2,4,6-7");
  assert.equal(frameRange([5]), "5");
});

test("a sequence pattern expands to its frames; publishing copies them and never overwrites", async () => {
  const src = await mkdtemp(join(tmpdir(), "seq-"));
  for (const f of [1003, 1001, 1002]) await writeFile(join(src, `beauty.${f}.exr`), `frame ${f}`);
  await writeFile(join(src, "beauty.txt"), "not a frame");
  const frames = await expandSource(join(src, "beauty.####.exr"));
  assert.deepEqual(frames.map((f) => f.frame), [1001, 1002, 1003]);
  assert.deepEqual((await expandSource(join(src, "beauty.%04d.exr"))).length, 3);
  await assert.rejects(expandSource(join(src, "nothing.####.exr")));

  const out = await mkdtemp(join(tmpdir(), "pub-"));
  const dest = (frame: number | null) => join(out, "v001", `sh_v001.${frame}.exr`);
  const r = await copyExclusive(frames, dest);
  assert.equal(r.frameRange, "1001-1003");
  assert.equal(r.sha256, null);
  assert.equal(r.size, "frame 1001".length * 3);
  assert.equal(await readFile(dest(1002), "utf8"), "frame 1002");

  // A target that exists fails the copy and removes what was copied before it.
  const out2 = await mkdtemp(join(tmpdir(), "pub-"));
  await mkdir(join(out2, "v001"));
  await writeFile(join(out2, "v001", "sh_v001.1003.exr"), "someone else's");
  await assert.rejects(copyExclusive(frames, (f) => join(out2, "v001", `sh_v001.${f}.exr`)), /already exists/);
  assert.deepEqual(await readdir(join(out2, "v001")), ["sh_v001.1003.exr"]);

  const single = await copyExclusive([{ path: join(src, "beauty.txt"), frame: null }], () => join(out, "notes.txt"));
  assert.match(single.sha256!, /^[0-9a-f]{64}$/);
});

test("the next work file version comes from what is on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "root-"));
  const config: PipelineConfig = {
    roots: { work: { linux: root, mac: root } },
    keys: { version: { type: "int", pad: 3 }, name: { type: "str", default: "main" }, ext: { type: "str" } },
    templates: {
      shot_dir: { root: "work", kind: "folder", path: "{shot.code}/work" },
      shot_work: { root: "work", path: "@shot_dir/{shot.code}[_{name}]_v{version}.{ext}" },
      render: { root: "work", path: "{shot.code}/render/v{version}/{shot.code}_v{version}.{ext}" },
    },
  };
  const p = new Pipeline(config);
  const os = process.platform === "darwin" ? "mac" : "linux";
  const values = { "shot.code": "sh010", ext: "blend" };
  assert.equal(await nextVersionOnDisk(p, "shot_work", values, os), 1, "nothing on disk yet");
  await createFolders(p.folders("shot_dir", values, os));
  for (const f of ["sh010_main_v001.blend", "sh010_main_v004.blend", "sh010_cam_v009.blend", "sh010_main_v002.ma", "sh020_main_v050.blend", "notes.txt"])
    await writeFile(join(root, "sh010", "work", f), "");
  assert.equal(await nextVersionOnDisk(p, "shot_work", values, os), 5);
  assert.equal(await nextVersionOnDisk(p, "shot_work", { ...values, name: "cam" }, os), 10);
  // Versions in folder names are found too.
  await mkdir(join(root, "sh010", "render", "v007"), { recursive: true });
  await writeFile(join(root, "sh010", "render", "v007", "sh010_v007.exr"), "");
  assert.equal(await nextVersionOnDisk(p, "render", { "shot.code": "sh010", ext: "exr" }, os), 8);
});
