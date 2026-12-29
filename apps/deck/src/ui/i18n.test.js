import { test } from "node:test";
import assert from "node:assert/strict";
import { createTranslator, messagesFor } from "./i18n.js";

const catalogs = { en: { a: "A", b: "B {name}" }, ru: { a: "А" } };

test("the first supported system language wins, English fills missing keys (ADR-0115)", () => {
  const t = createTranslator(messagesFor(["ru-RU", "en-US"], catalogs));
  assert.equal(t("a"), "А");
  assert.equal(t("b", { name: "x" }), "B x");
  assert.equal(createTranslator(messagesFor(["en-GB", "ru"], catalogs))("a"), "A");
  assert.equal(createTranslator(messagesFor(["de", "ru_RU"], catalogs))("a"), "А");
  assert.equal(createTranslator(messagesFor([], catalogs))("a"), "A");
});

test("the account language comes before the system's, and none follows the system (ADR-0120)", async () => {
  const { languageFor, preferredLanguages } = await import("./i18n.js");
  assert.equal(languageFor(preferredLanguages("ru", ["en-US"]), catalogs), "ru");
  assert.equal(languageFor(preferredLanguages("en", ["ru-RU"]), catalogs), "en");
  assert.equal(languageFor(preferredLanguages(null, ["ru-RU"]), catalogs), "ru");
  assert.equal(languageFor(preferredLanguages(null, ["en-US", "ru"]), catalogs), "en");
  // A language this Deck has no catalog for falls back to the system's.
  assert.equal(languageFor(preferredLanguages("de", ["ru-RU"]), catalogs), "ru");
  assert.equal(createTranslator(messagesFor(preferredLanguages("ru", ["en-US"]), catalogs))("a"), "А");
});
