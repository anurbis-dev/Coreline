import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_SHOWN, NEW_STATUS, NOTE, notesOf, replyOps, topicsFilter } from "./notes.js";

const template = JSON.parse(readFileSync(new URL("../../../../templates/production-schema.json", import.meta.url), "utf8"));

test("the starter schema has every note field and status the screens use", () => {
  const note = template.entityTypes.find((/** @type {any} */ t) => t.key === NOTE.type);
  const keys = note.fields.map((/** @type {any} */ f) => f.key);
  for (const key of Object.values(NOTE).slice(1)) assert.ok(keys.includes(key), key);
  const status = note.fields.find((/** @type {any} */ f) => f.key === NOTE.status);
  const list = template.statusLists.find((/** @type {any} */ l) => l.key === status.settings.statusList);
  const statuses = list.statuses.map((/** @type {any} */ s) => s.key);
  for (const s of [NEW_STATUS, ...DEFAULT_SHOWN, "closed"]) assert.ok(statuses.includes(s), s);
});

test("note fields switched off in the project count as missing (ADR-0031)", () => {
  /** @param {Record<string, boolean>} enabled */
  const schema = (enabled) =>
    /** @type {any} */ ({
      version: 1,
      statusLists: { note_status: { label: "Note status", statuses: [{ key: "open" }] } },
      entityTypes: [
        {
          key: NOTE.type,
          enabled: true,
          fields: ["subject", "body", "author", "about", "status", "reply_to"].map((key) => ({ key, type: key === "status" ? "status" : "text", settings: { statusList: "note_status" }, enabled: enabled[key] ?? true })),
        },
      ],
    });
  const all = notesOf(schema({}));
  assert.deepEqual([all?.author?.key, all?.about?.key], ["author", "about"]);
  const some = notesOf(schema({ author: false, about: false }));
  assert.deepEqual([some?.author, some?.about], [null, null]);
  assert.equal(notesOf(schema({ status: false })), null, "without statuses the generic grid takes over");
});

test("topics are a project's notes that are not replies; no status counts as open", () => {
  const base = [
    { field: "project", op: "is", value: { type: "project", id: 3 } },
    { field: "reply_to", op: "is_null" },
  ];
  assert.deepEqual(topicsFilter(3, ["open"]), {
    and: [...base, { or: [{ field: "status", op: "in", value: ["open"] }, { field: "status", op: "is_null" }] }],
  });
  assert.deepEqual(topicsFilter(3, ["done"]), { and: [...base, { field: "status", op: "in", value: ["done"] }] });
});

test("a reply is created with the topic's status change in one batch", () => {
  const topic = { id: 9, version: 4, fields: { subject: "Grid is slow", status: "done" } };
  const ops = replyOps({ projectId: 3, topic, body: "Still slow on the phone", author: { type: "person", id: 7 }, status: "open" });
  assert.equal(ops.length, 2);
  assert.deepEqual(ops[0].fields.reply_to, { type: "note", id: 9 });
  assert.equal(ops[0].fields.subject, "Re: Grid is slow");
  assert.deepEqual(ops[1], { op: "update", type: "note", id: 9, version: 4, fields: { status: "open" } });
  assert.equal(replyOps({ projectId: 3, topic, body: "ok", author: null, status: "done" }).length, 1);
  assert.equal("author" in replyOps({ projectId: 3, topic, body: "ok", author: null }).at(0).fields, false);
});
