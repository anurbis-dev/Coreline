import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseDropped, isFileDrag, refuseStrayDrop, takesDrop, watchInPageDrags } from "./file-drop.js";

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

test("one file at a time; image fields take images; file fields take any file; folders are refused", () => {
  const drop = (files, f, items) => chooseDropped({ files, ...(items ? { items } : {}) }, f);
  assert.deepEqual(drop([], field("file")), { error: "drop.noFile" });
  assert.deepEqual(drop([file("image/png"), file("image/png")], field("file")), { error: "drop.oneFile" });
  assert.deepEqual(drop([file("application/pdf")], field("image")), { error: "drop.notImage" });
  assert.deepEqual(drop([file("")], field("image")), { error: "drop.notImage" }, "an EXR on an image field: the server would refuse it");
  assert.ok("file" in drop([file("application/pdf")], field("file")));
  assert.ok("file" in drop([file("")], field("file")), "plate.0001.exr has no MIME type: the worker reads it");
  assert.ok("file" in drop([file("image/jpeg")], field("image")));
  assert.deepEqual(drop([{ name: "renders", type: "", size: 0 }], field("file")), { error: "drop.folder" });
  assert.deepEqual(drop([file("")], field("file"), [{ webkitGetAsEntry: () => ({ isDirectory: true }) }]), { error: "drop.folder" });
});

test("a drag that starts inside the page is not a file drag", async () => {
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  const doc = /** @type {any} */ ({ addEventListener: (/** @type {string} */ k, /** @type {Function} */ f) => (listeners[k] ??= []).push(f) });
  watchInPageDrags(doc);
  const files = /** @type {any} */ ({ types: ["Files"] });
  assert.equal(isFileDrag(files), true);
  for (const f of listeners.dragstart) f();
  assert.equal(isFileDrag(files), false, "a picture dragged from a row");
  for (const f of listeners.dragend) f();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(isFileDrag(files), true, "files from outside count again once that drag ended");
});

test("a stray file drag is refused, one a target took is left alone", () => {
  const event = (prevented) => {
    const e = /** @type {any} */ ({ defaultPrevented: prevented, dataTransfer: { types: ["Files"], dropEffect: "copy" }, preventDefault() { this.defaultPrevented = true; } });
    return e;
  };
  const stray = event(false);
  refuseStrayDrop(stray);
  assert.deepEqual([stray.defaultPrevented, stray.dataTransfer.dropEffect], [true, "none"]);
  const taken = event(true);
  refuseStrayDrop(taken);
  assert.equal(taken.dataTransfer.dropEffect, "copy");
});
