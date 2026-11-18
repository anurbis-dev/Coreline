import { test } from "node:test";
import assert from "node:assert/strict";
import { LruMap } from "./lru.js";

test("the least recently used entry goes first when the map is full", () => {
  const m = new LruMap(2);
  m.set("a", 1).set("b", 2);
  assert.equal(m.get("a"), 1); // a is now newer than b
  m.set("c", 3);
  assert.deepEqual([...m.keys()], ["a", "c"]);
  assert.equal(m.get("b"), undefined);
  m.set("a", 9);
  m.set("d", 4);
  assert.deepEqual([...m.keys()], ["a", "d"]);
  assert.equal(m.size, 2);
  m.delete("a");
  m.clear();
  assert.equal(m.size, 0);
});
