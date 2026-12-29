// Notes on frames in the version compare (ADR-0123): each layer's notes become compare.js host marks on that
// layer's lane in clip seconds, ranges as t..tEnd, Sight's own note frames left out, and the views follow the layers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { CompareNoteMarks, hostMarksOf, sightNoteFrames } from "./compare-note-marks.js";

const roles = { type: "note", frame: "frame", frameEnd: "frame_end", startFrame: { version: "first_frame" } };
const tick = () => new Promise((r) => setTimeout(r, 0));

test("sightNoteFrames: the source frames of Sight's live notes", () => {
  const rows = [
    { kind: "note", data: { ctx: { t: 1.5 } } },
    { kind: "note", data: { ctx: { t: 2 } }, deleted_at: 5 },
    { kind: "stroke", data: { ctx: { t: 3 } } },
    { kind: "note", data: {} },
  ];
  assert.deepEqual([...sightNoteFrames(rows, { start: 1001, fps: 24 })], [1037]);
});

test("hostMarksOf: clip-local seconds per lane, ranges, out-of-clip and Sight-marked notes left out", () => {
  const notes = [
    { id: 1, frame: 1025, end: null, text: "Flicker" },
    { id: 2, frame: 1049, end: 1073, text: "Pop" },
    { id: 3, frame: 1037, end: null, text: "Mirrored" },
    { id: 4, frame: 900, end: null, text: "Before the clip" },
    { id: 5, frame: 990, end: 1013, text: "Starts before the clip" },
    { id: 6, frame: 5000, end: null, text: "After the clip" },
  ];
  const marks = hostMarksOf([
    { aid: "version/9/media", clock: { start: 1001, fps: 24 }, duration: 10, notes, sightFrames: new Set([1037]) },
    { aid: "version/8/media", clock: { start: 0, fps: 0 }, duration: 10, notes, sightFrames: new Set() },
  ]);
  assert.deepEqual(
    marks.map((m) => [m.id, m.lane, m.t, m.tEnd]),
    [
      [5, "version/9/media", 0, 0.5],
      [1, "version/9/media", 1, undefined],
      [2, "version/9/media", 2, 3],
    ],
  );
  assert.ok(marks.every((m) => typeof m.label === "string" && m.label.length > 0 && m.fps === 24));
});

test("CompareNoteMarks follows the layers with one live view each and clears the marks on destroy", async () => {
  /** @type {any[][]} */
  const sent = [];
  /** @type {Map<string, (msg: any) => void>} */
  const pushes = new Map();
  /** @type {string[]} */
  const stopped = [];
  /** @type {any[]} */
  const queries = [];
  const notes = {
    9: [{ id: 11, fields: { frame: 1025, frame_end: null, body: "On nine" } }],
    8: [{ id: 21, fields: { frame: 12, frame_end: 24, body: "On eight" } }],
  };
  const api = async (/** @type {string} */ _m, /** @type {string} */ _p, /** @type {any} */ body) => {
    queries.push(body);
    if (body.type === "version") return { records: body.filter.value.map((/** @type {number} */ id) => ({ id, fields: { first_frame: id === 8 ? 0 : 1001 } })) };
    return { records: Object.values(notes).flat().filter((r) => body.filter.value.includes(r.id)) };
  };
  const subscribe = (/** @type {any} */ spec, /** @type {any} */ on) => {
    const key = `${spec.filter.and[0].value.type}/${spec.filter.and[0].value.id}`;
    pushes.set(key, on);
    return () => stopped.push(key);
  };
  const files = { "version/9/media": { fps: 24, duration: 10 }, "version/8/media": { fps: 24, duration: 10 } };
  const cnm = new CompareNoteMarks({
    setHostMarks: (m) => sent.push(m),
    roles,
    body: "body",
    anchorOf: (type) => (type === "version" ? "about" : null),
    fileOf: (aid) => /** @type {any} */ (files)[aid] ?? null,
    rowsOf: () => [],
    records: new Map([["version/9", { type: "version", id: 9, fields: { first_frame: 1001 } }]]),
    api: /** @type {any} */ (api),
    deps: { subscribe: /** @type {any} */ (subscribe) },
  });
  cnm.sync(["version/9/media", "shot/3/media", "bad id"]);
  await tick();
  // The reviewed record's first frame is known: no record read; a type with no note link gets no view.
  assert.deepEqual([...pushes.keys()], ["version/9"]);
  assert.ok(!queries.some((q) => q.type === "version"));
  /** @type {any} */ (pushes.get("version/9"))({ t: "view", ids: [11] });
  await tick();
  assert.deepEqual(sent.at(-1).map((/** @type {any} */ m) => [m.id, m.lane, m.t]), [[11, "version/9/media", 1]]);
  // A layer added: its record is read for its first frame, then its notes are marked on its own lane.
  cnm.sync(["version/9/media", "version/8/media"]);
  await tick();
  assert.deepEqual(queries.find((q) => q.type === "version"), { type: "version", filter: { field: "id", op: "in", value: [8] }, limit: 1 });
  /** @type {any} */ (pushes.get("version/8"))({ t: "view", ids: [21] });
  await tick();
  assert.deepEqual(sent.at(-1).map((/** @type {any} */ m) => [m.id, m.lane, m.t, m.tEnd]), [[21, "version/8/media", 0.5, 1], [11, "version/9/media", 1, undefined]]);
  // A delta moves a note; a removed layer's view ends.
  /** @type {any} */ (pushes.get("version/9"))({ t: "delta", changes: [{ op: "update", id: 11, record: { id: 11, fields: { frame: 1049, body: "Moved" } } }] });
  await tick();
  assert.deepEqual(sent.at(-1).map((/** @type {any} */ m) => [m.id, m.t]), [[21, 0.5], [11, 2]]);
  cnm.sync(["version/8/media"]);
  await tick();
  assert.deepEqual(stopped, ["version/9"]);
  assert.deepEqual(sent.at(-1).map((/** @type {any} */ m) => m.id), [21]);
  cnm.destroy();
  assert.deepEqual(stopped, ["version/9", "version/8"]);
  assert.deepEqual(sent.at(-1), []);
  // Nothing more after destroy.
  const n = sent.length;
  cnm.sync(["version/9/media"]);
  await tick();
  assert.equal(sent.length, n);
});
