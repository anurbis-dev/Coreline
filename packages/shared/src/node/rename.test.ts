import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDir, envPair, envVar } from "./rename.ts";

test("CORELINE_ variables win, CUETRACK_ ones are read only when the new one is unset", () => {
  assert.equal(envVar({ CORELINE_SERVER: "new", CUETRACK_SERVER: "old" }, "SERVER"), "new");
  assert.equal(envVar({ CUETRACK_SERVER: "old" }, "SERVER"), "old");
  assert.equal(envVar({ CORELINE_SERVER: "", CUETRACK_SERVER: "old" }, "SERVER"), "", "an empty new value is still set");
  assert.equal(envVar({}, "SERVER"), undefined);
});

test("programs started by the agent get both names", () => {
  assert.deepEqual(envPair("TASK_ID", "5"), { CORELINE_TASK_ID: "5", CUETRACK_TASK_ID: "5" });
});

/** A home folder with an old-style ~/.cuetrack holding an agent config and a per-user data folder. */
function oldHome(): string {
  const home = mkdtempSync(join(tmpdir(), "rename-home-"));
  mkdirSync(join(home, ".cuetrack", "users", "abc"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".cuetrack", "agent.json"), '{"port":7801}', { mode: 0o600 });
  writeFileSync(join(home, ".cuetrack", "users", "abc", "context.json"), '{"type":"task","id":5}');
  return home;
}

test("~/.cuetrack moves to ~/.coreline once, with its contents, and the old path links to the new folder", () => {
  const home = oldHome();
  assert.equal(configDir(home), join(home, ".coreline"));
  // Plugins from before the rename read ~/.cuetrack/agent.json: the old path is now a link (a junction on Windows).
  assert.equal(lstatSync(join(home, ".cuetrack")).isSymbolicLink(), true);
  assert.equal(realpathSync(join(home, ".cuetrack")), realpathSync(join(home, ".coreline")));
  assert.equal(readFileSync(join(home, ".cuetrack", "agent.json"), "utf8"), '{"port":7801}');
  assert.equal(readFileSync(join(home, ".coreline", "agent.json"), "utf8"), '{"port":7801}');
  assert.equal(readFileSync(join(home, ".coreline", "users", "abc", "context.json"), "utf8"), '{"type":"task","id":5}');
  if (process.platform !== "win32") assert.equal(statSync(join(home, ".coreline", "agent.json")).mode & 0o777, 0o600);
  assert.equal(configDir(home), join(home, ".coreline"), "a second start finds the new folder");
});

test("a new install and an already moved one use ~/.coreline and leave an old folder alone", () => {
  const fresh = mkdtempSync(join(tmpdir(), "rename-home-"));
  assert.equal(configDir(fresh), join(fresh, ".coreline"));
  assert.equal(existsSync(join(fresh, ".coreline")), false, "nothing is created");

  const both = oldHome();
  mkdirSync(join(both, ".coreline"));
  assert.equal(configDir(both), join(both, ".coreline"));
  assert.equal(existsSync(join(both, ".cuetrack", "agent.json")), true);
});

test("across devices the folder is copied and the old one kept; a busy folder is used where it is", () => {
  const cross = oldHome();
  const exdev = () => {
    throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
  };
  assert.equal(configDir(cross, exdev), join(cross, ".coreline"));
  assert.equal(readFileSync(join(cross, ".coreline", "users", "abc", "context.json"), "utf8"), '{"type":"task","id":5}');
  assert.equal(existsSync(join(cross, ".cuetrack", "agent.json")), true);

  const busy = oldHome();
  const ebusy = () => {
    throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
  };
  assert.equal(configDir(busy, ebusy), join(busy, ".cuetrack"));
  assert.equal(existsSync(join(busy, ".coreline")), false);
  assert.equal(configDir(busy), join(busy, ".coreline"), "the next start moves it");
  assert.equal(lstatSync(join(busy, ".cuetrack")).isSymbolicLink(), true);
  assert.equal(lstatSync(join(cross, ".cuetrack")).isSymbolicLink(), false, "after a copy the old folder stays a folder");
});
