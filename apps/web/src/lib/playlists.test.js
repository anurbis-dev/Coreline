import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isScreenable, itemsOf, listFieldsFor, listUpdate, MAX_LIST_ITEMS, mediaFieldOf, moveChange, parseRef, refsOf, screenHref, stepFrom } from "./playlists.js";

const template = JSON.parse(readFileSync(new URL("../../../../templates/production-schema.json", import.meta.url), "utf8"));
/** The starter template as the client's schema (targets at the top, as GET /api/schema gives them). */
const schema = /** @type {any} */ ({
  version: 1,
  statusLists: {},
  entityTypes: template.entityTypes.map((/** @type {any} */ t) => ({ ...t, fields: t.fields.map((/** @type {any} */ f) => ({ ...f, targets: f.settings?.targets })) })),
});
const V = (/** @type {number[]} */ ...ids) => ids.map((id) => ({ type: "version", id }));

test("versions go into a playlist's list, which plays their media (ADR-0043)", () => {
  const lists = listFieldsFor(schema, "version").map(({ type, field }) => `${type.key}.${field.key}`);
  assert.ok(lists.includes("playlist.versions"), lists.join());
  assert.equal(mediaFieldOf(schema, "version")?.key, "media");
  const versions = schema.entityTypes.find((/** @type {any} */ t) => t.key === "playlist").fields.find((/** @type {any} */ f) => f.key === "versions");
  assert.ok(isScreenable(schema, versions));
  // Lists of people or shots play nothing: their only file or image field is their picture.
  for (const target of ["person", "shot", "asset"]) {
    assert.equal(mediaFieldOf(schema, target), null, target);
    assert.ok(!isScreenable(schema, /** @type {any} */ ({ key: "x", type: "multi_entity", targets: [target] })), target);
  }
});

test("fields switched off, read-only or on types switched off offer no list", () => {
  const s = /** @type {any} */ ({
    entityTypes: [
      { key: "a", enabled: false, fields: [{ key: "l", type: "multi_entity", targets: ["v"] }] },
      { key: "b", fields: [{ key: "l", type: "multi_entity", targets: ["v"], enabled: false }, { key: "m", type: "multi_entity", targets: ["v"], editable: false }, { key: "n", type: "multi_entity", targets: ["v"] }] },
    ],
  });
  assert.deepEqual(listFieldsFor(s, "v").map(({ type, field }) => `${type.key}.${field.key}`), ["b.n"]);
});

test("addresses and references", () => {
  assert.equal(screenHref({ type: "playlist", id: 3 }, "versions"), "/screen/playlist/3/versions");
  assert.equal(screenHref({ type: "playlist", id: 3 }, "versions", { type: "version", id: 9 }), "/screen/playlist/3/versions?at=version%3A9");
  assert.deepEqual(parseRef("version:9"), { type: "version", id: 9 });
  for (const bad of ["", "9", "version:0", "Version:1", "version:-1", null]) assert.equal(parseRef(bad), null, String(bad));
  assert.deepEqual(itemsOf([{ type: "version", id: 1 }, null, { type: "version", id: "2" }, "x"]), V(1));
  assert.deepEqual(itemsOf(null), []);
});

test("previous and next, also from an item removed meanwhile", () => {
  const items = V(1, 2, 3);
  assert.deepEqual(stepFrom(items, V(2)[0] ?? null, 1), V(3)[0]);
  assert.deepEqual(stepFrom(items, V(2)[0] ?? null, -1), V(1)[0]);
  assert.equal(stepFrom(items, V(3)[0] ?? null, 1), null);
  assert.equal(stepFrom(items, V(1)[0] ?? null, -1), null);
  // Item 2 was at index 1 and is gone: next is the item now at 1, previous the one before it.
  const left = V(1, 3);
  assert.deepEqual(stepFrom(left, V(2)[0] ?? null, 1, 1), V(3)[0]);
  assert.deepEqual(stepFrom(left, V(2)[0] ?? null, -1, 1), V(1)[0]);
  assert.equal(stepFrom([], null, 1), null);
});

test("a move names the neighbour it lands before", () => {
  const items = V(1, 2, 3, 4);
  assert.deepEqual(moveChange(items, 0, 2), { move: V(1), before: V(4)[0] });
  assert.deepEqual(moveChange(items, 3, 0), { move: V(4), before: V(1)[0] });
  assert.deepEqual(moveChange(items, 1, 3), { move: V(2), before: null });
  assert.equal(moveChange(items, 2, 2), null);
  assert.equal(moveChange(items, 0, 9), null);
  assert.deepEqual(listUpdate({ type: "playlist", id: 5 }, "versions", { append: V(1) }), { type: "playlist", ids: [5], compute: { versions: { append: V(1) } } });
});

test("records become links, at most a list's worth", () => {
  assert.deepEqual(refsOf("version", [3, 1, 3]), V(3, 1));
  assert.equal(refsOf("version", Array.from({ length: MAX_LIST_ITEMS + 1 }, (_, i) => i + 1)), null);
});

test("the lists offered: the newest changed, or the newest matching a search, in the project (ADR-0113)", async () => {
  const { listChoicesQuery, LIST_CHOICES } = await import("./playlists.js");
  const scoped = /** @type {any} */ ({ key: "playlist", projectScoped: true });
  const studio = /** @type {any} */ ({ key: "cut", projectScoped: false });
  const sort = [{ field: "updated_at", dir: "desc" }];
  const project = { field: "project", op: "is", value: { type: "project", id: 3 } };
  assert.deepEqual(listChoicesQuery(scoped, 3), { type: "playlist", filter: project, sort, limit: LIST_CHOICES });
  assert.deepEqual(listChoicesQuery(scoped, 3, "  dailies 12 "), { type: "playlist", filter: { and: [project, { search: "dailies 12" }] }, sort, limit: LIST_CHOICES });
  assert.deepEqual(listChoicesQuery(studio, 3, "lookdev"), { type: "cut", filter: { search: "lookdev" }, sort, limit: LIST_CHOICES });
  assert.deepEqual(listChoicesQuery(studio, null, "   "), { type: "cut", sort, limit: LIST_CHOICES });
});
