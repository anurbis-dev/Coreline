import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api.js";
import { deckErrorKey, pickDeck, programsOf } from "./decks.js";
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
    { key: "blender", label: "Blender" },
    { key: "nuke", label: "nuke" },
  ]);
  assert.deepEqual(programsOf({}), []);
  assert.deepEqual(programsOf(null), []);
});

test("failed commands map to messages; unknown Deck codes show the Deck's own message", () => {
  assert.equal(deckErrorKey(new ApiError(409, "deck_offline", "x")), "deck.offline");
  assert.equal(deckErrorKey(new ApiError(502, "deck_gone", "x")), "deck.offline");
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
