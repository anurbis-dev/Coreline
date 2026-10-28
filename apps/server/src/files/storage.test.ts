import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { DiskStorage } from "./storage.ts";

test("disk storage writes, appends, reads ranges, and stays inside its root", async () => {
  const s = new DiskStorage(await mkdtemp(join(tmpdir(), "store-")));
  await s.put("a/b/obj", Readable.from(["hello "]), 6);
  await s.append("a/b/obj", Readable.from(["world"]));
  assert.equal(await text(await s.read("a/b/obj")), "hello world");
  assert.equal(await text(await s.read("a/b/obj", { start: 6, end: 10 })), "world");
  await assert.rejects(s.read("missing"));
  assert.deepEqual(await s.stat("a/b/obj"), { size: 11 });
  assert.equal(await s.stat("missing"), null);
  for (const bad of ["../x", "a/../../x", "/etc/passwd", "A/upper", ""]) assert.throws(() => s.localPath(bad), bad);
  await s.remove("a/b/obj");
  assert.equal(await s.stat("a/b/obj"), null);
});
