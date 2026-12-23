import { test } from "node:test";
import assert from "node:assert/strict";
import { baselineChoices, CONFIG_VERSION, DENSITY_ROWS, INDEX_WIDTH, choiceWidth, configToStore, defaultConfig, isOwnLayout, keepUnofferedColumns, migrateCollapsed, moveColumn, normalizeConfig, pinnedOffsets, thumbnailWidth, visibleColumns } from "./page-config.js";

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

test("grouping and card fields by fields a page does not offer survive saving there", () => {
  const col = (key) => ({ key, width: 100, pinned: false, visible: true });
  const base = defaultConfig(fields, "code");
  const stored = { columns: [col("code"), col("stereo")], group: [{ field: "status", dir: "asc" }, { field: "stereo", dir: "desc" }], cardFields: ["status", "stereo", "cut_in"] };
  // Saved on a page without "stereo", grouping unchanged there: the stored grouping stays whole.
  const same = configToStore(stored, { ...base, group: [{ field: "status", dir: "asc" }], cardFields: ["status", "cut_in"] });
  assert.deepEqual(same.group, [{ field: "status", dir: "asc" }, { field: "stereo", dir: "desc" }]);
  assert.deepEqual(same.cardFields, ["status", "stereo", "cut_in"]);
  assert.ok(same.columns.some((c) => c.key === "stereo"));
  // Grouping changed there: the page's own grouping wins.
  const changed = configToStore(stored, { ...base, group: [{ field: "cut_in", dir: "asc" }], cardFields: [] });
  assert.deepEqual(changed.group, [{ field: "cut_in", dir: "asc" }]);
  assert.deepEqual(changed.cardFields, ["stereo"]);
  // Nothing stored: the page's settings as they are.
  assert.deepEqual(configToStore(null, base), base);
});

test("densities: compact by default, kept when stored, an unknown one falls back", () => {
  assert.equal(defaultConfig(fields, "code").density, "compact");
  assert.equal(normalizeConfig({ density: "media" }, fields, "code").density, "media");
  assert.equal(normalizeConfig({ density: "huge" }, fields, "code").density, "compact");
  assert.equal(thumbnailWidth("compact") < thumbnailWidth("media"), true);
  assert.equal(DENSITY_ROWS.compact, 32);
});

test("choice columns are as wide as their longest label, within limits", () => {
  assert.equal(choiceWidth(["Final", "Pending review"]), Math.ceil(14 * 7) + 48);
  assert.equal(choiceWidth([]), 96);
  assert.equal(choiceWidth(["x".repeat(200)]), 240);
  const widthOf = (/** @type {{ type: string }} */ f) => (f.type === "status" ? 150 : undefined);
  assert.equal(defaultConfig(fields, "code", { widthOf }).columns.find((c) => c.key === "status")?.width, 150);
});

test("a stored status column at the old fixed default gets its label width once; a width set by hand stays", () => {
  const widthOf = (/** @type {{ type: string }} */ f) => (f.type === "status" ? 150 : undefined);
  const old = { columns: [{ key: "code", width: 190, visible: true }, { key: "status", width: 130, visible: true }] };
  const moved = normalizeConfig(old, fields, "code", { widthOf });
  assert.equal(moved.columns.find((c) => c.key === "status")?.width, 150);
  assert.equal(moved.version, CONFIG_VERSION);
  // Already on this version: 130 was chosen by hand.
  const kept = normalizeConfig({ ...old, version: CONFIG_VERSION }, fields, "code", { widthOf });
  assert.equal(kept.columns.find((c) => c.key === "status")?.width, 130);
  const resized = normalizeConfig({ columns: [{ key: "status", width: 111, visible: true }] }, fields, "code", { widthOf });
  assert.equal(resized.columns.find((c) => c.key === "status")?.width, 111);
});

test("a default width also fits the header label", () => {
  const long = [field("frames", "number")];
  long[0].label = "Frame count";
  assert.equal(defaultConfig(long, null).columns[0]?.width, Math.ceil(11 * 7) + 28);
  // A stored number column at the old default (84) moves to the new one.
  assert.equal(normalizeConfig({ columns: [{ key: "frames", width: 84, visible: true }] }, long, null).columns[0]?.width, 105);
});

