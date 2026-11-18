import { test } from "node:test";
import assert from "node:assert/strict";
import { INDEX_WIDTH, defaultConfig, keepUnofferedColumns, moveColumn, normalizeConfig, pinnedOffsets, visibleColumns } from "./page-config.js";

const field = (key, type = "text", builtin = false) => ({ key, label: key, type, builtin, required: false, filterable: false, unique: false, description: "" });
const fields = [field("id", "number", true), field("@thumbnail", "thumbnail"), field("code"), field("status", "status"), field("description", "longtext"), field("cut_in", "number")];

test("the default shows the thumbnail and display field first and pinned, hides system and long fields", () => {
  const config = defaultConfig(fields, "code");
  assert.deepEqual(config.columns.slice(0, 2).map((c) => [c.key, c.pinned]), [["@thumbnail", true], ["code", true]]);
  const shown = visibleColumns(config).map((c) => c.key);
  assert.deepEqual(shown, ["@thumbnail", "code", "status", "cut_in"]);
  assert.equal(config.viewMode, "table");
  assert.equal(defaultConfig(fields, "code", { phone: true }).viewMode, "list");
});

test("a stored value follows the schema: gone fields drop out, new ones are available but hidden", () => {
  const saved = { viewMode: "cards", columns: [{ key: "gone", width: 100, visible: true }, { key: "code", width: 300, pinned: true, visible: true }, { key: "code", width: 1, visible: false }] };
  const config = normalizeConfig(saved, fields, "code");
  assert.equal(config.viewMode, "cards");
  assert.equal(config.columns[0].key, "code");
  assert.equal(config.columns[0].width, 300);
  assert.equal(config.columns.filter((c) => c.key === "code").length, 1);
  assert.ok(!config.columns.some((c) => c.key === "gone"));
  const added = config.columns.find((c) => c.key === "status");
  assert.equal(added.visible, false);
});

test("damaged values fall back", () => {
  const config = normalizeConfig({ viewMode: "x", columns: "no", group: [{ field: "gone" }, { field: "status", dir: "up" }], formats: 3 }, fields, "code");
  assert.equal(config.viewMode, "table");
  assert.deepEqual(config.group, [{ field: "status", dir: "asc" }]);
  assert.deepEqual(config.formats, {});
  assert.ok(config.columns.length > 0);
  assert.equal(normalizeConfig(null, fields, "code").viewMode, "table");
});

test("pinned columns stack after the row number", () => {
  const offsets = pinnedOffsets([{ key: "a", width: 100, pinned: true, visible: true }, { key: "b", width: 50, pinned: true, visible: true }, { key: "c", width: 50, pinned: false, visible: true }]);
  assert.equal(offsets.get("a"), INDEX_WIDTH);
  assert.equal(offsets.get("b"), INDEX_WIDTH + 100);
  assert.equal(offsets.has("c"), false);
});

test("moving a column takes the place of the target", () => {
  const cols = ["a", "b", "c", "d"].map((key) => ({ key, width: 10, pinned: false, visible: true }));
  assert.deepEqual(moveColumn(cols, "a", "c").map((c) => c.key), ["b", "c", "a", "d"]);
  assert.deepEqual(moveColumn(cols, "d", "b").map((c) => c.key), ["a", "d", "b", "c"]);
  assert.equal(moveColumn(cols, "a", "gone"), cols);
});

test("columns a page does not offer stay stored where they were, for the pages that do offer them", () => {
  const col = (key, visible = true) => ({ key, width: 100, pinned: false, visible });
  const stored = [col("code"), col("stereo"), col("status"), col("project"), col("cut_in")];
  const page = [col("code"), col("cut_in", false), col("status")];
  assert.deepEqual(keepUnofferedColumns(stored, page).map((c) => [c.key, c.visible]), [["code", true], ["stereo", true], ["cut_in", false], ["status", true], ["project", true]]);
  assert.deepEqual(keepUnofferedColumns([col("gone"), col("code")], [col("code")]).map((c) => c.key), ["gone", "code"]);
  assert.deepEqual(keepUnofferedColumns(null, page), page);
  assert.deepEqual(keepUnofferedColumns([null, { key: 3 }], page), page);
});
