import { test } from "node:test";
import assert from "node:assert/strict";
import { sameSources, thumbnailCandidates, uploadField } from "./thumbnails.js";

/** @param {string} key @param {string} type @param {Record<string, unknown>} [extra] */
const field = (key, type, extra = {}) => ({ key, label: key[0]?.toUpperCase() + key.slice(1), type, required: false, filterable: false, unique: false, builtin: false, description: "", ...extra });
/** @param {string} key @param {any[]} fields @param {any[]} [thumbnailSources] */
const type = (key, fields, thumbnailSources = []) => ({ key, label: key, labelPlural: key, projectScoped: true, description: "", core: false, projectDefault: true, searchable: true, displayField: null, fields, thumbnailSources });

const shot = type("shot", [field("project", "entity", { builtin: true, targets: ["project"] }), field("thumbnail", "image"), field("code", "text")], [{ field: "thumbnail" }]);
const task = type("task", [field("entity", "entity", { targets: ["shot", "asset"] }), field("thumbnail", "image")]);
const asset = type("asset", [field("poster", "file")]);
const version = type("version", [field("entity", "entity", { targets: ["shot"] }), field("task", "entity", { targets: ["task"] }), field("media", "file"), field("notes", "multi_entity", { targets: ["shot"] })]);
const schema = { version: 1, entityTypes: [shot, task, asset, version], statusLists: {} };

test("candidates: own file fields, file fields one link up, and the newest linking record's files", () => {
  assert.deepEqual(
    thumbnailCandidates(schema, task).map((c) => c.source),
    [{ field: "thumbnail" }, { link: "entity" }, { path: "entity:shot.thumbnail" }, { path: "entity:asset.poster" }, { latest: { type: "version", via: "task", field: "media" } }],
  );
  // Built-in links (project) are not offered; list links count for "latest".
  assert.deepEqual(
    thumbnailCandidates(schema, shot).map((c) => c.source),
    [
      { field: "thumbnail" },
      { latest: { type: "task", via: "entity", field: "thumbnail" } },
      { latest: { type: "version", via: "entity", field: "media" } },
      { latest: { type: "version", via: "notes", field: "media" } },
    ],
  );
  assert.deepEqual(thumbnailCandidates(schema, task)[3]?.parts, ["Entity", "asset", "Poster"]);
});

test("pictures are uploaded into the first own-field source the reader sees", () => {
  assert.equal(uploadField(shot)?.key, "thumbnail");
  assert.equal(uploadField(type("x", [field("media", "file")], [{ path: "entity.thumbnail" }, { field: "media" }]))?.key, "media");
  assert.equal(uploadField(type("x", [field("code", "text")], [{ field: "hidden" }])), null);
  assert.equal(uploadField(task), null, "no sources, no upload");
  assert.equal(uploadField(type("x", [{ ...field("media", "file"), editable: false }], [{ field: "media" }])), null, "the role may not change it");
  assert.equal(uploadField(type("x", [{ ...field("media", "file"), enabled: false }], [{ field: "media" }])), null, "the project switched it off");
});

test("source lists compare in order, ignoring a latest source's filter", () => {
  const latest = { latest: { type: "version", via: "entity", field: "media" } };
  assert.equal(sameSources([{ field: "a" }, latest], [{ field: "a" }, { latest: { ...latest.latest, filter: { field: "x", op: "is_null" } } }]), true);
  assert.equal(sameSources([{ field: "a" }, latest], [latest, { field: "a" }]), false);
  assert.equal(sameSources([{ field: "a" }], [{ field: "a" }, latest]), false);
  assert.equal(sameSources([{ path: "a.b" }], [{ field: "a" }]), false);
  assert.equal(sameSources([{ link: "entity" }], [{ link: "entity" }]), true);
});
