import { test } from "node:test";
import assert from "node:assert/strict";
import { asksForTime, parseDuration, timeLogOp } from "./time-log.js";

const TL = { type: "time_log", task: "task", person: "person", date: "date", duration: "duration", description: "description", askOn: ["rev"] };
const MODEL = { type: "task", status: "status", timeLogs: TL };

test("durations people type", () => {
  assert.equal(parseDuration(""), null);
  assert.equal(parseDuration("  "), null);
  assert.equal(parseDuration("90"), 5400, "a bare number is minutes");
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("1.5h"), 5400);
  assert.equal(parseDuration("1,5 h"), 5400);
  assert.equal(parseDuration("45m"), 2700);
  assert.equal(parseDuration("2 h 15 min"), 8100);
  assert.equal(parseDuration("1h30"), 5400, "minutes after hours need no unit");
  assert.equal(parseDuration("1:30"), 5400);
  assert.equal(parseDuration("90s"), 90);
  assert.equal(parseDuration("24h"), 86400);
  for (const bad of ["abc", "0", "30s", "-5", "h", "25h", "5400"]) assert.throws(() => parseDuration(bad), bad);
});

test("only a task's status set to an askOn value asks", () => {
  assert.equal(asksForTime(MODEL, { type: "task" }, "status", "rev"), TL);
  assert.equal(asksForTime(MODEL, { type: "task" }, "status", "ip"), null);
  assert.equal(asksForTime(MODEL, { type: "shot" }, "status", "rev"), null);
  assert.equal(asksForTime(MODEL, { type: "task" }, "due", "rev"), null);
  assert.equal(asksForTime({ ...MODEL, timeLogs: null }, { type: "task" }, "status", "rev"), null);
  assert.equal(asksForTime(null, { type: "task" }, "status", "rev"), null);
});

test("the log's operation: the task, the time, the project, the note; person and date by default", () => {
  assert.deepEqual(timeLogOp(TL, { id: 7, projectId: 2 }, "task", 5400, " done "), {
    op: "create",
    type: "time_log",
    fields: { task: { type: "task", id: 7 }, duration: 5400, project: { type: "project", id: 2 }, description: "done" },
  });
  assert.deepEqual(timeLogOp({ ...TL, description: null }, { id: 7, projectId: null }, "task", 60, "x").fields, { task: { type: "task", id: 7 }, duration: 60 });
});
