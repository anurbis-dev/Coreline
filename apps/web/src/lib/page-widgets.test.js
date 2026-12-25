import { test } from "node:test";
import assert from "node:assert/strict";
import { activityTypes, fieldChoices, kindsOf, reviewField, reviewPath, showOf, shownFields, webFieldKeys, webFrame } from "./page-widgets.js";

test("a web page is framed only on an allowed host, never Coreline's own; a missing token is named (ADR-0103 slice 4)", () => {
  const hosts = ["wiki.example.com", "*.grafana.net"];
  const values = { record: { type: "shot", id: 4, fields: { code: "SH 010" } }, project: 2, selection: null };
  assert.deepEqual(webFrame("https://wiki.example.com/s/{record.code}?p={project.id}", values, hosts, "https://coreline.example.com"), {
    kind: "frame",
    url: "https://wiki.example.com/s/SH%20010?p=2",
    host: "wiki.example.com",
  });
  assert.deepEqual(webFrame("https://a.grafana.net/d/1", values, hosts, "https://c.example.com").kind, "frame");
  assert.deepEqual(webFrame("https://other.example.com/", values, hosts, "https://c.example.com"), { kind: "host", url: "https://other.example.com/", host: "other.example.com" });
  assert.deepEqual(webFrame("https://wiki.example.com/{selection.id}", values, hosts, "https://c.example.com"), { kind: "missing", token: "{selection.id}" });
  assert.deepEqual(webFrame("https://wiki.example.com/x", values, hosts, "https://wiki.example.com"), { kind: "self", url: "https://wiki.example.com/x" });
  assert.deepEqual(webFieldKeys("https://a.com/{record.id}/{record.code}/{selection.sequence}/{selection.type}/{project.id}"), { record: ["code"], selection: ["sequence"] });
});

test("a strip's tile opens the file its picture shows, else the first file, else nothing", () => {
  const type = { fields: [{ key: "code", type: "text" }, { key: "movie", type: "file" }, { key: "frames", type: "image" }] };
  assert.equal(reviewField(type, { fields: { movie: { id: 5 }, frames: { id: 9 } } }, 9), "frames");
  assert.equal(reviewField(type, { fields: { movie: { id: 5 }, frames: { id: 9 } } }, null), "movie");
  assert.equal(reviewField(type, { fields: { movie: null, frames: { id: 9 } } }, 3), "frames");
  assert.equal(reviewField(type, { fields: {} }, 3), null);
  assert.equal(reviewPath({ type: "version", id: 7 }, "movie"), "/review/version/7/movie");
});

test("a record's fields widget: the fields this reader has, in the widget's order; choices with built-ins last", () => {
  const type = /** @type {any} */ ({
    fields: [
      { key: "id", label: "Id", type: "number", builtin: true },
      { key: "code", label: "Code", type: "text" },
      { key: "status", label: "Status", type: "status" },
      { key: "old", label: "Old", type: "text", enabled: false },
    ],
  });
  assert.deepEqual(shownFields(type, ["status", "hidden", "code", "old"]).map((f) => f.key), ["status", "code"]);
  assert.deepEqual(shownFields(type, null), []);
  assert.deepEqual(fieldChoices(type).map((f) => f.key), ["code", "status", "id"]);
});

test("an activity widget's kinds and types", () => {
  assert.deepEqual(kindsOf(undefined), ["notes", "statuses", "changes"]);
  assert.deepEqual(kindsOf("changes,notes"), ["notes", "changes"]);
  assert.equal(showOf(["notes", "statuses", "changes"]), undefined);
  assert.equal(showOf([]), undefined);
  assert.equal(showOf(["changes", "notes"]), "notes,changes");
  assert.deepEqual(activityTypes({ body: { types: ["task"] } }, ["shot", "task"]), ["task"]);
  assert.deepEqual(activityTypes({ body: {} }, ["shot", "task"]), ["shot", "task"]);
});
