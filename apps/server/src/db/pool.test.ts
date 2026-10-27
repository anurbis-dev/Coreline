import { test } from "node:test";
import assert from "node:assert/strict";
import { timestampToIso } from "./pool.ts";

test("timestamps keep microseconds", () => {
  assert.equal(timestampToIso("2026-10-27 22:10:01.123456+00"), "2026-10-27T22:10:01.123456Z");
  assert.equal(timestampToIso("2026-10-27 22:10:01+00"), "2026-10-27T22:10:01Z");
  assert.equal(timestampToIso("2026-10-27 22:10:01.5+03"), "2026-10-27T19:10:01.500Z");
});
