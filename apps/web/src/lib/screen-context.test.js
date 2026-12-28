import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cellLinks, frameAt, insertAt, parentsOf, takeCountQuery } from "./screen-context.js";

const template = JSON.parse(readFileSync(new URL("../../../../templates/production-schema.json", import.meta.url), "utf8"));
const schema = /** @type {any} */ ({
  version: 1,
  statusLists: {},
  entityTypes: template.entityTypes.map((/** @type {any} */ t) => ({ ...t, fields: t.fields.map((/** @type {any} */ f) => ({ ...f, targets: f.settings?.targets })) })),
});

test("a version's parents are its task and its shot, never its artist (ADR-0113)", () => {
  const fields = { task: { type: "task", id: 4 }, entity: { type: "shot", id: 9 }, artist: { type: "person", id: 2 }, code: "sh010_comp_v003" };
  assert.deepEqual(
    parentsOf(schema, "version", fields).map((p) => `${p.ref.type}:${p.ref.id}`),
    ["task:4", "shot:9"],
  );
  // A field the reader may not see is not in the record: nothing is named for it.
  assert.deepEqual(parentsOf(schema, "version", { entity: { type: "asset", id: 3 } }).map((p) => p.ref.type), ["asset"]);
  assert.deepEqual(parentsOf(schema, "version", {}), []);
  assert.deepEqual(parentsOf(schema, "nope", fields), []);
});

test("parents: links to the project, the own type, switched off or builtin fields do not count; at most two", () => {
  const s = /** @type {any} */ ({
    entityTypes: [
      {
        key: "v",
        fields: [
          { key: "project", type: "entity", targets: ["project"] },
          { key: "prev", type: "entity", targets: ["v"] },
          { key: "off", type: "entity", targets: ["a"], enabled: false },
          { key: "sys", type: "entity", targets: ["a"], builtin: true },
          { key: "a", label: "A", type: "entity", targets: ["a"] },
          { key: "b", label: "B", type: "entity", settings: { targets: ["b"] } },
          { key: "c", label: "C", type: "entity", targets: ["c"] },
        ],
      },
    ],
  });
  const ref = (/** @type {string} */ type) => ({ type, id: 1 });
  const fields = { project: ref("project"), prev: ref("v"), off: ref("a"), sys: ref("a"), a: ref("a"), b: ref("b"), c: ref("c") };
  assert.deepEqual(parentsOf(s, "v", fields).map((p) => p.field), ["A", "B"]);
});

test("the take counts the records under the same parent made before the item", () => {
  const record = { type: "version", id: 12, fields: { task: { type: "task", id: 4 } } };
  assert.deepEqual(takeCountQuery(schema, record), {
    type: "version",
    filter: {
      and: [
        { field: "task", op: "is", value: { type: "task", id: 4 } },
        { field: "id", op: "lt", value: 12 },
      ],
    },
  });
  assert.equal(takeCountQuery(schema, { ...record, fields: {} }), null);
});

test("frames are numbered as Sight numbers them", () => {
  assert.deepEqual(frameAt(0, 24), { frame: 0, tag: "f0" });
  assert.deepEqual(frameAt(5.125, 24), { frame: 123, tag: "f123" });
  // An unknown rate reads 25 fps, as Sight's labels do.
  assert.deepEqual(frameAt(2, 0), { frame: 50, tag: "f50" });
  assert.equal(frameAt(Number.NaN, 24), null);
  assert.equal(frameAt(-1, 24), null);
});

test("a frame tag goes in at the caret with spaces around it", () => {
  assert.deepEqual(insertAt("", 0, 0, "f12"), { value: "f12 ", caret: 4 });
  assert.deepEqual(insertAt("Fix the edge", 12, 12, "f12"), { value: "Fix the edge f12 ", caret: 17 });
  assert.deepEqual(insertAt("Fix  edge", 4, 4, "f12"), { value: "Fix f12 edge", caret: 7 });
  assert.deepEqual(insertAt("Fix XX edge", 4, 6, "f12"), { value: "Fix f12 edge", caret: 7 });
  // A caret past the text (a stale selection) lands at the end.
  assert.deepEqual(insertAt("ab", 9, 9, "f1"), { value: "ab f1 ", caret: 6 });
});

test("a list cell never shows or counts links the reader may not see", () => {
  const items = [1, 2, 3, 4, 5].map((id) => ({ type: "version", id }));
  /** @type {Record<number, string | undefined>} */
  const names = { 1: "v1", 2: "#2", 3: undefined, 4: "v4", 5: "v5" };
  const nameOf = (/** @type {{ id: number }} */ r) => names[r.id];
  assert.deepEqual(cellLinks(items, nameOf, 2), { shown: [items[0], items[2]], more: 2 });
  assert.deepEqual(cellLinks(items, nameOf, 10), { shown: [items[0], items[2], items[3], items[4]], more: 0 });
  assert.deepEqual(cellLinks([], nameOf, 3), { shown: [], more: 0 });
  // A record really named "#2" on another id is shown.
  assert.deepEqual(cellLinks([{ type: "version", id: 7 }], () => "#2", 3).shown.length, 1);
});
