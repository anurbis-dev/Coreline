// Sight's merge cases (fixtures/merge_cases.json, copied from the Sight commit in apps/web/src/vendor/sight/VERSION)
// through the vendored mergeRows. Sight's own parity test proves the script equals Sight's Python reference on these
// cases; this checks that it loads and behaves the same as an ES module here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RC, type ReviewRow } from "./core.ts";

interface Case {
  name: string;
  now: number;
  local: ReviewRow[];
  incoming: unknown[];
  deleted: unknown[];
  shot_map: Record<string, string>;
}

const MERGE_CASES: Case[] = JSON.parse(readFileSync(new URL("./fixtures/merge_cases.json", import.meta.url), "utf8"));
const byName = new Map(MERGE_CASES.map((c) => [c.name, c]));
const merge = (name: string) => {
  const c = byName.get(name)!;
  return RC.mergeRows(c.local, c.incoming, { deleted: c.deleted, now: c.now, shotMap: c.shot_map });
};

test("the vendored files are exactly the pinned Sight commit's", () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL("../../../../tools/dev/sync-sight.mjs", import.meta.url)), "--check"], { encoding: "utf8" });
  // The script printed its verdict, so it really ran its check (and did not skip its command-line entry point).
  assert.match(out, /^Sight files match [0-9a-f]{40}$/m);
});

test("review-core.js loads as an ES module import and exposes the merge", () => {
  assert.equal(RC.FORMAT, "sight-review");
  assert.equal(RC.FORMAT_VERSION, 1);
  assert.equal(typeof RC.mergeRows, "function");
  assert.match(RC.uid(), /^[0-9a-f]{16}$/);
});

test("every Sight merge case runs and leaves its inputs unchanged", () => {
  assert.ok(MERGE_CASES.length >= 10);
  for (const c of MERGE_CASES) {
    const before = JSON.stringify(c);
    const res = RC.mergeRows(c.local, c.incoming, { deleted: c.deleted, now: c.now, shotMap: c.shot_map });
    assert.equal(JSON.stringify(c), before, c.name);
    assert.equal(new Set(res.rows.map((r) => r.id)).size, res.rows.length, `${c.name}: one row per id`);
  }
});

test("outcomes spelled out, as in Sight's parity test", () => {
  const stale = merge("stale text loses, new reply and state win").rows[0]!.data as { text: string; status: string; replies: Array<{ id: string }> };
  assert.equal(stale.text, "Edited in Sight");
  assert.equal(stale.status, "done");
  assert.deepEqual(stale.replies.map((r) => r.id), ["00000000000000a7", "00000000000000aa"]);
  assert.equal(merge("tombstones").stats.deleted, 2);
  assert.deepEqual(merge("identical import is unchanged").stats, { added: 0, updated: 0, deleted: 0, unchanged: 2 });
  const added = merge("new rows are added");
  assert.equal(added.stats.added, 3);
  assert.equal(added.rows.find((r) => r.id === "00000000000000a4")!.data.reply, "00000000000000a7");
  const lasso = new Map(merge("lasso hatch width rides with the row").rows.map((r) => [r.id, r.data]));
  assert.equal(lasso.get("00000000000000a3")!.hatchWidth, 1.5);
  assert.ok(!("hatchWidth" in lasso.get("00000000000000a4")!));
  assert.equal(lasso.get("00000000000000a5")!.hatchWidth, 4);
});
