import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { EntityRecord, Schema } from "../schema.ts";
import { collectContext, configProblems, CONFIG_PROBLEM_CODES, contextValues, mergeConfig, PathError, Pipeline, validateConfig, type PipelineConfig } from "./index.ts";

const root = new URL("../../../../templates/", import.meta.url);
const studio = JSON.parse(readFileSync(new URL("pipeline-default.json", root), "utf8")).config as PipelineConfig;
const productionSchema: Schema = Object.fromEntries(
  (JSON.parse(readFileSync(new URL("production-schema.json", root), "utf8")).entityTypes as Array<{ key: string; projectScoped: boolean; fields: Array<{ key: string; type: string; settings: { targets?: string[] } }> }>).map(
    (t) => [
      t.key,
      {
        key: t.key,
        fields: [
          // The server adds the project link to every project-scoped type.
          ...(t.projectScoped ? [{ key: "project", type: "entity" as const, targets: ["project"] }] : []),
          ...t.fields.map((f) => ({ key: f.key, type: f.type as never, ...(f.settings.targets ? { targets: f.settings.targets } : {}) })),
        ],
      },
    ],
  ),
);
const shotValues = { "project.code": "moon", "sequence.code": "sq010", "shot.code": "sh0100", "step.code": "anim", app: "blender", ext: "blend" };

test("the studio starter configuration is valid against the production schema", () => {
  assert.deepEqual(validateConfig(studio, productionSchema), []);
});

test("builds paths with padding, defaults, optional sections, and per-system roots", () => {
  const p = new Pipeline(studio);
  assert.equal(p.relative("shot_work", { ...shotValues, version: 7 }), "moon/shots/sq010/sh0100/anim/work/blender/sh0100_anim_main_v007.blend");
  assert.equal(p.relative("shot_work", { ...shotValues, version: 12, name: "layout" }), "moon/shots/sq010/sh0100/anim/work/blender/sh0100_anim_layout_v012.blend");
  assert.equal(p.absolute("shot_root", shotValues, "windows"), "P:\\projects\\moon\\shots\\sq010\\sh0100");
  assert.equal(p.absolute("shot_root", shotValues, "mac"), "/Volumes/projects/moon/shots/sq010/sh0100");
  // A frame left out becomes a placeholder naming the whole sequence; the optional AOV folder drops out.
  assert.equal(
    p.relative("shot_render", { ...shotValues, version: 3, ext: "exr" }),
    "moon/shots/sq010/sh0100/anim/render/v003/sh0100_anim_v003.####.exr",
  );
  assert.equal(
    p.relative("shot_render", { ...shotValues, version: 3, ext: "exr", aov: "beauty", frame: 1001 }),
    "moon/shots/sq010/sh0100/anim/render/v003/beauty/sh0100_anim_v003_beauty.1001.exr",
  );
});

test("lists the folders to create, from the root down", () => {
  const p = new Pipeline(studio);
  assert.deepEqual(p.folders("shot_step", shotValues, "linux"), [
    "/mnt/projects/moon",
    "/mnt/projects/moon/shots",
    "/mnt/projects/moon/shots/sq010",
    "/mnt/projects/moon/shots/sq010/sh0100",
    "/mnt/projects/moon/shots/sq010/sh0100/anim",
  ]);
  assert.equal(p.folders("shot_work", { ...shotValues, version: 1 }, "linux").at(-1), "/mnt/projects/moon/shots/sq010/sh0100/anim/work/blender");
});

test("refuses missing values and anything unsafe in a path", () => {
  const p = new Pipeline(studio);
  assert.throws(() => p.relative("shot_work", { ...shotValues, "shot.code": undefined }), (e: PathError) => e.missing.includes("shot.code") && e.missing.includes("version"));
  for (const bad of ["../etc", "a/b", "a\\b", "sh 010", ".hidden", ""]) {
    assert.throws(() => p.relative("shot_root", { ...shotValues, "shot.code": bad === "" ? null : bad }), PathError, bad);
  }
  assert.throws(() => p.relative("shot_work", { ...shotValues, version: 1, app: "excel" }), /one of/);
  assert.throws(() => p.relative("shot_work", { ...shotValues, version: -1 }), /whole number/);
  assert.throws(() => p.relative("shot_work", { ...shotValues, version: 1, name: "has_underscore" }), /does not match/);
});

test("reads a path back into the template and its values, on any system", () => {
  const p = new Pipeline(studio);
  const win = p.match("P:\\projects\\moon\\shots\\sq010\\sh0100\\anim\\work\\blender\\sh0100_anim_layout_v012.blend");
  assert.equal(win[0]!.template, "shot_work");
  assert.deepEqual(win[0]!.values, { "project.code": "moon", "sequence.code": "sq010", "shot.code": "sh0100", "step.code": "anim", app: "blender", name: "layout", version: 12, ext: "blend" });
  // Windows drive letters and roots match case-insensitively.
  assert.equal(p.match("p:/PROJECTS/moon/shots/sq010/sh0100/anim/work/blender/sh0100_anim_v001.blend")[0]!.values.version, 1);
  const mac = p.match("/Volumes/projects/moon/shots/sq010/sh0100/anim/render/v003/beauty/sh0100_anim_v003_beauty.1001.exr");
  assert.equal(mac[0]!.template, "shot_render");
  assert.deepEqual(mac[0]!.values, { "project.code": "moon", "sequence.code": "sq010", "shot.code": "sh0100", "step.code": "anim", version: 3, aov: "beauty", frame: 1001, ext: "exr" });
  assert.equal(p.match("/mnt/projects/moon/shots/sq010/sh0100/anim/render/v003/sh0100_anim_v003.####.exr")[0]!.template, "shot_render");
  // A folder matches its folder template; the most specific match comes first.
  assert.equal(p.match("/mnt/projects/moon/shots/sq010/sh0100/anim")[0]!.template, "shot_step");
  // The same token twice must agree: a file named after another shot is not this shot's work file.
  assert.equal(p.match("/mnt/projects/moon/shots/sq010/sh0100/anim/work/blender/sh0200_anim_v001.blend").some((m) => m.template === "shot_work"), false);
  assert.deepEqual(p.match("/elsewhere/file.txt"), []);
});

