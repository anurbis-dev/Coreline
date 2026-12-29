import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTranslator } from "../i18n/i18n.js";
import { excerpt, firstUnread, inboxMessage, inboxPath, step } from "./inbox.js";

/** A translator for a catalog, failing on a missing key. */
const translator = (/** @type {string} */ language) => {
  const read = (/** @type {string} */ l) => JSON.parse(readFileSync(new URL(`../locales/${l}.json`, import.meta.url), "utf8"));
  return createTranslator(language, read(language), read("en"), (/** @type {string} */ key) => assert.fail(`missing ${key}`));
};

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

test("a notification reads in the reader's language, with the names the server sent (ADR-0122)", () => {
  const en = translator("en");
  const ru = translator("ru");
  const pageType = { label: "Shot", fields: [{ key: "status", label: "Status" }] };
  // The server sends names in the reader's language, only of fields the reader sees.
  const changed = { op: "update", type: "shot", changes: { status: [null, "ip"] }, typeLabel: "Шот", fields: [{ key: "status", label: "Статус" }] };
  assert.equal(ru(...inboxMessage(changed, pageType)), "изменил(а) Статус в");
  assert.equal(en(...inboxMessage({ ...changed, typeLabel: "Shot", fields: [{ key: "status", label: "Status" }] }, pageType)), "changed Status on");
  const created = { op: "create", type: "shot", changes: {}, typeLabel: "Шот", fields: [] };
  assert.equal(ru(...inboxMessage(created, pageType)), "создал(а) запись «Шот»:");
  assert.equal(ru(...inboxMessage({ ...created, op: "update" }, pageType)), "обновил(а) запись «Шот»:");
  // An older server sends no names: the page's schema names them.
  assert.equal(en(...inboxMessage({ op: "update", type: "shot", changes: { status: [null, "ip"] } }, pageType)), "changed Status on");
  assert.equal(en(...inboxMessage({ op: "create", type: "shot", changes: null }, undefined)), "created a shot:");
});
