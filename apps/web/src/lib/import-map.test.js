import { test } from "node:test";
import assert from "node:assert/strict";
import { autoMap, csvTable, defaultMatch, importableFields, isEdl, samples } from "./import-map.js";

/** @param {Partial<import("./schema.js").Field> & { key: string }} f */
const field = (f) => /** @type {import("./schema.js").Field} */ ({ label: f.key, type: "text", required: false, filterable: true, unique: false, builtin: false, description: "", ...f });
const shot = /** @type {import("./schema.js").EntityType} */ ({
  key: "shot",
  displayField: "code",
  fields: [
    field({ key: "id", builtin: true }),
    field({ key: "code", label: "Shot code" }),
    field({ key: "cut_in", label: "Cut In", type: "number" }),
    field({ key: "status", label: "Status", type: "status" }),
    field({ key: "thumbnail", type: "image" }),
    field({ key: "budget", enabled: false }),
  ],
});

test("importable fields: no built-in, file, or switched-off fields", () => {
  assert.deepEqual(importableFields(shot).map((f) => f.key), ["code", "cut_in", "status"]);
});

test("columns find their fields by key or label, each once; an EDL's name is the display field", () => {
  assert.deepEqual(autoMap(["Shot Code", "cut in", "STATUS", "status", "Thumbnail", "", "Notes"], shot), ["code", "cut_in", "status", null, null, null, null]);
  assert.deepEqual(autoMap(["order", "name", "cut_in"], shot, true), [null, "code", "cut_in"]);
  assert.equal(defaultMatch(["code", null], shot), "code");
  // A key beats an earlier field's label.
  const named = { ...shot, fields: [field({ key: "name", label: "Code" }), ...shot.fields] };
  assert.deepEqual(autoMap(["code", "Code"], named), ["code", "name"]);
  assert.equal(defaultMatch([null, "cut_in"], shot), "");
});

test("a CSV table, samples, EDL files by name", () => {
  const table = csvTable([[" Code ", "Cut"], ["sh010", "1001"], ["", ""], ["sh020", ""], ["", " "]]);
  assert.deepEqual(table, { header: ["Code", "Cut"], rows: [["sh010", "1001"], ["", ""], ["sh020", ""]] });
  assert.deepEqual(samples(table, 0), ["sh010", "sh020"]);
  assert.deepEqual(samples(table, 1, 1), ["1001"]);
  assert.deepEqual(csvTable([]), { header: [], rows: [] });
  assert.equal(isEdl("cut_v3.EDL"), true);
  assert.equal(isEdl("shots.csv"), false);
});
