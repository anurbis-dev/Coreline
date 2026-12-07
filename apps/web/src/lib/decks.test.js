import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api.js";
import { deckErrorKey, installedOn, opensRecords, panelNote, pickDeck, programsOf, versionAllowed } from "./decks.js";
import { DECKS_EVENT, realtime } from "./realtime.js";

const deck = (/** @type {string} */ device, /** @type {string} */ since) => ({ device, name: device.toUpperCase(), version: "0.1.0", commands: ["launch", "set_context"], since });

test("the target Deck: the only one, the one this browser remembers, else the oldest", () => {
  const a = deck("aaaa-device", "2026-12-01T10:00:00Z");
  const b = deck("bbbb-device", "2026-12-01T11:00:00Z");
  assert.equal(pickDeck([], "aaaa-device"), null);
  assert.equal(pickDeck([b], "aaaa-device"), b);
  assert.equal(pickDeck([a, b], "bbbb-device"), b);
  assert.equal(pickDeck([a, b], "gone-device"), a);
  assert.equal(pickDeck([a, b], null), a);
});

test("programs come from the project's software configuration", () => {
  assert.deepEqual(programsOf({ software: { blender: { label: "Blender" }, nuke: {} } }), [
    { key: "blender", label: "Blender", versions: [] },
    { key: "nuke", label: "nuke", versions: [] },
  ]);
  assert.deepEqual(programsOf({ software: { blender: { versions: ["4.2", 3] } } })[0]?.versions, ["4.2"]);
  assert.deepEqual(programsOf({}), []);
  assert.deepEqual(programsOf(null), []);
});

test("failed commands map to messages; unknown Deck codes show the Deck's own message", () => {
  assert.equal(deckErrorKey(new ApiError(409, "deck_offline", "x")), "deck.offline");
  assert.equal(deckErrorKey(new ApiError(502, "deck_gone", "x")), "deck.gone");
  assert.equal(deckErrorKey(new ApiError(504, "deck_timeout", "x")), "deck.timeout");
  assert.equal(deckErrorKey(new ApiError(429, "rate_limited", "x")), "deck.busy");
  assert.equal(deckErrorKey(new ApiError(502, "deck_failed", "x", { code: "not_installed" })), "deck.notInstalled");
  assert.equal(deckErrorKey(new ApiError(502, "deck_failed", "disk full", { code: "something_new" })), "deck.failed");
  assert.equal(deckErrorKey(new ApiError(404, "not_found", "x")), null);
  assert.equal(deckErrorKey(new Error("x")), null);
});

test("presence arrives as a list after hello, then as changes by device", () => {
  let events = 0;
  const count = () => events++;
  realtime.addEventListener(DECKS_EVENT, count);
  realtime.receive({ t: "decks", decks: [deck("aaaa-device", "1")] });
  realtime.receive({ t: "decks", upserted: [deck("bbbb-device", "2")] });
  realtime.receive({ t: "decks", upserted: [{ ...deck("aaaa-device", "1"), name: "Renamed" }] });
  assert.deepEqual([...realtime.decks.values()].map((d) => [d.device, d.name]), [["aaaa-device", "Renamed"], ["bbbb-device", "BBBB-DEVICE"]]);
  realtime.receive({ t: "decks", removed: ["aaaa-device"] });
  assert.deepEqual([...realtime.decks.keys()], ["bbbb-device"]);
  // A fresh list replaces whatever was known.
  realtime.receive({ t: "decks", decks: [] });
  assert.equal(realtime.decks.size, 0);
  assert.equal(events, 5);
  realtime.removeEventListener(DECKS_EVENT, count);
});

test("a program is installed on a Deck when an allowed version is (ADR-0052)", () => {
  const blender = { key: "blender", label: "Blender", versions: ["4.2"] };
  const base = deck("aaaa-device", "1");
  assert.equal(installedOn(base, blender), "unknown", "an older Deck does not say");
  assert.equal(installedOn({ ...base, software: [] }, blender), "no");
  assert.equal(installedOn({ ...base, software: [{ key: "blender", versions: ["4.1.0"] }] }, blender), "no", "not an allowed version");
  assert.equal(installedOn({ ...base, software: [{ key: "blender", versions: ["4.1.0", "4.2.3"] }] }, blender), "yes");
  assert.equal(installedOn({ ...base, software: [{ key: "blender", versions: [null] }] }, { ...blender, versions: [] }), "yes");
  assert.equal(installedOn({ ...base, software: [{ key: "blender", versions: [], configured: true }] }, blender), "yes");
  assert.equal(versionAllowed("15.0v2", ["15.0"]), true);
  assert.equal(versionAllowed("4.20", ["4.2"]), false);
  assert.equal(opensRecords(base), false);
  assert.equal(opensRecords({ ...base, features: ["launch_entity"] }), true);
});

test("a saved pipeline configuration is announced to the page", () => {
  /** @type {unknown[]} */
  const seen = [];
  const listen = (/** @type {Event} */ e) => seen.push(/** @type {CustomEvent} */ (e).detail.project);
  realtime.addEventListener("pipeline", listen);
  realtime.receive({ t: "pipeline", project: 4 });
  realtime.receive({ t: "pipeline", project: null });
  realtime.removeEventListener("pipeline", listen);
  assert.deepEqual(seen, [4, null]);
});

test("the panel a launch waited for: late and failed warn, manual hints, installed adds nothing", () => {
  assert.equal(panelNote(undefined), null);
  assert.equal(panelNote({ status: "installed", version: "1.0.0", message: null }), null);
  assert.equal(panelNote({ status: "unsupported", version: null, message: null }), null);
  assert.deepEqual(panelNote({ status: "timeout", version: null, message: "still installing" }), { key: "deck.panelLate", message: "still installing", warn: true });
  assert.deepEqual(panelNote({ status: "failed", version: null, message: "UPIA exited 1" }), { key: "deck.panelFailed", message: "UPIA exited 1", warn: true });
  assert.deepEqual(panelNote({ status: "manual", version: null, message: null }), { key: "deck.panelManual", message: "", warn: false });
});
