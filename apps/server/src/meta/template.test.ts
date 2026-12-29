// The starter production schema in templates/ must always import cleanly into a fresh server.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MetaService } from "./meta.ts";
import { exportSchema, importSchema, planImport, type SchemaDocument } from "./transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const readJson = async (path: string): Promise<SchemaDocument> => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const readTemplate = () => readJson("../../../../templates/production-schema.json");
// The template as it was at ADR-0044, frozen, so a later edit that conflicts with servers set up from it fails here.
// A later edit lists its additions in ADDED_* and keeps new fields at the end of each type.
const readPreviousTemplate = () => readJson("./fixtures/production-schema-0044.json");
const ADDED_LISTS: string[] = [];
const ADDED_TYPES: string[] = ["task_template", "task_template_item", "booking"]; // ADR-0058, ADR-0064
const ADDED_FIELDS: string[] = ["playlist.client_review", "version.client_status", "note.links", "project.banner", "task.dependency_terms", "task.milestone", "task.pauses", "time_log.cost", "project.budget", "shot.budget", "asset.budget", "note.frame", "note.frame_end", ...["shot", "asset", "task"].flatMap((t) => [`${t}.latest_version_code`, `${t}.latest_version_status`, `${t}.latest_version`])]; // ADR-0123: note frames; ADR-0098: client site flag; ADR-0099: client decision; ADR-0097: latest version link; ADR-0096: latest version query fields; ADR-0088: money fields; ADR-0067: several links per note; ADR-0071: split tasks; ADR-0075: dependency types, milestones; ADR-0078: project banner
// Types switched on in new projects since: an import adds, it does not change an existing type's switch, so an upgraded
// server keeps it off until an administrator turns it on.
const SWITCHED_ON: string[] = ["time_log"]; // ADR-0059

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
    assert.deepEqual(again, { statusLists: [], entityTypes: [], fields: [], conflicts: [], names: [] });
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
    assert.equal(timeLog.projectDefault, undefined, "time logs are on in new projects (ADR-0059)");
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
    assert.deepEqual(type("shot").fields.slice(-7).map((f) => f.key), ["head_in", "tail_out", "cut_order", "budget", "latest_version_code", "latest_version_status", "latest_version"]);
    // Money (ADR-0088): the cost only finance holders see and only the server writes.
    assert.deepEqual(field("time_log", "cost").settings, { currency: "USD", finance: true, readOnly: true });
  });

  test("shots, assets and tasks show their latest version (ADR-0096)", async () => {
    const schema = await new MetaService(db.pool).load();
    for (const [type, via] of [["shot", "entity"], ["asset", "entity"], ["task", "task"]] as const) {
      const fields = schema.types.get(type)!.fields;
      const code = fields.get("latest_version_code")!;
      const status = fields.get("latest_version_status")!;
      assert.equal(code.def.computed, true);
      assert.equal(code.def.type, "text");
      assert.deepEqual(code.settings.query, { type: "version", via, op: "latest", field: "code" });
      // The derived status field takes the version's status list, so pills and filters match the version page.
      assert.equal(status.def.type, "status");
      assert.equal(status.settings.statusList, "version_status");
      // The latest version itself, as a link (ADR-0097).
      const link = fields.get("latest_version")!;
      assert.deepEqual([link.def.computed, link.def.type, link.def.targets], [true, "entity", ["version"]]);
      assert.deepEqual(link.settings.query, { type: "version", via, op: "latest" });
    }
  });

  test("every type, field, choice, status list and status has a Russian name (ADR-0119)", async () => {
    const doc = await readTemplate();
    const missing: string[] = [];
    for (const l of doc.statusLists) {
      if (!l.names?.ru) missing.push(`status list ${l.key}`);
      for (const st of l.statuses) if (!st.names?.ru) missing.push(`status ${l.key}.${st.key}`);
    }
    for (const t of doc.entityTypes) {
      if (!t.names?.ru || !t.pluralNames?.ru) missing.push(`type ${t.key}`);
      for (const f of t.fields) {
        if (!f.names?.ru) missing.push(`field ${t.key}.${f.key}`);
        for (const c of (f.settings.values as Array<{ key: string; names?: { ru?: string } }> | undefined) ?? []) if (!c.names?.ru) missing.push(`choice ${t.key}.${f.key}.${c.key}`);
      }
    }
    assert.deepEqual(missing, []);
    const ru = (await new MetaService(db.pool).load()).types.get("shot")!;
    assert.deepEqual([ru.names, ru.pluralNames], [{ ru: "Шот" }, { ru: "Шоты" }]);
  });

  test("departments are records people link to (ADR-0044)", async () => {
    const schema = await exportSchema(db.pool);
    const department = schema.entityTypes.find((t) => t.key === "department")!;
    assert.equal(department.projectScoped, false);
    assert.deepEqual(department.fields.map((f) => f.key), ["name", "code", "color"]);
    const link = schema.entityTypes.find((t) => t.key === "person")!.fields.find((f) => f.key === "department")!;
    assert.equal(link.type, "entity");
    assert.deepEqual(link.settings, { targets: ["department"] });
  });

  test("a server set up from the ADR-0044 template takes the current one without conflicts", async () => {
    const doc = await readTemplate();
    const meta = new MetaService(upgraded.pool);
    const first = await importSchema(upgraded.pool, meta, null, await readPreviousTemplate());
    assert.deepEqual(first.conflicts, []);

    const plan = await importSchema(upgraded.pool, meta, null, doc);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(plan.statusLists, ADDED_LISTS);
    assert.deepEqual(plan.entityTypes, ADDED_TYPES);
    const newTypeFields = doc.entityTypes.filter((t) => ADDED_TYPES.includes(t.key)).flatMap((t) => t.fields.map((f) => `${t.key}.${f.key}`));
    assert.deepEqual([...plan.fields].sort(), [...ADDED_FIELDS, ...newTypeFields].sort());
    // Russian names (ADR-0119) come to the old items as additions only; the new ones are created with theirs.
    assert.ok(plan.names.includes("type shot") && plan.names.includes("status task_status.wtg") && plan.names.includes("choice task.priority.low"), plan.names.join(", "));

    // The upgraded server ends up with the same schema (settings included), in the same field order, as a fresh one.
    const upgradedShape = await shape(upgraded);
    for (const key of SWITCHED_ON) {
      assert.equal(upgradedShape.entityTypes[key]!.projectDefault, false);
      delete upgradedShape.entityTypes[key]!.projectDefault;
    }
    assert.deepEqual(upgradedShape, await shape(db));
  });
});
