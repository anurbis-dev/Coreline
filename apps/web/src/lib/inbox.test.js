import { test } from "node:test";
import assert from "node:assert/strict";
import { excerpt, firstUnread, inboxPath, step } from "./inbox.js";

test("page addresses", () => {
  assert.equal(inboxPath({ limit: 50 }), "/notifications?limit=50");
  assert.equal(inboxPath({ limit: 50, reason: "mention", unread: true, before: 12 }), "/notifications?limit=50&unread=true&reason=mention&before=12");
});

test("the text a notification brings", () => {
  const fields = [{ key: "subject", type: "text" }, { key: "body", type: "longtext" }];
  assert.equal(excerpt({ body: [null, "Fix the\n arm  pop"] }, fields), "Fix the arm pop");
  assert.equal(excerpt({ subject: ["a", "b"] }, fields), null);
  assert.equal(excerpt(null, fields), null);
  assert.equal(excerpt({ body: [null, "x".repeat(10)] }, fields, 5), "xxxx…");
});

test("keyboard triage", () => {
  assert.equal(step([3, 2, 1], null, "next"), 3);
  assert.equal(step([3, 2, 1], 3, "next"), 2);
  assert.equal(step([3, 2, 1], 1, "next"), 1);
  assert.equal(step([3, 2, 1], 3, "previous"), 3);
  assert.equal(step([], null, "next"), null);
  assert.equal(firstUnread([{ id: 4, read: true }, { id: 3, read: false }]), 3);
  assert.equal(firstUnread([{ id: 4, read: true }]), null);
});
