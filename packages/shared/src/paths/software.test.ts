import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import {
  availablePlugins,
  CORELINE_INTEGRATIONS,
  CORELINE_PLUGIN,
  enabledPlugins,
  hasCorelineIntegration,
  KNOWN_SOFTWARE,
  mergeConfig,
  softwareLabel,
  validateConfig,
  type PipelineConfig,
} from "./index.ts";

const base: PipelineConfig = { roots: {}, keys: {}, templates: {} };

test("the Coreline integrations are the hosts under integrations/", () => {
  const folders = readdirSync(new URL("../../../../integrations/", import.meta.url), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "common")
    .map((d) => d.name)
    .sort();
  assert.deepEqual([...CORELINE_INTEGRATIONS].sort(), folders);
  for (const key of CORELINE_INTEGRATIONS) assert.ok(KNOWN_SOFTWARE[key], `${key} is in the detection catalog`);
});

test("enabled plugins: the entry's list, else Coreline where it has an integration", () => {
  assert.deepEqual(enabledPlugins("blender", {}), [CORELINE_PLUGIN]);
  assert.deepEqual(enabledPlugins("blender", undefined), ["coreline"]);
  assert.deepEqual(enabledPlugins("nuke", {}), []);
  assert.deepEqual(enabledPlugins("comper", null), []);
  assert.deepEqual(enabledPlugins("blender", { plugins: [] }), [], "an empty list disables");
  assert.deepEqual(enabledPlugins("maya", { plugins: ["coreline", "coreline"] }), ["coreline"]);
  assert.equal(hasCorelineIntegration("houdini"), true);
  assert.deepEqual(availablePlugins("unreal"), []);
});

test("labels come from the entry, then the catalog, then the key", () => {
  assert.equal(softwareLabel("blender", {}), "Blender");
  assert.equal(softwareLabel("blender", { label: "Blender LTS" }), "Blender LTS");
  assert.equal(softwareLabel("comper", undefined), "comper");
});

test("validation accepts known plugins and refuses unknown ones", () => {
  const ok: PipelineConfig = { ...base, software: { blender: { plugins: ["coreline"] }, maya: { plugins: [] }, nuke: {} } };
  assert.deepEqual(validateConfig(ok), []);
  const bad: PipelineConfig = {
    ...base,
    software: {
      blender: { plugins: ["coreline", "coreline"] },
      nuke: { plugins: ["coreline"] },
      maya: { plugins: ["studio_tools"] },
      houdini: { plugins: "coreline" as never },
    },
  };
  const problems = validateConfig(bad).join("\n");
  assert.match(problems, /blender" lists plugin "coreline" twice/);
  assert.match(problems, /nuke" has no Coreline integration/);
  assert.match(problems, /maya" uses unknown plugin "studio_tools"/);
  assert.match(problems, /houdini" plugins must be a list/);
});

test("a project override replaces a program's entry, plugins included", () => {
  const studio: PipelineConfig = { ...base, software: { blender: { versions: ["4.2"] } } };
  const merged = mergeConfig(studio, { software: { blender: { versions: ["4.2"], plugins: [] } } });
  assert.deepEqual(enabledPlugins("blender", merged.software?.blender), []);
  assert.deepEqual(enabledPlugins("blender", mergeConfig(studio, {}).software?.blender), ["coreline"]);
});