test("every built path reads back to the same values", () => {
  const p = new Pipeline(studio);
  const values = { ...shotValues, "asset.code": "hero", "asset.asset_type": "char", version: 42, name: "rig", aov: "spec", frame: 1, ext: "exr", app: "maya" };
  for (const key of p.templates.keys()) {
    const rel = p.relative(key, values);
    const back = p.match(rel).find((m) => m.template === key);
    assert.ok(back, `${key}: ${rel}`);
    for (const [k, v] of Object.entries(back.values)) assert.equal(v, (values as Record<string, unknown>)[k], `${key}.${k}`);
  }
});

test("validation reports bad roots, keys, templates, loops, and schema mismatches", () => {
  const bad: PipelineConfig = {
    roots: { r: { linux: "relative/path" }, Bad: { mac: "/x" } },
    keys: { v: { type: "int", pad: 99 }, s: { type: "str", pattern: "(" } },
    templates: {
      a: { root: "r", path: "@b/x" },
      b: { root: "r", path: "@a/y" },
      c: { root: "nope", path: "../{v}/{undefined_key}" },
      d: { root: "r", path: "{shot.sequence}/{shot.nofield}/{ghost.code}" },
      e: { root: "r", path: "x/[{v}" },
    },
  };
  const problems = validateConfig(bad, productionSchema).join("\n");
  for (const expected of [
    'root "r" linux path must be absolute',
    'root name "Bad"',
    'key "v" pad must be 1..10',
    'key "s" pattern is not a valid regular expression',
    "loop",
    'unknown root "nope"',
    'undefined key "{undefined_key}"',
    "must be relative",
    'field "shot.sequence" is a entity field',
    'unknown field "shot.nofield"',
    'unknown entity type "ghost"',
    'unclosed "["',
  ])
    assert.ok(problems.includes(expected), `missing: ${expected}\n${problems}`);
  assert.throws(() => new Pipeline(bad), PathError);

  // The same problems with stable codes and parameters, for clients that translate them.
  const coded = configProblems(bad, productionSchema);
  assert.deepEqual(coded.map((p) => p.message), validateConfig(bad, productionSchema));
  for (const p of coded) assert.ok((CONFIG_PROBLEM_CODES as readonly string[]).includes(p.code), p.code);
  assert.deepEqual(coded.find((p) => p.code === "rootPathNotAbsolute")?.params, { root: "r", os: "linux", path: "relative/path" });
  assert.deepEqual(coded.find((p) => p.code === "templateUndefinedKey")?.params, { template: "c", token: "undefined_key" });
  assert.deepEqual(coded.find((p) => p.code === "templateBadFieldType")?.params, { template: "d", token: "shot.sequence", type: "entity" });
});

test("a project changes only what it needs on top of the studio configuration", () => {
  const merged = mergeConfig(studio, {
    roots: { projects: { linux: "/fast/projects" } },
    templates: { shot_review: null, shot_work: { root: "projects", path: "@shot_step/wip/{shot.code}_v{version}.{ext}" } },
  });
  const p = new Pipeline(merged);
  assert.equal(p.absolute("shot_work", { ...shotValues, version: 1 }, "linux"), "/fast/projects/moon/shots/sq010/sh0100/anim/wip/sh0100_v001.blend");
  assert.equal(p.templates.has("shot_review"), false);
  assert.equal(p.templates.has("asset_work"), true);
});

test("context follows single links from a task to its shot, sequence, step, and project", async () => {
  const records: EntityRecord[] = [
    { type: "project", id: 1, fields: { code: "moon" } },
    { type: "sequence", id: 2, fields: { code: "sq010", project: { type: "project", id: 1 } } },
    { type: "shot", id: 3, fields: { code: "sh0100", sequence: { type: "sequence", id: 2 }, project: { type: "project", id: 1 }, assets: [{ type: "asset", id: 9 }] } },
    { type: "step", id: 4, fields: { code: "anim" } },
  ];
  const task: EntityRecord = { type: "task", id: 5, fields: { name: "animate", entity: { type: "shot", id: 3 }, step: { type: "step", id: 4 }, project: { type: "project", id: 1 } } };
  const loads: string[][] = [];
  const ctx = await collectContext(productionSchema, task, async (refs) => {
    loads.push(refs.map((r) => `${r.type}:${r.id}`));
    return records.filter((r) => refs.some((x) => x.type === r.type && x.id === r.id));
  });
  // One load per level; multi links (shot.assets) are not followed.
  assert.deepEqual(loads, [["project:1", "shot:3", "step:4"], ["sequence:2"]]);
  const p = new Pipeline(studio);
  const values = contextValues(ctx, new Set([...p.templates.values()].flatMap((t) => t.entityTokens)));
  assert.deepEqual(values, { "project.code": "moon", "sequence.code": "sq010", "shot.code": "sh0100", "step.code": "anim" });
  const usable = p.available({ ...values, version: 1, ext: "blend", app: "blender" }).map((t) => t.key);
  assert.ok(usable.includes("shot_work") && !usable.includes("asset_work"));
});
