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
  writePersonal("ct-theme", "dark", { storage, userId: 1 });
  writePersonal("ct-theme", "light", { storage, userId: 2 });
  assert.equal(readPersonal("ct-theme", { storage, userId: 1 }), "dark");
  assert.equal(readPersonal("ct-theme", { storage, userId: 2 }), "light");
  assert.equal(readPersonal("ct-theme", { storage, userId: 3 }), null);
  assert.deepEqual([...storage.map.keys()].sort(), [personalKey("ct-theme", 1), personalKey("ct-theme", 2)]);
});

test("a value stored before keys carried the user moves to the first reader, once", () => {
  const storage = memory({ "ct-page-shot": "old" });
  assert.equal(readPersonal("ct-page-shot", { storage, userId: 5 }), "old");
  assert.equal(storage.getItem("ct-page-shot"), null);
  assert.equal(readPersonal("ct-page-shot", { storage, userId: 6 }), null, "the next account does not get it");
  assert.equal(readPersonal("ct-page-shot", { storage, userId: 5 }), "old");
});

test("nobody signed in or no storage: nothing is read or written", () => {
  const storage = memory({ "ct-theme": "x" });
  assert.equal(readPersonal("ct-theme", { storage, userId: null }), null);
  writePersonal("ct-theme", "y", { storage, userId: null });
  assert.deepEqual([...storage.map.entries()], [["ct-theme", "x"]]);
  assert.equal(readPersonal("ct-theme", { storage: null, userId: 1 }), null);
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => {} };
  assert.equal(readPersonal("ct-theme", { storage: broken, userId: 1 }), null);
  writePersonal("ct-theme", "z", { storage: broken, userId: 1 });
});
