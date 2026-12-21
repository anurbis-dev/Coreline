import { test } from "node:test";
import assert from "node:assert/strict";
import { forgetSharedLayouts, sharedLayouts } from "./shared-layouts.js";

test("shared layouts are read once for a while per type and project, and a failed read is not kept (ADR-0069)", async () => {
  forgetSharedLayouts();
  let now = 1000;
  /** @type {string[]} */
  const asked = [];
  const value = { page: null, form: null, canSet: false };
  const read = async (/** @type {string} */ path) => {
    asked.push(path);
    return value;
  };
  assert.equal(await sharedLayouts("shot", 4, () => now, read), value);
  await sharedLayouts("shot", 4, () => now, read);
  await sharedLayouts("shot", null, () => now, read);
  assert.deepEqual(asked, ["/record-layout?type=shot&project=4", "/record-layout?type=shot"]);
  now += 31_000;
  await sharedLayouts("shot", 4, () => now, read);
  assert.equal(asked.length, 3);
  forgetSharedLayouts();
  await sharedLayouts("shot", 4, () => now, read);
  assert.equal(asked.length, 4);
  const failing = async () => {
    asked.push("fail");
    throw new Error("offline");
  };
  await assert.rejects(sharedLayouts("asset", null, () => now, failing));
  await sharedLayouts("asset", null, () => now, read);
  assert.deepEqual(asked.slice(-2), ["fail", "/record-layout?type=asset"]);
});
