import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDelta, diffParts, joinView, keysOf, splitView } from "./client-live.ts";

const home = {
  seq: 9,
  user: { id: 5, name: "Acme" },
  types: { project: { label: "Project" } },
  projects: [
    { id: 1, fields: { name: "Moon" }, shared: [{ type: "playlist", id: 7, fields: { code: "A" }, items: 2, sharedAt: "2026-01-01T00:00:00.000Z", cover: { url: "/api/media/3/thumb?exp=100&sig=abc" } }] },
    { id: 2, fields: { name: "Sun" }, shared: [] },
  ],
};

test("a view cut into parts joins back to the same body without seq", () => {
  for (const [view, body] of [
    ["home", home],
    ["container", { seq: 1, types: {}, container: { type: "playlist", id: 7, fields: {} }, project: null, items: [{ type: "version", id: 3, fields: {} }, { type: "version", id: 4, fields: {} }] }],
    ["feedback", { seq: 1, decision: { current: null }, notes: [{ id: 8, text: "hi" }] }],
    ["feedback", { decision: null, notes: null }],
  ] as const) {
    const { seq: _seq, ...rest } = body as Record<string, unknown>;
    assert.deepEqual(joinView(view, splitView(view, body)), rest);
  }
});

test("only changed parts travel, a fresh URL signature is no change, and the client applies by key", () => {
  const before = splitView("home", home);
  const resigned = structuredClone(home);
  resigned.projects[0]!.shared[0]!.cover.url = "/api/media/3/thumb?exp=200&sig=xyz";
  resigned.projects[1]!.fields = { ...resigned.projects[1]!.fields, updated_at: "2026-02-02T00:00:00Z" } as never;
  assert.equal(diffParts(keysOf(before), splitView("home", resigned)), null, "a new signature or updated_at alone is no change");
  assert.deepEqual(Object.keys(diffParts(keysOf(before), splitView("home", resigned), { exact: true })!.set).sort(), ["project:2", "shared:playlist:7"], "unless the URLs are being renewed");

  const after = structuredClone(home);
  after.projects[0]!.shared = [];
  after.projects[1]!.fields.name = "Sun 2";
  const delta = diffParts(keysOf(before), splitView("home", after))!;
  assert.deepEqual(Object.keys(delta.set), ["project:2"]);
  assert.deepEqual(delta.del, ["shared:playlist:7"]);
  assert.deepEqual(delta.order, ["project:1", "project:2"]);
  const applied = applyDelta(before, delta);
  assert.deepEqual([...applied.changed].sort(), ["project:2", "shared:playlist:7"]);
  const { seq: _seq, ...expected } = after;
  assert.deepEqual(joinView("home", applied.live), expected);
});

test("a reorder sends only the order; a new subscription gets every part", () => {
  const a = splitView("container", { items: [{ id: 1 }, { id: 2 }] });
  const b = splitView("container", { items: [{ id: 2 }, { id: 1 }] });
  assert.deepEqual(diffParts(keysOf(a), b), { set: {}, del: [], order: ["item:2", "item:1"] });
  const first = diffParts(null, a)!;
  assert.deepEqual(Object.keys(first.set).sort(), ["item:1", "item:2", "meta"]);
});
