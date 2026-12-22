import { test } from "node:test";
import assert from "node:assert/strict";
import { clampPlace, compact, dragCells, freeSpot, isPlace, keyMove, layoutOf, moveTo, overlaps, readingOrder, withPlaces } from "./dashboard-layout.js";

const P = (x, y, w, h) => ({ x, y, w, h });
const noOverlaps = (places) => {
  const list = [...places.values()];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) assert.ok(!overlaps(list[i], list[j]), `${JSON.stringify(list[i])} overlaps ${JSON.stringify(list[j])}`);
};

test("places inside the 12 columns are valid; others are not", () => {
  assert.ok(isPlace(P(0, 0, 12, 1)));
  assert.ok(isPlace(P(8, 3, 4, 12)));
  assert.ok(!isPlace(P(10, 0, 4, 2)));
  assert.ok(!isPlace(P(0, 0, 0, 2)));
  assert.ok(!isPlace(P(0, -1, 2, 2)));
  assert.ok(!isPlace(P(0.5, 0, 2, 2)));
  assert.ok(!isPlace(null));
  assert.deepEqual(clampPlace(P(11, -2, 5, 20)), P(7, 0, 5, 12));
});

test("widgets without a place go to the first free spot; placed ones keep theirs", () => {
  const places = layoutOf([
    { key: "a", display: "bar", grid: P(0, 0, 6, 3) },
    { key: "b", display: "pie" },
    { key: "c", display: "progress" },
    { key: "d", display: "kpi" },
  ]);
  assert.deepEqual(places.get("a"), P(0, 0, 6, 3));
  assert.deepEqual(places.get("b"), P(6, 0, 4, 3));
  assert.deepEqual(places.get("c"), P(0, 3, 8, 3));
  assert.deepEqual(places.get("d"), P(8, 3, 4, 2));
  noOverlaps(places);
});

test("stored places that overlap or float are packed upwards", () => {
  const places = layoutOf([
    { key: "a", display: "bar", grid: P(0, 5, 6, 3) },
    { key: "b", display: "bar", grid: P(2, 6, 6, 3) },
  ]);
  assert.deepEqual(places.get("a"), P(0, 0, 6, 3));
  assert.deepEqual(places.get("b"), P(2, 3, 6, 3));
});

test("a moved widget pushes the ones it covers down; the rest packs up", () => {
  const start = new Map([
    ["a", P(0, 0, 6, 3)],
    ["b", P(6, 0, 6, 3)],
    ["c", P(0, 3, 12, 2)],
  ]);
  const moved = moveTo(start, "c", P(0, 0, 12, 2));
  assert.deepEqual(moved.get("c"), P(0, 0, 12, 2));
  assert.deepEqual(moved.get("a"), P(0, 2, 6, 3));
  assert.deepEqual(moved.get("b"), P(6, 2, 6, 3));
  noOverlaps(moved);
  // Resizing wider pushes the neighbour below.
  const wide = moveTo(start, "a", P(0, 0, 8, 3));
  assert.deepEqual(wide.get("b"), P(6, 3, 6, 3));
  assert.deepEqual(wide.get("c"), P(0, 6, 12, 2));
  noOverlaps(wide);
  // Keys keep their order.
  assert.deepEqual([...wide.keys()], ["a", "b", "c"]);
});

test("packing never moves the pinned widget and leaves no hole above the others", () => {
  const p = compact(
    new Map([
      ["a", P(0, 4, 4, 2)],
      ["b", P(4, 9, 4, 2)],
    ]),
    "a",
  );
  assert.deepEqual(p.get("a"), P(0, 4, 4, 2));
  assert.deepEqual(p.get("b"), P(4, 0, 4, 2));
});

test("free spots, key moves and drag cells", () => {
  assert.deepEqual(freeSpot([P(0, 0, 12, 2)], { w: 4, h: 3 }), P(0, 2, 4, 3));
  assert.deepEqual(keyMove(P(0, 0, 4, 3), "ArrowRight", false), P(1, 0, 4, 3));
  assert.deepEqual(keyMove(P(0, 0, 4, 3), "ArrowLeft", false), P(0, 0, 4, 3));
  assert.deepEqual(keyMove(P(0, 0, 4, 3), "ArrowDown", true), P(0, 0, 4, 4));
  assert.deepEqual(keyMove(P(8, 0, 4, 3), "ArrowRight", true), P(7, 0, 5, 3));
  assert.equal(keyMove(P(0, 0, 4, 3), "Enter", false), null);
  assert.deepEqual(dragCells({ x: 2, y: 1 }, { dx: 130, dy: -95 }, { col: 100, row: 90 }), { x: 3, y: 0 });
});

test("reading order is by row, then column; saved widgets carry their places", () => {
  const places = new Map([
    ["a", P(6, 0, 6, 3)],
    ["b", P(0, 0, 6, 3)],
    ["c", P(0, 3, 12, 2)],
  ]);
  const widgets = [{ key: "a" }, { key: "b" }, { key: "c" }];
  assert.deepEqual(
    readingOrder(widgets, places).map((w) => w.key),
    ["b", "a", "c"],
  );
  assert.deepEqual(withPlaces(widgets, places)[0], { key: "b", grid: P(0, 0, 6, 3) });
});