test("a stored value with columns this page does not offer keeps its older version, so their widths move later", () => {
  const page = defaultConfig(fields, "code");
  const stored = { columns: [{ key: "code", width: 190, visible: true }, { key: "stereo", width: 130, visible: true }] };
  assert.equal(configToStore(stored, page).version, 1);
  assert.equal(configToStore({ ...stored, version: CONFIG_VERSION }, page).version, CONFIG_VERSION);
  assert.equal(configToStore({ columns: [{ key: "code", width: 190, visible: true }] }, page).version, CONFIG_VERSION);
});

test("the Filters panel: closed by default, its own section list kept and cleaned", () => {
  const base = defaultConfig(fields, "code");
  assert.equal(base.filters, false);
  assert.equal(base.filterSections, null);
  const saved = normalizeConfig({ filters: true, filterSections: ["status", 3, "status", "step"] }, fields, "code");
  assert.equal(saved.filters, true);
  assert.deepEqual(saved.filterSections, [{ field: "status" }, { field: "step" }]);
  assert.equal(normalizeConfig({ filterSections: "status" }, fields, "code").filterSections, null);
});

test("columns and groups through links are kept while the path can be followed (plan F2)", () => {
  const seq = { ...field("entity:shot.sequence", "entity"), label: "Link ▸ Shot ▸ Sequence" };
  const pathField = (/** @type {string} */ k) => (k === "entity:shot.sequence" ? seq : undefined);
  const saved = {
    columns: [{ key: "code", width: 190, visible: true }, { key: "entity:shot.sequence", width: 150, visible: true }, { key: "entity:gone.x", width: 99, visible: true }],
    group: [{ field: "entity:shot.sequence", dir: "asc" }, { field: "entity:gone.x" }],
    version: CONFIG_VERSION,
  };
  const config = normalizeConfig(saved, fields, "code", { pathField });
  assert.deepEqual(config.columns.filter((c) => c.key.includes(".")).map((c) => [c.key, c.width, c.visible]), [["entity:shot.sequence", 150, true]]);
  assert.deepEqual(config.group, [{ field: "entity:shot.sequence", dir: "asc" }]);
  // Without a resolver (a page that cannot follow paths) they drop out.
  assert.equal(normalizeConfig(saved, fields, "code").columns.some((c) => c.key.includes(".")), false);
});

test("collapsed groups saved with the old link keys stay collapsed", () => {
  assert.deepEqual(migrateCollapsed({ '/step={"type":"step","id":4}/status=ip': true, "/status=fin": true, '/assignees=[{"type":"person","id":2}]': true }), {
    "/step=step:4/status=ip": true,
    "/status=fin": true,
    '/assignees=["person:2"]': true,
  });
});

test("a layout applied from a default view is not the person's own until they change it (ADR-0065)", () => {
  assert.equal(isOwnLayout(null), false);
  assert.equal(isOwnLayout({ columns: [] }), true);
  assert.equal(isOwnLayout({ columns: [], fromDefault: true }), false);
  assert.equal(isOwnLayout({ columns: [], fromDefault: false }), true);
  const fields = [{ key: "name", label: "Name", type: "text" }];
  assert.equal(normalizeConfig({ fromDefault: true }, fields, "name").fromDefault, true);
  assert.equal(normalizeConfig({ fromDefault: "yes" }, fields, "name").fromDefault, false);
});

test("the baseline drawn is kept per project (ADR-0082), anything else dropped", () => {
  assert.deepEqual(baselineChoices({ 12: 3, all: 4, x: 5, 7: -1, 8: 1.5, 9: "2" }), { 12: 3, all: 4 });
  assert.deepEqual(baselineChoices(null), {});
  assert.deepEqual(baselineChoices([1, 2]), {});
  assert.equal(Object.keys(baselineChoices(Object.fromEntries(Array.from({ length: 150 }, (_, i) => [String(i + 1), 1])))).length, 100);
});
