// The app's language choice (ADR-0115): the stored choice wins over the browser's, a change from the server reloads
// once, and a browser that cannot keep the choice never reloads in a loop.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** @type {Map<string, string>} */
const stored = new Map();
let refuse = false;
let reloads = 0;
const g = /** @type {any} */ (globalThis);
g.localStorage = {
  getItem: (/** @type {string} */ k) => stored.get(k) ?? null,
  setItem: (/** @type {string} */ k, /** @type {string} */ v) => {
    if (!refuse) stored.set(k, v);
  },
};
Object.defineProperty(globalThis, "navigator", { value: { languages: ["en-GB", "en"], language: "en-GB" }, configurable: true });
g.location = { reload: () => reloads++ };
g.document = { documentElement: { lang: "" } };
g.fetch = async (/** @type {URL} */ url) => ({ ok: true, json: async () => JSON.parse(readFileSync(url, "utf8")) });

const i18n = await import("./index.js");

test("without a choice the browser's language is used, with its regional formats", async () => {
  await i18n.initI18n();
  assert.equal(i18n.currentLanguage(), "en");
  assert.equal(i18n.locale(), "en-GB");
  assert.equal(i18n.chosenLanguage(), null);
  assert.equal(g.document.documentElement.lang, "en");
});

test("a choice from the server that changes the language reloads once", () => {
  assert.equal(i18n.adoptLanguage("ru"), true);
  assert.equal(reloads, 1);
  assert.equal(i18n.chosenLanguage(), "ru");
  // The same answer again (the page after the reload asks the server too) does nothing.
  assert.equal(i18n.adoptLanguage("ru"), false);
  assert.equal(reloads, 1);
});

test("the stored choice draws the next page in that language, with Russian formats", async () => {
  await i18n.initI18n();
  assert.equal(i18n.currentLanguage(), "ru");
  assert.equal(i18n.locale(), "ru");
  assert.equal(i18n.t("nav.signOut"), "Выйти");
  assert.equal(i18n.t("summary.total", { count: 22 }), "22 записи");
  assert.equal(g.document.documentElement.lang, "ru");
});

test("going back to the browser's language reloads; an unknown language counts as none", () => {
  assert.equal(i18n.adoptLanguage(null), true);
  assert.equal(reloads, 2);
  assert.equal(i18n.adoptLanguage("xx"), false);
  assert.equal(reloads, 2);
});

test("a browser that refuses storage never reloads", () => {
  refuse = true;
  assert.equal(i18n.adoptLanguage("ru"), false);
  assert.equal(reloads, 2);
  refuse = false;
});
