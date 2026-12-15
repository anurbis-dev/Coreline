import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compareAsset, nearby, olderQuery, partnerCandidates, SIBLINGS, siblingLink, siblingsQuery } from "./review-compare.js";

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

test("the takes tried beside an item: older ones, then the newest, then the list's neighbours, each once", () => {
  const item = { type: "version", id: 5 };
  const V = (/** @type {number} */ id) => ({ type: "version", id });
  const list = [V(1), item, V(8)];
  assert.deepEqual(partnerCandidates(item, [{ id: 4 }, { id: 2 }], [{ id: 9 }, { id: 4 }], list), [V(4), V(2), V(9), V(1), V(8)]);
  assert.deepEqual(partnerCandidates(V(1), [], [], list), [item]);
  assert.deepEqual(partnerCandidates(item, [], [], []), []);
  const q = olderQuery(schema, { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } }, createdAt: "2026-12-01T10:00:00Z" });
  assert.deepEqual(q?.filter.and.at(-1), { field: "created_at", op: "lt", value: "2026-12-01T10:00:00Z" });
  assert.equal(q?.limit, 3);
  assert.equal(olderQuery(schema, { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } } }), null);
  // With the reviewed field: only takes with a file in it when it can be filtered on, else a dozen takes back.
  const rec = { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } }, createdAt: "2026-12-01T10:00:00Z" };
  const unfiltered = olderQuery(schema, rec, "media");
  assert.equal(unfiltered?.limit, SIBLINGS);
  assert.deepEqual(unfiltered?.filter.and.at(-1), { field: "created_at", op: "lt", value: "2026-12-01T10:00:00Z" });
  const filterable = { ...schema, entityTypes: schema.entityTypes.map((/** @type {any} */ t) => (t.key === "version" ? { ...t, fields: t.fields.map((/** @type {any} */ f) => (f.key === "media" ? { ...f, filterable: true } : f)) } : t)) };
  const withFile = olderQuery(filterable, rec, "media");
  assert.deepEqual(withFile?.filter.and.at(-1), { field: "media", op: "is_not_null" });
  assert.equal(withFile?.limit, 3);
  const unknown = olderQuery(schema, { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } }, createdAt: "2026-12-01T10:00:00Z" }, "nope");
  assert.deepEqual(unknown?.filter.and.at(-1), { field: "created_at", op: "lt", value: "2026-12-01T10:00:00Z" });
});

test("+ Add offers at most a dozen screening items around the one on screen", () => {
  const list = Array.from({ length: 40 }, (_, i) => ({ type: "version", id: i + 1 }));
  assert.deepEqual(nearby({ type: "version", id: 20 }, list).map((x) => x.id), [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
  assert.deepEqual(nearby({ type: "version", id: 1 }, list).map((x) => x.id)[0], 1);
  assert.deepEqual(nearby({ type: "version", id: 40 }, list).map((x) => x.id).at(-1), 40);
  assert.equal(nearby({ type: "version", id: 1 }, list.slice(0, 3)).length, 3);
});
