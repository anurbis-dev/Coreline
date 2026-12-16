import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_SHOWN, NEW_STATUS, NOTE, noteAnchor, noteParam, notesOf, replyOps, reviewHref, topicsFilter } from "./notes.js";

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
  // The composer's values go with the reply; the reply's own keys win.
  const withFiles = replyOps({ projectId: 3, topic, body: "see frame", author: null, fields: { attachment: { id: 4 }, to: [{ type: "person", id: 2 }], reply_to: null } }).at(0).fields;
  assert.deepEqual([withFiles.attachment, withFiles.to, withFiles.reply_to], [{ id: 4 }, [{ type: "person", id: 2 }], { type: "note", id: topic.id }]);
});

test("a record page hangs notes on `about`, or on the one other note link to its type (note.playlist)", () => {
  const fields = (/** @type {Record<string, string[]>} */ links, /** @type {Record<string, boolean>} */ enabled = {}) =>
    /** @type {any} */ ({
      version: 1,
      statusLists: { note_status: { label: "Note status", statuses: [{ key: "open" }] } },
      entityTypes: [
        {
          key: NOTE.type,
          enabled: true,
          fields: [
            ...["subject", "body", "status"].map((key) => ({ key, type: key === "status" ? "status" : "text", settings: { statusList: "note_status" } })),
            ...Object.entries(links).map(([key, targets]) => ({ key, type: key === "cc" ? "multi_entity" : "entity", targets, enabled: enabled[key] ?? true })),
          ],
        },
      ],
    });
  const starter = { about: ["shot", "version"], author: ["person"], reply_to: ["note"], playlist: ["playlist"], cc: ["person"] };
  const notes = /** @type {any} */ (notesOf(fields(starter)));
  assert.deepEqual(["shot", "version", "playlist", "person", "note", "project"].map((k) => noteAnchor(notes, k)?.key ?? null), ["about", "about", "playlist", null, null, null]);
  const off = /** @type {any} */ (notesOf(fields(starter, { playlist: false })));
  assert.equal(noteAnchor(off, "playlist"), null, "a field the project switched off does not count");
  const two = /** @type {any} */ (notesOf(fields({ ...starter, other: ["playlist"] })));
  assert.equal(noteAnchor(two, "playlist"), null, "two candidates: no guess, only the linked tabs");
});

test("Open in review addresses the note, or the reply a reply note mirrors (ADR-0042)", () => {
  const src = { type: "version", id: 7, field: "media", row: "00000000000000A1", reply: null };
  assert.equal(reviewHref(src), "/review/version/7/media?note=00000000000000a1");
  assert.equal(reviewHref({ ...src, reply: "00000000000000b2" }), "/review/version/7/media?note=00000000000000b2");
  assert.equal(reviewHref({ type: "version", id: 7, field: "media" }), "/review/version/7/media");
  assert.equal(reviewHref({ ...src, row: "not-an-id" }), "/review/version/7/media", "only FORMAT.md ids go in the address");
  assert.equal(noteParam("?note=00000000000000A1"), "00000000000000a1");
  assert.equal(noteParam("?note=x"), null);
  assert.equal(noteParam(""), null);
});
