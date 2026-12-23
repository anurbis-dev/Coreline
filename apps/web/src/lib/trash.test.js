import { test } from "node:test";
import assert from "node:assert/strict";
import { canTrash, entryKey, MAX_BULK, movedText, purgeItems, readTrashFilter, restoreGroups, restoreSelection, restoredCount, restoredText, trashPath, undoAll, writeTrashFilter } from "./trash.js";
import { ApiError } from "./api.js";

// Without loaded translations t() gives the key: the tests check which message is chosen.

/** @param {Partial<import("./trash.js").TrashEntry>} o @returns {import("./trash.js").TrashEntry} */
const entry = (o) => ({ type: "shot", id: 1, name: "SH010", project: { type: "project", id: 1 }, deletedAt: "2026-12-22T10:00:00.000Z", deletedBy: null, with: 0, canRestore: true, ...o });

test("Move to Trash is offered only with a delete grant", () => {
  assert.equal(canTrash(/** @type {any} */ ({ key: "shot", deletable: true })), true);
  assert.equal(canTrash(/** @type {any} */ ({ key: "shot", deletable: false })), false);
  // An older server says nothing: the action is not offered rather than refused.
  assert.equal(canTrash(/** @type {any} */ ({ key: "shot" })), false);
  assert.equal(canTrash(null), false);
});

test("the toast tells what was chosen and what went along", () => {
  const type = { label: "Shot", labelPlural: "Shots" };
  assert.equal(movedText({ matched: 3, changed: 3 }, type), "trash.moved");
  assert.equal(movedText({ matched: 3, changed: 15 }, type), "trash.moved trash.movedWith");
  assert.equal(movedText({ matched: 1, changed: 1 }, type, "SH010"), "trash.movedOne");
  assert.equal(movedText({ matched: 1, changed: 5 }, type, "SH010"), "trash.movedOne trash.movedWith");
  // A name is used only for one record.
  assert.equal(movedText({ matched: 2, changed: 2 }, type, "SH010"), "trash.moved");
});

test("the list's path carries the filter and the page", () => {
  assert.equal(trashPath({ type: "", project: "" }), "/trash?limit=50");
  assert.equal(trashPath({ type: "shot", project: "4" }, { cursor: "abc", limit: 10 }), "/trash?type=shot&project=4&limit=10&cursor=abc");
});

test("the filter is kept in the address; a project's Trash has the project in its path", () => {
  assert.deepEqual(readTrashFilter("?type=shot&project=3"), { type: "shot", project: "3" });
  assert.deepEqual(readTrashFilter("?project=x"), { type: "", project: "" });
  assert.deepEqual(readTrashFilter("?project=9", 4), { type: "", project: "4" });
  assert.equal(writeTrashFilter({ type: "shot", project: "4" }, false), "?type=shot&project=4");
  assert.equal(writeTrashFilter({ type: "shot", project: "4" }, true), "?type=shot");
  assert.equal(writeTrashFilter({ type: "", project: "" }, false), "");
});

test("a selection is restored per type, in screen order, without what the reader may not restore", () => {
  const entries = [entry({ type: "shot", id: 2 }), entry({ type: "asset", id: 7 }), entry({ type: "shot", id: 1 }), entry({ type: "shot", id: 3, canRestore: false })];
  const selected = new Set(entries.map(entryKey));
  selected.delete("asset:7");
  assert.deepEqual([...restoreGroups(entries, selected)], [["shot", [2, 1]]]);
  selected.add("asset:7");
  assert.deepEqual(
    [...restoreGroups(entries, selected)],
    [
      ["shot", [2, 1]],
      ["asset", [7]],
    ],
  );
});

test("a refused type leaves the others restored, and undo takes back what succeeded, newest first", async () => {
  /** @type {[string, string, any][]} */
  const calls = [];
  /** @param {string} method @param {string} path @param {any} body */
  const call = async (method, path, body) => {
    calls.push([method, path, body]);
    if (path === "/bulk/restore" && body.type === "asset") throw new ApiError(409, "conflict", "this value is already used by another record");
    if (path === "/bulk/restore") return { tx: body.type === "shot" ? 10 : 11, matched: body.ids.length, changed: body.ids.length + 2 };
    return {};
  };
  const res = await restoreSelection(
    new Map([
      ["shot", [1, 2]],
      ["asset", [7]],
      ["sequence", [4]],
    ]),
    call,
  );
  assert.deepEqual(
    res.restored.map((r) => [r.type, r.ids]),
    [
      ["shot", [1, 2]],
      ["sequence", [4]],
    ],
  );
  assert.deepEqual(
    res.refused.map((r) => [r.type, r.ids, /** @type {Error} */ (r.error).message]),
    [["asset", [7], "this value is already used by another record"]],
  );
  assert.equal(restoredCount(res), 4 + 3);
  // Three chosen, four came back with them.
  assert.equal(restoredText(res), "trash.restored trash.movedWith");
  assert.equal(restoredText({ restored: [{ type: "asset", ids: [1], changed: 1 }], refused: [], txs: [1] }), "trash.restored");
  assert.deepEqual(res.txs, [10, 11]);
  assert.deepEqual(calls[0], ["POST", "/bulk/restore", { type: "shot", ids: [1, 2], expectedCount: 2 }]);
  calls.length = 0;
  await undoAll(res.txs, call);
  assert.deepEqual(calls, [
    ["POST", "/undo", { tx: 11 }],
    ["POST", "/undo", { tx: 10 }],
  ]);
});

test("more than the bulk limit of one type goes in several requests", async () => {
  /** @type {number[]} */
  const sizes = [];
  const ids = Array.from({ length: MAX_BULK + 3 }, (_, i) => i + 1);
  const res = await restoreSelection(new Map([["shot", ids]]), async (_m, _p, /** @type {any} */ body) => {
    sizes.push(body.ids.length);
    return { tx: sizes.length, matched: body.ids.length, changed: body.ids.length };
  });
  assert.deepEqual(sizes, [MAX_BULK, 3]);
  assert.equal(restoredCount(res), MAX_BULK + 3);
});

test("a permanent delete names the selection and counts what went along", () => {
  const entries = [entry({ type: "shot", id: 2, with: 3 }), entry({ type: "asset", id: 7 }), entry({ type: "shot", id: 1, with: 2 })];
  assert.deepEqual(purgeItems(entries, new Set(["shot:2", "shot:1"])), {
    items: [
      { type: "shot", id: 2 },
      { type: "shot", id: 1 },
    ],
    linked: 5,
  });
  assert.deepEqual(purgeItems(entries, new Set()), { items: [], linked: 0 });
});
