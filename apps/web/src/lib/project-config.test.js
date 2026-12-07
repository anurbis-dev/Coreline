import { test } from "node:test";
import assert from "node:assert/strict";
import {
  changedFields,
  configDiff,
  entryOf,
  formOf,
  keyFormOf,
  keyOf,
  newProblems,
  previewTypes,
  previewValues,
  problemKey,
  publishRow,
  rootOf,
  sampleValues,
  sectionRows,
  softwareRows,
  templateOf,
  TEMPLATE_FIELDS,
  withBase,
  withEntry,
  withSection,
  withSoftware,
} from "./project-config.js";

const studio = { blender: { versions: ["4.2"] }, nuke: { label: "Nuke", env: { A: "1" } }, maya: {} };

test("the studio scope lists its programs as they are", () => {
  assert.deepEqual(
    softwareRows(studio, null).map((r) => [r.key, r.source]),
    [
      ["blender", "studio"],
      ["nuke", "studio"],
      ["maya", "studio"],
    ],
  );
  assert.deepEqual(softwareRows(undefined, null), []);
});

test("a project's rows say where each program comes from and what it changed", () => {
  const rows = softwareRows(studio, { blender: { versions: ["4.3"], plugins: [] }, nuke: null, maya: { env: {} }, comper: { label: "Comper" } });
  assert.deepEqual(
    rows.map((r) => [r.key, r.source, r.changed]),
    [
      ["blender", "changed", ["versions", "plugins"]],
      ["nuke", "removed", []],
      ["maya", "changed", ["env"]],
      ["comper", "added", []],
    ],
  );
  assert.equal(rows[1]?.entry, null);
  assert.deepEqual(rows[1]?.studio, studio.nuke);
  assert.deepEqual(softwareRows(studio, undefined)[0], { key: "blender", entry: studio.blender, studio: studio.blender, source: "studio", changed: [] });
});

test("entries compare by content, not key order", () => {
  assert.deepEqual(changedFields({ env: { B: "2", A: "1" } }, { env: { A: "1", B: "2" } }), []);
  assert.deepEqual(changedFields({ paths: { mac: ["/a"] } }, {}), ["paths"]);
});

test("setting, resetting, and removing an entry", () => {
  assert.deepEqual(withEntry({ a: 1 }, "b", 2), { a: 1, b: 2 });
  assert.deepEqual(withEntry({ a: 1, b: 2 }, "b", undefined), { a: 1 });
  assert.deepEqual(withEntry(undefined, "a", null), { a: null });
  assert.deepEqual(withSoftware({ base: 3, software: { a: 1 } }, {}), { base: 3 });
  assert.deepEqual(withSoftware({ roots: {} }, { a: 1 }), { roots: {}, software: { a: 1 } });
});

test("an entry goes to the form and back unchanged", () => {
  const entry = { label: "Blender LTS", versions: ["4.2", "4.3"], args: ["--factory-startup"], env: { OCIO: "/s/ocio.ocio", X: "a=b" }, paths: { windows: ["C:\\b\\*\\blender.exe"] }, icon: "blender", plugins: [] };
  const form = formOf(entry, ["coreline"]);
  assert.equal(form.versions, "4.2, 4.3");
  assert.equal(form.env, "OCIO=/s/ocio.ocio\nX=a=b");
  assert.deepEqual(entryOf(form, entry), { entry, problem: null });
});

test("plugins equal to the default are left out, so the entry follows the default", () => {
  const form = formOf({}, ["coreline"]);
  assert.deepEqual(form.plugins, ["coreline"]);
  assert.deepEqual(entryOf(form).entry, {});
  assert.deepEqual(entryOf({ ...form, plugins: [] }).entry, { plugins: [] });
  assert.deepEqual(entryOf(formOf({ plugins: ["coreline"] }, ["coreline"])).entry, {});
  assert.deepEqual(entryOf(formOf({}, [])).entry, {});
});

