// The starter production schema in templates/ must always import cleanly into a fresh server.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MetaService } from "./meta.ts";
import { exportSchema, importSchema, planImport, type SchemaDocument } from "./transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const readJson = async (path: string): Promise<SchemaDocument> => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const readTemplate = () => readJson("../../../../templates/production-schema.json");
// The template as it was before ADR-0036, frozen, so a later edit that conflicts with servers set up from it fails here.
const readPreviousTemplate = () => readJson("./fixtures/production-schema-0035.json");

// What ADR-0036 added on top of the frozen previous template.
const ADDED_LISTS = ["playlist_status"];
const ADDED_TYPES = ["playlist", "time_log"];
const ADDED_FIELDS = [
  "project.fps",
  "sequence.status",
  "sequence.tags",
  "asset.parents",
  "shot.head_in",
  "shot.tail_out",
  "shot.cut_order",
  "task.upstream_tasks",
  "task.reviewers",
  "task.tags",
  "version.first_frame",
  "version.last_frame",
  "version.fps",
  "version.version_number",
  "version.tags",
  "note.playlist",
  "note.cc",
  "note.note_type",
  "published_file.review_version",
];

/** Status lists and types by key, fields in order; types are exported in creation order, which differs after an upgrade. */
async function shape(db: TestDb) {
  const schema = await exportSchema(db.pool);
  return { statusLists: schema.statusLists, entityTypes: Object.fromEntries(schema.entityTypes.map((t) => [t.key, t])) };
}

describe("production schema template", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let upgraded: TestDb;
  before(async () => {
    [db, upgraded] = await Promise.all([createTestDb(), createTestDb()]);
    await Promise.all([new MetaService(db.pool).ensureBuiltins(), new MetaService(upgraded.pool).ensureBuiltins()]);
  });
  after(async () => {
    await Promise.all([db.drop(), upgraded.drop()]);
  });

  test("imports into a fresh server and a second import changes nothing", async () => {
    const doc = await readTemplate();
    const plan = await importSchema(db.pool, new MetaService(db.pool), null, doc);
    assert.deepEqual(plan.conflicts, []);
    assert.ok(plan.entityTypes.includes("shot") && plan.entityTypes.includes("task"));
    const again = (await planImport(db.pool, doc)).plan;
    assert.deepEqual(again, { statusLists: [], entityTypes: [], fields: [], conflicts: [] });
    const task = (await new MetaService(db.pool).load()).types.get("task")!;
    assert.equal(task.fields.get("status")!.def.type, "status");
    // ShotGrid-like defaults (ADR-0030).
    assert.equal(task.fields.get("status")!.settings.default, "wtg");
  });

  test("has the review, scheduling and editorial additions of ADR-0036", async () => {
    const schema = await exportSchema(db.pool);
    const type = (key: string) => schema.entityTypes.find((t) => t.key === key)!;
    const field = (t: string, key: string) => type(t).fields.find((f) => f.key === key)!;

    assert.deepEqual(
      schema.statusLists.find((l) => l.key === "playlist_status")!.statuses.map((s) => s.key),
      ["open", "in_progress", "closed"],
    );
    const playlist = type("playlist");
    assert.equal(playlist.projectDefault, undefined, "playlists are on in new projects");
    assert.deepEqual(playlist.thumbnail, [{ field: "thumbnail" }]);
    assert.deepEqual(field("playlist", "versions").settings, { targets: ["version"] });
    assert.deepEqual(field("playlist", "owner").settings, { targets: ["person"], default: { me: true } });
    assert.equal(field("playlist", "status").settings.default, "open");

    const timeLog = type("time_log");
    assert.equal(timeLog.projectDefault, false, "time logs are off in new projects");
    assert.equal(timeLog.searchable, false);
    assert.equal(field("time_log", "duration").type, "duration");
    assert.deepEqual(field("time_log", "date").settings, { default: { today: true } });

    assert.deepEqual(field("task", "upstream_tasks").settings, { targets: ["task"] });
    assert.equal(field("sequence", "status").settings.default, "wtg");
    assert.deepEqual(field("note", "playlist").settings, { targets: ["playlist"] });
    assert.equal(field("note", "note_type").settings.default, undefined, "replies are notes too, so no default");
    assert.deepEqual(field("published_file", "review_version").settings, { targets: ["version"] });
    assert.equal(field("published_file", "review_version").label, "Review version");
    assert.equal(field("version", "first_frame").filterable, true);
    assert.equal(field("version", "last_frame").filterable, true);
    // New fields come after the old ones, as createField places them on an upgraded server.
    assert.deepEqual(type("shot").fields.slice(-3).map((f) => f.key), ["head_in", "tail_out", "cut_order"]);
  });

  test("a server set up from the pre-ADR-0036 template takes the current one without conflicts", async () => {
    const doc = await readTemplate();
    const meta = new MetaService(upgraded.pool);
    const first = await importSchema(upgraded.pool, meta, null, await readPreviousTemplate());
    assert.deepEqual(first.conflicts, []);
    assert.ok(!first.entityTypes.includes("playlist"));

    const plan = await importSchema(upgraded.pool, meta, null, doc);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(plan.statusLists, ADDED_LISTS);
    assert.deepEqual(plan.entityTypes, ADDED_TYPES);
    const newTypeFields = doc.entityTypes.filter((t) => ADDED_TYPES.includes(t.key)).flatMap((t) => t.fields.map((f) => `${t.key}.${f.key}`));
    assert.deepEqual([...plan.fields].sort(), [...ADDED_FIELDS, ...newTypeFields].sort());

    // The upgraded server ends up with the same schema (settings included), in the same field order, as a fresh one.
    assert.deepEqual(await shape(upgraded), await shape(db));
  });
});
