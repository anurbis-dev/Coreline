import { test } from "node:test";
import assert from "node:assert/strict";
import type { Schema } from "./schema.ts";
import { parseRecipientPath, recipientPathOptions } from "./recipient-path.ts";

const schema: Schema = {
  person: { key: "person", fields: [{ key: "name", type: "text" }] },
  shot: { key: "shot", fields: [{ key: "code", type: "text" }, { key: "latest", type: "entity", targets: ["version"], computed: true }] },
  asset: { key: "asset", fields: [{ key: "code", type: "text" }] },
  task: {
    key: "task",
    fields: [
      { key: "entity", type: "entity", targets: ["shot", "asset"] },
      { key: "assignees", type: "multi_entity", targets: ["person"] },
      { key: "name", type: "text" },
    ],
  },
  version: { key: "version", fields: [{ key: "entity", type: "entity", targets: ["shot", "asset"] }, { key: "artist", type: "entity", targets: ["person"] }] },
  note: { key: "note", fields: [{ key: "about", type: "entity", targets: ["task", "version"] }, { key: "to", type: "multi_entity", targets: ["person"] }] },
};

test("a plain field is a path without hops", () => {
  const r = parseRecipientPath(schema, "task", "assignees");
  assert.ok(r.ok);
  assert.deepEqual(r.value.hops, []);
  assert.equal(r.value.people.key, "assignees");
});

test("forward and reverse hops", () => {
  const a = parseRecipientPath(schema, "note", "about:task.assignees");
  assert.ok(a.ok);
  assert.deepEqual(a.value.hops.map((h) => [h.dir, h.from, h.field.key, h.to]), [["out", "note", "about", "task"]]);
  const b = parseRecipientPath(schema, "version", "entity:shot.^entity:task.assignees");
  assert.ok(b.ok);
  assert.deepEqual(b.value.hops.map((h) => [h.dir, h.from, h.field.key, h.to]), [["out", "version", "entity", "shot"], ["in", "shot", "entity", "task"]]);
  assert.equal(b.value.owner, "task");
});

test("refusals", () => {
  const bad = (type: string, path: unknown, msg: RegExp) => {
    const r = parseRecipientPath(schema, type, path);
    assert.equal(r.ok, false, String(path));
    if (!r.ok) assert.match(r.error, msg);
  };
  bad("note", "about.assignees", /several types/);
  bad("note", "about:shot.assignees", /cannot link to "shot"/);
  bad("note", "to:person", /no type hint/);
  bad("task", "name", /not a stored link/);
  bad("shot", "latest.artist", /not a stored link/);
  bad("shot", "^entity:task", /must end with a link/);
  bad("shot", "^entity.assignees", /write the type/);
  bad("shot", "^about:note.to", /cannot point at "shot"/);
  bad("shot", "^nope:task.assignees", /unknown field/);
  bad("note", "about:task.entity:shot.^entity:task.entity:shot.^entity:task.assignees", /at most 3/);
  bad("note", "", /expected a path/);
  bad("note", 3, /expected a path/);
  bad("nope", "x", /unknown entity type/);
  bad("note", "a:b:c", /not a path segment/);
});

test("options from a type: forward links with hints, reverse links", () => {
  const opts = recipientPathOptions(schema, "shot").map((o) => `${o.segment}${o.final ? "!" : ""}`);
  assert.deepEqual(opts.sort(), ["^entity:task", "^entity:version"]);
  const task = recipientPathOptions(schema, "task").map((o) => `${o.segment}${o.final ? "!" : ""}`);
  assert.deepEqual(task.sort(), ["^about:note", "assignees!", "entity!", "entity:asset", "entity:shot"]);
  // Every option, followed by a people field, parses.
  for (const o of recipientPathOptions(schema, "version")) if (o.final) assert.ok(parseRecipientPath(schema, "version", o.segment).ok, o.segment);
});
