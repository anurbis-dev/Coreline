import { test } from "node:test";
import assert from "node:assert/strict";
import { dailiesOp, dailiesQuery, pickNote, sessionDate, sessionRange } from "./dailies.js";

const f = { about: { key: "about" }, author: { key: "author" }, playlist: { key: "playlist" } };
const s = { item: { type: "version", id: 9 }, list: { type: "playlist", id: 1 }, author: { type: "person", id: 5 }, subject: "Dailies · Monday · 2026-12-15", session: "2026-12-15" };

test("a session is the local date", () => {
  assert.equal(sessionDate(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("the author's note on an item in this session: by its links and its day, not its subject", () => {
  const { from, to } = sessionRange("2026-12-15");
  assert.equal(new Date(to).getTime() - new Date(from).getTime() >= 23 * 3600e3, true);
  assert.equal(new Date(from).getDate(), 15);
  assert.deepEqual(dailiesQuery(f, s)?.filter.and, [
    { field: "about", op: "is", value: s.item },
    { field: "author", op: "is", value: s.author },
    { field: "reply_to", op: "is_null" },
    { field: "created_at", op: "gte", value: from },
    { field: "created_at", op: "lt", value: to },
    { field: "playlist", op: "is", value: s.list },
  ]);
  // Without a link to the list, the subject tells two lists apart.
  assert.deepEqual(dailiesQuery({ ...f, playlist: null }, s)?.filter.and.at(-1), { field: "subject", op: "is", value: s.subject });
  assert.equal(dailiesQuery({ ...f, about: null }, s), null, "no link to the item");
  assert.equal(dailiesQuery(f, { ...s, author: null }), null, "a user without a person");
});

test("the session's note: this subject first, else the first made", () => {
  const a = { id: 1, fields: { subject: "Dailies · old name · 2026-12-15" } };
  const b = { id: 2, fields: { subject: s.subject } };
  assert.equal(pickNote([a, b], s.subject), b);
  assert.equal(pickNote([a], s.subject), a);
  assert.equal(pickNote([], s.subject), null);
});

test("saved as a create, then as updates with the version held", () => {
  assert.deepEqual(dailiesOp(f, { ...s, projectId: 1, body: "softer key", note: null }), {
    op: "create",
    type: "note",
    fields: { project: { type: "project", id: 1 }, subject: s.subject, body: "softer key", status: "open", about: s.item, author: s.author, playlist: s.list },
  });
  assert.deepEqual(dailiesOp(f, { ...s, projectId: 1, body: "x", note: { id: 3, version: 2 } }), { op: "update", type: "note", id: 3, version: 2, fields: { body: "x" } });
});
