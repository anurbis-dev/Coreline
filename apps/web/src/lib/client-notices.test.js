import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTranslator } from "../i18n/i18n.js";
import { noticeHref, noticeMessage } from "./client-notices.js";

const en = JSON.parse(readFileSync(new URL("../locales/en.json", import.meta.url), "utf8"));
const tr = createTranslator("en", en, en, (key) => assert.fail(`missing ${key}`));
/** @param {any} n */
const noticeText = (types, n) => tr(...noticeMessage(types, n));

const types = {
  playlist: { label: "Playlist", labelPlural: "Playlists", displayField: "code", fields: [] },
  version: { label: "Version", labelPlural: "Versions", displayField: "code", fields: [] },
};

const added = (count) => ({ id: 1, kind: "items_added", count, read: false, container: { type: "playlist", id: 7, fields: { code: "Week 52" } }, itemType: "version", item: null });
const reply = { id: 2, kind: "studio_reply", count: 2, read: false, container: { type: "playlist", id: 7, fields: { code: "Week 52" } }, itemType: "version", item: { type: "version", id: 9, fields: { code: "sh010_v003" } } };

test("a notice reads as one line, grouped per list, in the item type's words", () => {
  assert.equal(noticeText(types, added(3)), "3 new versions in Week 52");
  assert.equal(noticeText(types, added(1)), "1 new version in Week 52");
  assert.equal(noticeText(types, reply), "The studio replied 2 times on sh010_v003");
  assert.equal(noticeText(types, { ...reply, count: 1 }), "The studio replied on sh010_v003");
});

test("a notice leads to the list, or to the item in its list for a reply", () => {
  assert.match(noticeHref(added(3)), /playlist\/7$/);
  assert.match(noticeHref(reply), /playlist\/7\/version\/9|playlist\/7.*9/);
});
