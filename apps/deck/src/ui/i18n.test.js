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
