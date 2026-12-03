import { test } from "node:test";
import assert from "node:assert/strict";
import { changedFields, entryOf, formOf, softwareRows, withEntry, withSoftware } from "./project-config.js";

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
