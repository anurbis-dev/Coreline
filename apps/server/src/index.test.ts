import { test } from "node:test";
import assert from "node:assert/strict";
import { PROJECT_NAME } from "@cuetrack/shared";

test("resolves the shared workspace package", () => {
  assert.equal(PROJECT_NAME, "Cuetrack");
});
