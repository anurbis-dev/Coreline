import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compareAsset, defaultPartner, SIBLINGS, siblingLink, siblingsQuery } from "./review-compare.js";

const template = JSON.parse(readFileSync(new URL("../../../../templates/production-schema.json", import.meta.url), "utf8"));
const schema = /** @type {any} */ ({
  version: 1,
  statusLists: {},
  entityTypes: template.entityTypes.map((/** @type {any} */ t) => ({ ...t, fields: t.fields.map((/** @type {any} */ f) => ({ ...f, targets: f.settings?.targets })) })),
});

test("a version's other takes share its task, else its shot or asset (ADR-0043)", () => {
  const task = { type: "task", id: 4 };
  const shot = { type: "shot", id: 9 };
  assert.deepEqual(siblingLink(schema, "version", { task, entity: shot })?.value, task);
  assert.equal(siblingLink(schema, "version", { task, entity: shot })?.field.key, "task");
  assert.deepEqual(siblingLink(schema, "version", { entity: shot })?.value, shot);
  // The artist is a person: never what makes two versions takes of one thing.
  assert.equal(siblingLink(schema, "version", { artist: { type: "person", id: 1 } }), null);
  assert.equal(siblingLink(schema, "nope", {}), null);
  const q = siblingsQuery(schema, { type: "version", id: 7, fields: { entity: shot } });
  assert.deepEqual(q, {
    type: "version",
    filter: { and: [{ field: "entity", op: "is", value: shot }, { field: "id", op: "is_not", value: 7 }] },
    sort: [{ field: "created_at", dir: "desc" }],
    limit: SIBLINGS,
  });
  assert.equal(siblingsQuery(schema, { type: "version", id: 7, fields: {} }), null);
});

test("compare shows pictures and videos only", () => {
  assert.deepEqual(compareAsset("version/1/media", { name: "a.MP4", mime: "video/mp4", width: 640, height: 360, duration: 2 }), {
    id: "version/1/media",
    kind: "video",
    name: "a.MP4",
    ext: ".mp4",
    width: 640,
    height: 360,
    duration: 2,
  });
  assert.equal(compareAsset("x", { name: "a.mp4", mime: "video/mp4" }, "sh010_v002")?.name, "sh010_v002");
  assert.equal(compareAsset("x", { name: "a.glb", mime: "model/gltf-binary" }), null);
  assert.equal(compareAsset("x", null), null);
});

test("the take beside an item: the newest older one, else the newest, else a neighbour in the list", () => {
  const item = { type: "version", id: 5 };
  const sibs = [
    { id: 9, createdAt: "2026-12-03" },
    { id: 4, createdAt: "2026-11-30" },
    { id: 2, createdAt: "2026-11-20" },
  ];
  assert.deepEqual(defaultPartner(item, sibs, [], "2026-12-01"), { type: "version", id: 4 });
  assert.deepEqual(defaultPartner(item, [{ id: 9, createdAt: "2026-12-03" }], [], "2026-12-01"), { type: "version", id: 9 });
  const list = [{ type: "version", id: 1 }, item, { type: "version", id: 8 }];
  assert.deepEqual(defaultPartner(item, [], list), { type: "version", id: 1 });
  assert.deepEqual(defaultPartner({ type: "version", id: 1 }, [], list), { type: "version", id: 5 });
  assert.equal(defaultPartner(item, [], []), null);
});
