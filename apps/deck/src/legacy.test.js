// The window's copy of the rename fallbacks must behave like @coreline/shared/node (ADR-0035).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDir as sharedConfigDir, envVar as sharedEnvVar } from "../../../packages/shared/src/node/rename.ts";
import { configDir, envVar } from "./legacy.js";

test("CORELINE_ variables win, CUETRACK_ ones are read only when the new one is unset", () => {
  for (const env of [{ CORELINE_AGENT_CONFIG: "new", CUETRACK_AGENT_CONFIG: "old" }, { CUETRACK_AGENT_CONFIG: "old" }, { CORELINE_AGENT_CONFIG: "" }, {}]) {
    assert.equal(envVar(env, "AGENT_CONFIG"), sharedEnvVar(env, "AGENT_CONFIG"));
  }
  assert.equal(envVar({ CUETRACK_AGENT_CONFIG: "old" }, "AGENT_CONFIG"), "old");
});

function oldHome() {
  const home = mkdtempSync(join(tmpdir(), "desktop-home-"));
  mkdirSync(join(home, ".cuetrack", "users", "abc"), { recursive: true });
  writeFileSync(join(home, ".cuetrack", "agent.json"), '{"port":7801}');
  return home;
}

test("~/.cuetrack moves to ~/.coreline, as in the agent and the CLI", () => {
  const home = oldHome();
  assert.equal(configDir(home), join(home, ".coreline"));
  assert.equal(readFileSync(join(home, ".coreline", "agent.json"), "utf8"), '{"port":7801}');
  assert.equal(existsSync(join(home, ".coreline", "users", "abc")), true);
  assert.equal(lstatSync(join(home, ".cuetrack")).isSymbolicLink(), true, "the old path links to the new folder");
  assert.equal(readFileSync(join(home, ".cuetrack", "agent.json"), "utf8"), '{"port":7801}');

  const fresh = mkdtempSync(join(tmpdir(), "desktop-home-"));
  assert.equal(configDir(fresh), sharedConfigDir(fresh));
  assert.equal(existsSync(join(fresh, ".coreline")), false);

  const fail = (/** @type {string} */ code) => () => {
    throw Object.assign(new Error(code), { code });
  };
  const cross = oldHome();
  assert.equal(configDir(cross, fail("EXDEV")), join(cross, ".coreline"));
  assert.equal(existsSync(join(cross, ".coreline", "agent.json")) && existsSync(join(cross, ".cuetrack", "agent.json")), true);
  const busy = oldHome();
  assert.equal(configDir(busy, fail("EPERM")), join(busy, ".cuetrack"));
});
