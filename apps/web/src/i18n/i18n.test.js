import { test } from "node:test";
import assert from "node:assert/strict";
import { createTranslator, pickLanguage } from "./i18n.js";

test("interpolates named parameters and leaves unknown ones", () => {
  const t = createTranslator("en", { hi: "Hello, {name}! {other}" });
  assert.equal(t("hi", { name: "Ann" }), "Hello, Ann! {other}");
});

test("picks plural forms by count", () => {
  const t = createTranslator("en", { n: { one: "{count} project", other: "{count} projects" } });
  assert.equal(t("n", { count: 1 }), "1 project");
  assert.equal(t("n", { count: 0 }), "0 projects");
  assert.equal(t("n", { count: 5 }), "5 projects");
});

test("uses the language's plural rules", () => {
  const t = createTranslator("ru", { n: { one: "{count} проект", few: "{count} проекта", many: "{count} проектов", other: "{count} проекта" } });
  assert.equal(t("n", { count: 21 }), "21 проект");
  assert.equal(t("n", { count: 3 }), "3 проекта");
  assert.equal(t("n", { count: 11 }), "11 проектов");
});

test("falls back to English, then to the key, reporting a missing key once", () => {
  const missing = [];
  const t = createTranslator("de", { a: "A (de)" }, { a: "A", b: "B" }, (k) => missing.push(k));
  assert.equal(t("a"), "A (de)");
  assert.equal(t("b"), "B");
  assert.equal(t("c"), "c");
  assert.equal(t("c"), "c");
  assert.deepEqual(missing, ["c"]);
});

test("picks the first preferred language that has a file", () => {
  assert.equal(pickLanguage(["fr-FR", "en-GB"], ["en", "ru"]), "en");
  assert.equal(pickLanguage(["ru-RU", "en"], ["en", "ru"]), "ru");
  assert.equal(pickLanguage(["ja"], ["en"]), "en");
  assert.equal(pickLanguage([], ["en"]), "en");
});

test("optional lookups give null for unknown keys and report nothing", async () => {
  const { createTranslator } = await import("./i18n.js");
  const missing = [];
  const t = createTranslator("en", { "sight.a": "A {n}", "sight.p": { one: "one", other: "{count} many" } }, {}, (k) => missing.push(k));
  assert.equal(t.optional("sight.a", { n: 1 }), "A 1");
  assert.equal(t.optional("sight.p", { count: 3 }), "3 many");
  assert.equal(t.optional("sight.none"), null);
  assert.deepEqual(missing, []);
});