test("bad versions and environment lines are reported, not saved", () => {
  const form = formOf({}, []);
  assert.deepEqual(entryOf({ ...form, versions: "4.2, latest" }).problem, { code: "badVersion", value: "latest" });
  assert.deepEqual(entryOf({ ...form, env: "OK=1\nnot a variable" }).problem, { code: "badEnv", value: "not a variable" });
  assert.deepEqual(entryOf({ ...form, env: "=x" }).problem, { code: "badEnv", value: "=x" });
  assert.deepEqual(entryOf({ ...form, versions: "4.2 4.3", windows: "C:\\a.exe\n\n" }).entry, { versions: ["4.2", "4.3"], paths: { windows: ["C:\\a.exe"] } });
});

test("roots and templates show the same sources and changed fields as programs", () => {
  const studioTemplates = { shot_root: { root: "projects", path: "{project.code}/{shot.code}", kind: "folder" }, work: { root: "projects", path: "@shot_root/work" } };
  const rows = sectionRows(studioTemplates, { shot_root: { root: "projects", path: "{project.code}/shots/{shot.code}", kind: "folder" }, work: null, extra: { root: "projects", path: "x" } }, TEMPLATE_FIELDS);
  assert.deepEqual(
    rows.map((r) => [r.key, r.source, r.changed]),
    [
      ["shot_root", "changed", ["path"]],
      ["work", "removed", []],
      ["extra", "added", []],
    ],
  );
  assert.deepEqual(sectionRows({ a: { windows: "P:\\" } }, null, ["windows"])[0]?.source, "studio");
});

test("publish settings are inherited, replaced, or removed as a whole", () => {
  const pub = { entityType: "published_file" };
  assert.equal(publishRow(undefined, undefined, true), null);
  assert.equal(publishRow(pub, undefined, true)?.source, "studio");
  assert.equal(publishRow(pub, { entityType: "x" }, false)?.source, "studio", "the studio scope ignores overrides");
  assert.deepEqual(publishRow(pub, { entityType: "x" }, true)?.changed, ["entityType"]);
  assert.equal(publishRow(pub, null, true)?.source, "removed");
  assert.equal(publishRow(undefined, pub, true)?.source, "added");
});

test("a section is replaced without touching the rest of the document", () => {
  assert.deepEqual(withSection({ roots: { a: {} }, keys: {}, templates: {} }, "roots", {}, true), { keys: {}, templates: {}, roots: {} });
  assert.deepEqual(withSection({ roots: { a: {} }, base: 2 }, "roots", {}), { base: 2 });
  assert.deepEqual(withSection({ publish: { entityType: "x" } }, "publish", null), { publish: null });
  assert.deepEqual(withSection({ publish: { entityType: "x" } }, "publish", undefined), {});
  assert.deepEqual(withBase({ roots: {} }, 4), { roots: {}, base: 4 });
  assert.deepEqual(withBase({ roots: {}, base: 4 }, null), { roots: {} });
});

test("the difference between two studio versions names what was added, removed, and changed", () => {
  const a = { roots: { p: { windows: "P:\\" } }, keys: { version: { type: "int", pad: 3 } }, templates: { t1: { root: "p", path: "a" }, t2: { root: "p", path: "b" } }, publish: { entityType: "pf" } };
  const b = { roots: { p: { windows: "P:\\" } }, keys: { version: { pad: 4, type: "int" }, name: { type: "str" } }, templates: { t1: { path: "a", root: "p" }, t3: { root: "p", path: "c" } }, software: { blender: {} } };
  assert.deepEqual(configDiff(a, b), [
    { section: "keys", added: ["name"], removed: [], changed: ["version"] },
    { section: "templates", added: ["t3"], removed: ["t2"], changed: [] },
    { section: "software", added: ["blender"], removed: [], changed: [] },
    { section: "publish", added: [], removed: ["publish"], changed: [] },
  ]);
  assert.deepEqual(configDiff(a, structuredClone(a)), []);
  assert.deepEqual(configDiff(null, { roots: { p: {} } }), [{ section: "roots", added: ["p"], removed: [], changed: [] }]);
});

