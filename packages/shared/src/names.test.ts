import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptedLanguage, allNames, cleanNames, mergeNames, missingNames, nameIn, namesPatchProblem, namesProblem, readerLanguage } from "./names.ts";

test("a translation, else the primary name", () => {
  assert.equal(nameIn("Shot", { ru: "Шот" }, "ru"), "Шот");
  assert.equal(nameIn("Shot", { ru: "Шот" }, "en"), "Shot");
  assert.equal(nameIn("Шот", { en: "Shot" }, "en"), "Shot");
  assert.equal(nameIn("Shot", undefined, "ru"), "Shot");
  assert.equal(nameIn("Shot", { ru: "Шот" }, null), "Shot");
  assert.deepEqual(allNames("Shot", { ru: "Шот" }), ["Shot", "Шот"]);
});

test("maps hold UI languages with non-empty names", () => {
  assert.equal(namesProblem(undefined), null);
  assert.equal(namesProblem({ ru: "Шот" }), null);
  assert.match(namesProblem({ de: "Aufnahme" }) ?? "", /not a language/);
  assert.match(namesProblem({ ru: " " }) ?? "", /non-empty/);
  assert.match(namesProblem({ ru: "x".repeat(201) }) ?? "", /longer/);
  assert.match(namesProblem(["ru"]) ?? "", /object/);
  assert.deepEqual(cleanNames({ ru: " Шот ", en: "Shot" }), { en: "Shot", ru: "Шот" });
});

test("a patch merges: strings set, null or empty removes, the rest stays", () => {
  assert.equal(namesPatchProblem({ ru: null, en: "" }), null);
  assert.match(namesPatchProblem({ de: null }) ?? "", /not a language/);
  assert.deepEqual(mergeNames({ ru: "Шот", en: "Shot" }, { ru: null }), { en: "Shot" });
  assert.deepEqual(mergeNames({ en: "Shot" }, { ru: "Шот" }), { en: "Shot", ru: "Шот" });
  assert.deepEqual(mergeNames(undefined, { ru: "" }), {});
});

test("an import adds only languages that are missing", () => {
  assert.deepEqual(missingNames({ ru: "Кадр" }, { ru: "Шот", en: "Shot" }), { en: "Shot" });
  assert.deepEqual(missingNames(undefined, { ru: "Шот" }), { ru: "Шот" });
  assert.deepEqual(missingNames({ ru: "Шот" }, undefined), {});
});

test("the reader's language: account, then Accept-Language, then English", () => {
  assert.equal(readerLanguage("ru", "en-US"), "ru");
  assert.equal(readerLanguage(null, "ru-RU,ru;q=0.9,en;q=0.8"), "ru");
  assert.equal(readerLanguage(null, "de-DE, en-GB;q=0.7"), "en");
  assert.equal(readerLanguage(null, "en;q=0.5, ru;q=0.9"), "ru");
  assert.equal(readerLanguage(null, "ru;q=0, en"), "en");
  assert.equal(readerLanguage(null, "*"), "en");
  assert.equal(readerLanguage(null, undefined), "en");
  assert.equal(acceptedLanguage("de"), null);
});
