// A note's frame and frame range (ADR-0123): source frames, timecode, ranges and timeline marks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { frameLabel, frameOfTime, groupMarks, layoutMarks, loadFrameRoles, noteFrame, orderRange, previewText, resetFrameRoles, startFrameOf, timeOfFrame } from "./note-frames.js";

const roles = { type: "note", frame: "frame", frameEnd: "frame_end", startFrame: { version: "first_frame" } };

test("source frames: the record's first frame plus Sight's media frame, and back to a time", () => {
  assert.equal(startFrameOf(roles, { type: "version", fields: { first_frame: 1001 } }), 1001);
  assert.equal(startFrameOf(roles, { type: "version", fields: { first_frame: null } }), 0);
  assert.equal(startFrameOf(roles, { type: "shot", fields: { first_frame: 1001 } }), 0, "only the field the roles name for the type");
  assert.equal(startFrameOf(null, { type: "version", fields: { first_frame: 1001 } }), 0);
  const clock = { start: 1001, fps: 24 };
  assert.equal(frameOfTime(0.5, clock), 1013);
  assert.equal(frameOfTime(-1, clock), null);
  assert.equal(frameOfTime(1, { start: 0, fps: 0 }), null);
  assert.equal(timeOfFrame(1013, clock), 0.5);
  assert.equal(timeOfFrame(900, clock), 0, "never before the clip");
});

test("ranges keep their order; labels show the span and the timecode", () => {
  assert.deepEqual(orderRange(10, null), { frame: 10, end: null });
  assert.deepEqual(orderRange(10, 10), { frame: 10, end: null });
  assert.deepEqual(orderRange(20, 10), { frame: 10, end: 20 });
  assert.deepEqual(orderRange(null, 7), { frame: 7, end: null });
  assert.equal(frameLabel(1012, null, 24), "1012 · 00:00:42:04");
  assert.equal(frameLabel(1012, 1030, 24), "1012–1030 · 00:00:42:04");
  assert.equal(frameLabel(12, null, 0), "12");
  assert.deepEqual(noteFrame(roles, { fields: { frame: 30, frame_end: 12 } }), { frame: 12, end: 30 });
  assert.equal(noteFrame(roles, { fields: { frame: null, frame_end: 12 } }), null);
  assert.equal(noteFrame({ ...roles, frame: null }, { fields: { frame: 3 } }), null);
  assert.equal(previewText("  Too\n dark   here "), "Too dark here");
  assert.equal(previewText("x".repeat(100), 10), `${"x".repeat(9)}…`);
});

test("timeline marks: placed by time, ranges as bands, outside and already-marked frames left out", () => {
  const clock = { start: 1000, fps: 10 };
  const notes = [
    { id: 3, frame: 1050, end: null, text: "middle" },
    { id: 1, frame: 1000, end: 1020, text: "range" },
    { id: 2, frame: 1200, end: null, text: "after the clip" },
    { id: 4, frame: 1070, end: null, text: "Sight's own" },
    { id: 5, frame: 990, end: 1010, text: "starts before" },
  ];
  const marks = layoutMarks(notes, clock, 10, (f) => f === 1070);
  assert.deepEqual(
    marks.map((m) => [m.id, m.left, m.width]),
    [
      [5, 0, 10],
      [1, 0, 20],
      [3, 50, 0],
    ],
  );
  assert.deepEqual(layoutMarks(notes, clock, 0), [], "no marks before the clip's length is known");
});

test("the roles are read once per page, and again after a failure", async () => {
  resetFrameRoles();
  let calls = 0;
  const fail = async () => {
    calls++;
    throw new Error("offline");
  };
  assert.equal(await loadFrameRoles(fail), null);
  const ok = async (/** @type {string} */ _m, /** @type {string} */ path) => {
    calls++;
    assert.equal(path, "/review/note-mirror");
    return { active: false, frames: roles };
  };
  assert.deepEqual(await loadFrameRoles(ok), roles);
  assert.deepEqual(await loadFrameRoles(ok), roles);
  assert.equal(calls, 2);
  resetFrameRoles();
});

test("marks closer than a finger share one target; ranges keep their own", () => {
  const m = (/** @type {number} */ id, /** @type {number} */ left, /** @type {number | null} */ end = null) => ({ id, left, width: end === null ? 0 : 5, frame: id, end, text: "" });
  const marks = [m(1, 10), m(2, 15), m(3, 40), m(4, 42, 50), m(5, 43)];
  // 200 px track, 32 px targets: 16 % apart or less is one group.
  assert.deepEqual(groupMarks(marks, 200, 32).map((g) => g.marks.map((x) => x.id)), [[1, 2], [3], [4], [5]]);
  assert.deepEqual(groupMarks(marks, 2000, 14).map((g) => g.marks.length), [1, 1, 1, 1, 1], "a wide track keeps them apart");
  assert.deepEqual(groupMarks(marks, 0, 32).length, 5);
});
