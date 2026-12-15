import { test } from "node:test";
import assert from "node:assert/strict";
import { queryWords, rowMatches } from "./admin-search.js";

test("a row matches when it has every word of the query, in any order and case", () => {
  assert.deepEqual(queryWords("  Pub  FILE "), ["pub", "file"]);
  assert.equal(rowMatches("Published Files published_file Per project", queryWords("file pub")), true);
  assert.equal(rowMatches("Published Files", queryWords("file shot")), false);
  assert.equal(rowMatches("anything", queryWords("")), true);
});
