import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PipelineConfig } from "../paths/template.ts";
import { currentOs } from "./files.ts";
import { latestWorkFile, nextWorkFile, type ApiCall } from "./workflow.ts";

test("the latest work file is the highest version on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "latest-"));
  const os = currentOs();
  const config: PipelineConfig = {
    roots: { work: { [os]: root } },
    keys: { version: { type: "int", pad: 3 }, name: { type: "str", default: "main" }, ext: { type: "str" } },
    templates: {
      shot_dir: { root: "work", kind: "folder", path: "{shot.code}/work" },
      shot_work: { root: "work", path: "@shot_dir/{shot.code}[_{name}]_v{version}.{ext}" },
    },
  };
  const values = { "shot.code": "sh010", ext: "blend" };
  const call: ApiCall = async () => ({ config, values });
  const target = { type: "shot", id: 1, template: "shot_work" };

  assert.deepEqual(await latestWorkFile(call, target, os), { exists: false });

  // A gap: v004 is the highest even though v002 and v003 were never saved. A different name does not count.
  await mkdir(join(root, "sh010", "work"), { recursive: true });
  for (const name of ["sh010_main_v001.blend", "sh010_main_v004.blend", "sh010_cam_v009.blend"]) await writeFile(join(root, "sh010", "work", name), "");
  assert.deepEqual(await latestWorkFile(call, target, os), {
    exists: true,
    version: 4,
    path: join(root, "sh010", "work", "sh010_main_v004.blend"),
  });
  const next = await nextWorkFile(call, target, os);
  assert.equal(next.version, 5);
  assert.equal(next.template, "shot_work");
  assert.equal(next.path, join(root, "sh010", "work", "sh010_main_v005.blend"));
});
