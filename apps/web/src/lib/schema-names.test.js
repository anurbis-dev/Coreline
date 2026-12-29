import { test } from "node:test";
import assert from "node:assert/strict";
import { changedNames, namesCount, namesFromInputs, namesPatch, newNames } from "./schema-names.js";

test("what the translation inputs save: trimmed names, empty ones left out (ADR-0119)", () => {
  assert.deepEqual(namesFromInputs({ en: "", ru: " Шот " }), { ru: "Шот" });
  assert.deepEqual(newNames("names", { en: " ", ru: "" }), {}, "nothing typed: no names in the request");
  assert.deepEqual(newNames("pluralNames", { ru: "Шоты" }), { pluralNames: { ru: "Шоты" } });
  assert.equal(namesCount({ ru: "Шот", en: "" }), 1);
  assert.equal(namesCount(undefined), 0);
});

test("an edit sends only what changed: new or changed names, null for emptied ones", () => {
  assert.equal(namesPatch({ ru: "Шот" }, { en: "", ru: "Шот" }), null, "untouched: no patch");
  assert.deepEqual(namesPatch({ ru: "Шот" }, { en: "Shot", ru: "Шот" }), { en: "Shot" });
  assert.deepEqual(namesPatch({ ru: "Шот" }, { en: "", ru: "  " }), { ru: null });
  assert.deepEqual(namesPatch(undefined, { en: "", ru: "Кадр" }), { ru: "Кадр" });
  assert.deepEqual(changedNames("names", { ru: "Шот" }, { ru: "Кадр" }), { names: { ru: "Кадр" } });
  assert.deepEqual(changedNames("names", { ru: "Шот" }, { ru: "Шот" }), {});
});
