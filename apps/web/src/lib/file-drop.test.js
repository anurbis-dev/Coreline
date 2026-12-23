import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseDropped, isFileDrag, takesDrop } from "./file-drop.js";

const field = (type, extra = {}) => /** @type {any} */ ({ key: "f", label: "F", type, builtin: false, ...extra });
const file = (type) => /** @type {any} */ ({ name: "x", type, size: 3 });

test("only drags that carry files count", () => {
  assert.equal(isFileDrag(/** @type {any} */ ({ types: ["Files"] })), true);
  assert.equal(isFileDrag(/** @type {any} */ ({ types: ["text/plain"] })), false);
  assert.equal(isFileDrag(null), false);
});

test("a field takes a drop only when the reader may write it here", () => {
  assert.equal(takesDrop(field("file")), true);
  assert.equal(takesDrop(field("image")), true);
  assert.equal(takesDrop(field("text")), false);
  assert.equal(takesDrop(field("file", { editable: false })), false, "no edit right: no drop");
  assert.equal(takesDrop(field("file", { enabled: false })), false, "off in this project");
  assert.equal(takesDrop(field("image", { builtin: true })), false);
  assert.equal(takesDrop(null), false);
});

test("one file at a time, and pictures where a picture is shown", () => {
  assert.deepEqual(chooseDropped([], field("file"), false), { error: "drop.noFile" });
  assert.deepEqual(chooseDropped([file("image/png"), file("image/png")], field("file"), false), { error: "drop.oneFile" });
  assert.deepEqual(chooseDropped([file("application/pdf")], field("image"), false), { error: "drop.notImage" });
  assert.ok("file" in chooseDropped([file("application/pdf")], field("file"), false), "a file cell takes any file");
  assert.deepEqual(chooseDropped([file("application/pdf")], field("file"), true), { error: "drop.notPicture" });
  assert.ok("file" in chooseDropped([file("video/mp4")], field("file"), true), "a video's poster on a file field");
  assert.deepEqual(chooseDropped([file("video/mp4")], field("image"), true), { error: "drop.notImage" });
  assert.ok("file" in chooseDropped([file("image/jpeg")], field("image"), true));
});
