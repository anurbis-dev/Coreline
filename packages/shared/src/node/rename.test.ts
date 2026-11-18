import { test } from "node:test";
import assert from "node:assert/strict";
import { envPair, envVar } from "./rename.ts";

test("CORELINE_ variables win, CUETRACK_ ones are read only when the new one is unset", () => {
  assert.equal(envVar({ CORELINE_SERVER: "new", CUETRACK_SERVER: "old" }, "SERVER"), "new");
  assert.equal(envVar({ CUETRACK_SERVER: "old" }, "SERVER"), "old");
  assert.equal(envVar({ CORELINE_SERVER: "", CUETRACK_SERVER: "old" }, "SERVER"), "", "an empty new value is still set");
  assert.equal(envVar({}, "SERVER"), undefined);
});

test("programs started by the agent get both names", () => {
  assert.deepEqual(envPair("TASK_ID", "5"), { CORELINE_TASK_ID: "5", CUETRACK_TASK_ID: "5" });
});