test("sample values build every template, and real values win", () => {
  const config = {
    keys: { version: { type: "int", pad: 3 }, name: { type: "str", default: "main" }, ext: { type: "str", choices: ["blend", "ma"] }, task: { type: "str" }, frame: { type: "frame" } },
    templates: { a: { path: "{project.code}/{shot.code:upper}/{shot.id}/{name}_v{version}.{frame}.{ext}" }, b: { path: "@a/{task}/{unknown}" } },
  };
  assert.deepEqual(sampleValues(config), { ["project" + ".code"]: "project_code", ["shot" + ".code"]: "shot_code", ["shot" + ".id"]: 1, name: "main", version: 1, ext: "blend", task: "task" });
  assert.equal(sampleValues(config, { ["project" + ".code"]: "moon", other: null })["project" + ".code"], "moon");
});

test("only problems a change brings are shown", () => {
  assert.deepEqual(newProblems(["old"], ["old", "new"]), ["new"]);
  const old = { code: "keyBadPad", params: { key: "v" }, message: 'key "v" pad must be 1..10' };
  const added = { code: "rootNoPath", params: { root: "r", systems: "windows, mac, linux" }, message: 'root "r" needs a path' };
  assert.deepEqual(newProblems([{ ...old }], [old, added]), [added]);
  assert.deepEqual(problemKey(added), { key: "configProblem.rootNoPath", params: added.params, osKeys: {} });
  assert.deepEqual(problemKey({ code: "rootPathNotAbsolute", params: { root: "r", os: "windows", path: "x" } }).osKeys, { os: "config.osWindows" });
  assert.deepEqual(problemKey({ code: "rootUnknownSystem", params: { root: "r", system: "beos" } }).osKeys, {});
});

test("root, key, and template forms keep only what their type uses", () => {
  assert.deepEqual(rootOf({ windows: " P:\projects ", mac: "", linux: "/mnt/p" }), { windows: "P:\projects", linux: "/mnt/p" });
  const form = keyFormOf({ type: "str", choices: ["a", "b"], default: "a" });
  assert.equal(form.choices, "a, b");
  assert.deepEqual(keyOf(form).entry, { type: "str", choices: ["a", "b"], default: "a" });
  assert.deepEqual(keyOf({ ...form, type: "int", pad: "3" }).entry, { type: "int", pad: 3 });
  assert.deepEqual(keyOf({ ...form, type: "frame", pad: "", placeholder: "printf" }).entry, { type: "frame", placeholder: "printf" });
  assert.deepEqual(keyOf({ ...form, type: "int", pad: "11" }).problem, { code: "badPad", value: "11" });
  assert.deepEqual(keyFormOf(null).type, "str");
  const tpl = { root: "p", path: "a/b", kind: "file", description: "Work" };
  assert.deepEqual(templateOf({ path: "a/b", root: "p", kind: "file", publishType: "", description: "Work" }, tpl), tpl);
  assert.deepEqual(templateOf({ path: " x ", root: "p", kind: "file", publishType: "scene", description: "" }), { path: "x", root: "p", publishType: "scene" });
});

test("a template preview on a record: its values over the samples, and the types a record can be picked from", () => {
  const config = { keys: { version: { type: "int" } }, templates: { comp: { path: "{project.code}/{shot.code}/{shot.cut_in}_v{version}" } } };
  assert.deepEqual(previewValues(config, { "project.code": "moon" }, { "shot.code": "sh010", "shot.cut_in": null, version: "" }), {
    "project.code": "moon",
    "shot.code": "sh010",
    "shot.cut_in": "shot_cut_in",
    version: 1,
  });
  assert.deepEqual(previewValues(config, {}, null), sampleValues(config));
  const schema = {
    entityTypes: [
      { key: "shot", label: "Shot", projectScoped: true, searchable: true, displayField: "code" },
      { key: "asset", label: "Asset", projectScoped: true, searchable: true, displayField: "code", enabled: false },
      { key: "note", label: "Note", projectScoped: true, searchable: false, displayField: null },
      { key: "person", label: "Person", projectScoped: false, searchable: true, displayField: "name" },
      { key: "project", label: "Project", projectScoped: false, searchable: true, displayField: "name" },
      { key: "episode", label: "Episode", projectScoped: true, searchable: true, displayField: "code" },
    ],
  };
  assert.deepEqual(previewTypes(schema, "project"), [
    { key: "episode", label: "Episode" },
    { key: "project", label: "Project" },
    { key: "shot", label: "Shot" },
  ]);
});
