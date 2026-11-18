import { test } from "node:test";
import assert from "node:assert/strict";
import { PROJECT_NAME } from "./index.ts";

test("exports the project name", () => {
  assert.equal(PROJECT_NAME, "Coreline");
});
