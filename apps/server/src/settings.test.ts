import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadSettings, SettingsError, updateSettings } from "./settings.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "./db/testing.ts";

describe("server settings", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  before(async () => {
    db = await createTestDb();
  });
  after(() => db.drop());

  test("defaults, validated changes with a journal event, and reset", async () => {
    assert.equal((await loadSettings(db.pool))["media.originals"], "keep");
    await assert.rejects(updateSettings(db.pool, null, { "media.originals": "burn" }), SettingsError);
    await assert.rejects(updateSettings(db.pool, null, { "uploads.maxFileSize": 0 }), SettingsError);
    await assert.rejects(updateSettings(db.pool, null, { "no.such": 1 }), SettingsError);
    await assert.rejects(updateSettings(db.pool, null, {}), SettingsError);

    const s = await updateSettings(db.pool, null, { "media.originals": "delete", "uploads.maxActivePerUser": 3 });
    assert.equal(s["media.originals"], "delete");
    assert.equal(s["uploads.maxActivePerUser"], 3);
    const ev = (await db.pool.query("SELECT entity_type, op, changes FROM events ORDER BY seq DESC LIMIT 1")).rows[0];
    assert.deepEqual(ev, { entity_type: "_settings", op: "update", changes: { "media.originals": ["keep", "delete"], "uploads.maxActivePerUser": [20, 3] } });

    // Saving the same value again writes no event.
    const count = async () => Number((await db.pool.query("SELECT count(*) AS n FROM events")).rows[0].n);
    const before = await count();
    await updateSettings(db.pool, null, { "media.originals": "delete" });
    assert.equal(await count(), before);

    // The project bar (ADR-0045): distinct type keys under "tabs", nothing else.
    assert.deepEqual((await loadSettings(db.pool))["ui.projectNav"], { tabs: [] });
    for (const bad of [{ tabs: ["shot", "shot"] }, { tabs: ["Shot"] }, { tabs: "shot" }, { tabs: [], more: [] }, ["shot"]]) {
      await assert.rejects(updateSettings(db.pool, null, { "ui.projectNav": bad }), SettingsError, JSON.stringify(bad));
    }
    assert.deepEqual((await updateSettings(db.pool, null, { "ui.projectNav": { tabs: ["shot", "task"] } }))["ui.projectNav"], { tabs: ["shot", "task"] });

    // Default filter sections (ADR-0048): field paths with an optional bucket, per type key.
    for (const bad of [{ task: "status" }, { Task: [] }, { task: [{ field: "Status" }] }, { task: [{ field: "status" }, { field: "status" }] }, { task: [{ field: "due", bucket: "fortnight" }] }, { task: [{ field: "bid", bucket: { width: 0 } }] }, { task: [{ field: "x", extra: 1 }] }, []]) {
      await assert.rejects(updateSettings(db.pool, null, { "ui.filterSections": bad }), SettingsError, JSON.stringify(bad));
    }
    const sections = { task: [{ field: "status" }, { field: "entity:shot.sequence.code" }, { field: "due", bucket: "week" }, { field: "bid", bucket: { width: 5 } }] };
    assert.deepEqual((await updateSettings(db.pool, null, { "ui.filterSections": sections }))["ui.filterSections"], sections);

    // Media processing (ADR-0072): sizes and presets from their lists, numbers in range; journaled like the rest.
    const media = await loadSettings(db.pool);
    assert.deepEqual(
      [media["media.videoSize"], media["media.videoQuality"], media["media.videoPreset"], media["media.videoMaxBitrate"], media["media.videoKeyframeSeconds"], media["media.audioBitrate"]],
      ["1080p", 20, "faster", 0, 1, 128],
    );
    for (const bad of [{ "media.videoSize": "8k" }, { "media.videoSize": 1080 }, { "media.videoPreset": "placebo" }, { "media.videoQuality": 51 }, { "media.filmstripFrames": 0 }, { "media.filmstripTileWidth": 1000 }]) {
      await assert.rejects(updateSettings(db.pool, null, bad), SettingsError, JSON.stringify(bad));
    }
    await updateSettings(db.pool, null, { "media.videoSize": "2160p", "media.videoQuality": 18 });
    const mediaEvent = (await db.pool.query("SELECT changes FROM events ORDER BY seq DESC LIMIT 1")).rows[0];
    assert.deepEqual(mediaEvent.changes, { "media.videoSize": ["1080p", "2160p"], "media.videoQuality": [20, 18] });
    await updateSettings(db.pool, null, { "media.videoSize": null, "media.videoQuality": null });

    const reset = await updateSettings(db.pool, null, { "media.originals": null });
    assert.equal(reset["media.originals"], "keep");
    assert.equal((await db.pool.query("SELECT count(*) AS n FROM settings WHERE key = 'media.originals'")).rows[0].n, 0);
  });
});
