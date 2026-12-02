import { test } from "node:test";
import assert from "node:assert/strict";
import { PRESETS, TOKEN_GROUPS, cleanColors, parseState, schemeOf, switchScheme, tokenVar } from "./theme.js";

test("tokens become custom properties", () => {
  assert.equal(tokenVar("bgPrimary"), "--ct-bg-primary");
  assert.equal(tokenVar("pinnedHeaderBg"), "--ct-pinned-header-bg");
});

test("every preset defines every token the studio shows", () => {
  const keys = TOKEN_GROUPS.flatMap((g) => g.tokens.map((x) => x.key)).sort();
  for (const preset of Object.values(PRESETS)) assert.deepEqual(Object.keys(preset.colors).sort(), keys);
});

test("the scheme follows the canvas color", () => {
  assert.equal(schemeOf(PRESETS.dark.colors), "dark");
  assert.equal(schemeOf(PRESETS.light.colors), "light");
  assert.equal(schemeOf(PRESETS.obsidian.colors), "dark");
});

test("stored colors are completed and cleaned", () => {
  const colors = cleanColors({ bgPrimary: "#ffffff", textPrimary: "url(evil)", unknown: "#000000" });
  assert.equal(colors.bgPrimary, "#ffffff");
  assert.equal(colors.textPrimary, PRESETS.dark.colors.textPrimary);
  assert.equal(colors.unknown, undefined);
});

test("a damaged stored value falls back to the default theme", () => {
  assert.equal(parseState("not json").active, "dark");
  assert.equal(parseState(null).colors.bgPrimary, PRESETS.dark.colors.bgPrimary);
  const state = parseState(JSON.stringify({ active: "c1", colors: {}, custom: { c1: { name: "Mine", colors: { accentPrimary: "#112233" } }, bad: {} } }));
  assert.equal(state.custom.c1.colors.accentPrimary, "#112233");
  assert.equal(state.custom.bad, undefined);
});

test("the light/dark switch keeps the colors in use and gives them back", () => {
  const custom = { ...PRESETS.dark.colors, accentPrimary: "#ff0000" };
  const start = { active: "mine", colors: custom, custom: { mine: { name: "Mine", colors: custom } } };
  const light = switchScheme(start);
  assert.equal(light.active, "light");
  assert.deepEqual(light.colors, PRESETS.light.colors);
  assert.deepEqual(light.custom, start.custom);
  const back = switchScheme(light);
  assert.equal(back.active, "mine");
  assert.equal(back.colors.accentPrimary, "#ff0000");
  // The kept theme survives storage.
  assert.equal(parseState(JSON.stringify(light)).other?.colors.accentPrimary, "#ff0000");
});
