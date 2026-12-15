import { test } from "node:test";
import assert from "node:assert/strict";
import { dailiesOp, dailiesQuery, sessionDate } from "./dailies.js";

const f = { about: { key: "about" }, author: { key: "author" }, playlist: { key: "playlist" } };
const s = { item: { type: "version", id: 9 }, list: { type: "playlist", id: 1 }, author: { type: "person", id: 5 }, subject: "Dailies · Monday · 2026-12-15" };

test("a session is the local date", () => {
  assert.equal(sessionDate(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("the author's note on an item in this session", () => {
  assert.deepEqual(dailiesQuery(f, s)?.filter.and, [
    { field: "about", op: "is", value: s.item },
    { field: "author", op: "is", value: s.author },
    { field: "subject", op: "is", value: s.subject },
    { field: "reply_to", op: "is_null" },
    { field: "playlist", op: "is", value: s.list },
  ]);
  assert.equal(dailiesQuery({ ...f, playlist: null }, s)?.filter.and.length, 4);
  assert.equal(dailiesQuery({ ...f, about: null }, s), null, "no link to the item");
  assert.equal(dailiesQuery(f, { ...s, author: null }), null, "a user without a person");
});

test("saved as a create, then as updates with the version held", () => {
  assert.deepEqual(dailiesOp(f, { ...s, projectId: 1, body: "softer key", note: null }), {
    op: "create",
    type: "note",
    fields: { project: { type: "project", id: 1 }, subject: s.subject, body: "softer key", status: "open", about: s.item, author: s.author, playlist: s.list },
  });
  assert.deepEqual(dailiesOp(f, { ...s, projectId: 1, body: "x", note: { id: 3, version: 2 } }), { op: "update", type: "note", id: 3, version: 2, fields: { body: "x" } });
});
