import { test } from "node:test";
import assert from "node:assert/strict";
import { personalKey, readPersonal, writePersonal } from "./personal-storage.js";

/** A Storage stand-in. */
function memory(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  };
}

test("each user has their own value", () => {
  const storage = memory();
  writePersonal("coreline-theme", "dark", { storage, userId: 1 });
  writePersonal("coreline-theme", "light", { storage, userId: 2 });
  assert.equal(readPersonal("coreline-theme", { storage, userId: 1 }), "dark");
  assert.equal(readPersonal("coreline-theme", { storage, userId: 2 }), "light");
  assert.equal(readPersonal("coreline-theme", { storage, userId: 3 }), null);
  assert.deepEqual([...storage.map.keys()].sort(), [personalKey("coreline-theme", 1), personalKey("coreline-theme", 2)]);
});

test("a value stored before keys carried the user (and before the rename) moves to the first reader, once", () => {
  const storage = memory({ "ct-page-shot": "old" });
  assert.equal(readPersonal("coreline-page-shot", { storage, userId: 5 }), "old");
  assert.equal(storage.getItem("ct-page-shot"), null);
  assert.equal(readPersonal("coreline-page-shot", { storage, userId: 6 }), null, "the next account does not get it");
  assert.equal(readPersonal("coreline-page-shot", { storage, userId: 5 }), "old");
});

test("nobody signed in or no storage: nothing is read or written", () => {
  const storage = memory({ "coreline-theme": "x" });
  assert.equal(readPersonal("coreline-theme", { storage, userId: null }), null);
  writePersonal("coreline-theme", "y", { storage, userId: null });
  assert.deepEqual([...storage.map.entries()], [["coreline-theme", "x"]]);
  assert.equal(readPersonal("coreline-theme", { storage: null, userId: 1 }), null);
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => {} };
  assert.equal(readPersonal("coreline-theme", { storage: broken, userId: 1 }), null);
  writePersonal("coreline-theme", "z", { storage: broken, userId: 1 });
});

test("values stored under the ct- keys from before the rename move to the coreline- keys (ADR-0035)", () => {
  const storage = memory({ "ct-theme@1": "dark", "ct-theme@2": "light", "ct-record-shot@1": "layout", "coreline-theme@3": "new", "ct-theme@3": "stale" });
  assert.equal(readPersonal("coreline-theme", { storage, userId: 1 }), "dark");
  assert.equal(readPersonal("coreline-record-shot", { storage, userId: 1 }), "layout");
  assert.equal(readPersonal("coreline-theme", { storage, userId: 3 }), "new", "a value under the new key wins");
  assert.deepEqual(
    [...storage.map.keys()].sort(),
    ["coreline-record-shot@1", "coreline-theme@1", "coreline-theme@3", "ct-theme@2", "ct-theme@3"],
    "each value moves once, when its user reads it",
  );
  assert.equal(readPersonal("coreline-theme", { storage, userId: 2 }), "light");
  assert.equal(storage.getItem("ct-theme@2"), null);
  assert.equal(readPersonal("other-key", { storage, userId: 1 }), null, "keys without the prefix have no old name");
});
