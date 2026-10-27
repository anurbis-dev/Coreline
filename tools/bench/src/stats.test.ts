import { test } from "node:test";
import assert from "node:assert/strict";
import { percentile, summarize } from "./stats.ts";
import { datasetCounts, parseScale } from "./config.ts";
import { FILTERABLE, filterableIndexDdl } from "./schema.ts";

test("percentile uses nearest rank", () => {
  const sample = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6];
  assert.equal(percentile(sample, 50), 5);
  assert.equal(percentile(sample, 95), 10);
  assert.equal(percentile([42], 50), 42);
  assert.throws(() => percentile([], 50));
});

test("summarize reports runs, p50, p95, max", () => {
  assert.deepEqual(summarize([3, 1, 2]), { runs: 3, p50: 2, p95: 3, max: 3 });
});

test("scale 1 gives 10M records with 500 people", () => {
  const c = datasetCounts(1);
  const records = c.project + c.person + c.asset + c.shot + c.task + c.version + c.note;
  assert.equal(records, 10_000_000);
  assert.equal(c.person, 500);
  assert.equal(datasetCounts(0.01).person, 500);
});

test("parseScale validates input", () => {
  assert.equal(parseScale([]), 1);
  assert.equal(parseScale(["--scale", "0.1"]), 0.1);
  assert.throws(() => parseScale(["--scale", "-1"]));
});

test("every filterable field gets an index that skips soft-deleted rows", () => {
  for (const f of FILTERABLE) assert.match(filterableIndexDdl(f), /WHERE deleted_at IS NULL$/);
});

test("seeded rng repeats and stays in range", async () => {
  const { createRng, randomInt } = await import("./rng.ts");
  const a = createRng(7);
  const b = createRng(7);
  for (let i = 0; i < 100; i++) {
    const x = randomInt(a, 3, 9);
    assert.equal(x, randomInt(b, 3, 9));
    assert.ok(x >= 3 && x <= 9);
  }
});

test("contains pattern escapes LIKE wildcards", async () => {
  const { containsPattern } = await import("./like.ts");
  assert.equal(containsPattern("hero_fx"), "%hero\\_fx%");
  assert.equal(containsPattern("50%"), "%50\\%%");
  assert.equal(containsPattern("a\\b"), "%a\\\\b%");
});
