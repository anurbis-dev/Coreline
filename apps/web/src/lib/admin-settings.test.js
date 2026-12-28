import { test } from "node:test";
import assert from "node:assert/strict";
import {
  displayValue,
  DURATION_UNITS,
  filterableBlock,
  HOUR_UNITS,
  joinValue,
  jobRunning,
  jobsByField,
  jobText,
  SETTING_SPECS,
  settingProblem,
  settingsPatch,
  SIZE_UNITS,
  splitValue,
  startsDeletingOriginals,
} from "./admin-settings.js";

const GiB = 1024 ** 3;

test("a stored value shows in the largest unit it is a whole multiple of", () => {
  assert.deepEqual(splitValue(20 * GiB, SIZE_UNITS), { amount: 20, unit: SIZE_UNITS[1] });
  assert.deepEqual(splitValue(2 * 1024 * GiB, SIZE_UNITS), { amount: 2, unit: SIZE_UNITS[2] });
  assert.deepEqual(splitValue(1536 * 1024 ** 2, SIZE_UNITS), { amount: 1536, unit: SIZE_UNITS[0] });
  assert.deepEqual(splitValue(0, SIZE_UNITS), { amount: 0, unit: SIZE_UNITS[0] });
  assert.deepEqual(splitValue(3 * 3600, DURATION_UNITS), { amount: 3, unit: DURATION_UNITS[1] });
  assert.deepEqual(splitValue(90 * 60, DURATION_UNITS), { amount: 90, unit: DURATION_UNITS[0] });
  assert.deepEqual(splitValue(48, HOUR_UNITS), { amount: 2, unit: HOUR_UNITS[1] });
  assert.deepEqual(splitValue(36, HOUR_UNITS), { amount: 36, unit: HOUR_UNITS[0] });
});

test("values no unit divides go back to the exact number", () => {
  for (const value of [1, 1_500_000, 20 * GiB + 7, 1024 ** 5 - 1]) {
    const { amount, unit } = splitValue(value, SIZE_UNITS);
    assert.equal(joinValue(amount, unit), value);
  }
  for (const value of [1, 59, 3601, 172799]) {
    const { amount, unit } = splitValue(value, DURATION_UNITS);
    assert.equal(joinValue(amount, unit), value);
  }
});

test("an amount in a unit becomes the exact stored number", () => {
  assert.equal(joinValue(1.5, SIZE_UNITS[1]), 1.5 * GiB);
  assert.equal(joinValue(7, HOUR_UNITS[1]), 168);
  assert.equal(joinValue(0.1, DURATION_UNITS[1]), 360);
  assert.equal(joinValue(null, SIZE_UNITS[1]), null);
  assert.equal(joinValue(Number.NaN, SIZE_UNITS[1]), null);
});

test("short readings round to two decimals in the largest unit below the value", () => {
  assert.deepEqual(displayValue(200 * GiB, SIZE_UNITS), { amount: 200, unit: SIZE_UNITS[1] });
  assert.deepEqual(displayValue(1.25 * 1024 * GiB, SIZE_UNITS), { amount: 1.25, unit: SIZE_UNITS[2] });
  assert.deepEqual(displayValue(GiB / 3, SIZE_UNITS), { amount: 341.33, unit: SIZE_UNITS[0] });
  assert.deepEqual(displayValue(24, HOUR_UNITS), { amount: 1, unit: HOUR_UNITS[1] });
});

test("every server setting is described, with the server's limits", () => {
  assert.deepEqual(
    SETTING_SPECS.map((s) => s.key),
    [
      "uploads.maxFileSize",
      "uploads.dailyBytesPerUser",
      "uploads.maxActivePerUser",
      "media.maxProcessSize",
      "media.maxProcessDuration",
      "media.videoSize",
      "media.videoQuality",
      "media.videoPreset",
      "media.videoMaxBitrate",
      "media.videoKeyframeSeconds",
      "media.audioBitrate",
      "media.posterPosition",
      "media.posterWidth",
      "media.filmstripFrames",
      "media.filmstripTileWidth",
      "media.linearColorSpace",
      "media.colorView",
      "media.colorDisplay",
      "media.originals",
      "media.deleteOriginalsAfterHours",
      "trash.retentionDays",
    ],
  );
  const byKey = Object.fromEntries(SETTING_SPECS.map((s) => [s.key, s]));
  // The Trash's retention (ADR-0081): 0 is off, up to ten years.
  assert.equal(settingProblem(byKey["trash.retentionDays"], 0), null);
  assert.equal(settingProblem(byKey["trash.retentionDays"], 3651)?.key, "settings.outOfRange");
  assert.equal(settingProblem(byKey["uploads.maxFileSize"], 0)?.key, "settings.outOfRange");
  assert.equal(settingProblem(byKey["uploads.maxFileSize"], 20 * GiB), null);
  assert.equal(settingProblem(byKey["uploads.dailyBytesPerUser"], 0), null, "0 means no limit");
  assert.equal(settingProblem(byKey["uploads.maxActivePerUser"], 1001)?.key, "settings.outOfRange");
  assert.equal(settingProblem(byKey["uploads.maxActivePerUser"], 2.5)?.key, "settings.notNumber");
  assert.equal(settingProblem(byKey["uploads.maxActivePerUser"], null)?.key, "settings.notNumber");
  assert.equal(settingProblem(byKey["media.originals"], "delete"), null);
  assert.equal(settingProblem(byKey["media.originals"], "archive")?.key, "settings.badChoice");
  assert.equal(settingProblem(byKey["media.videoSize"], "2160p"), null, "4K is opt-in");
  assert.equal(settingProblem(byKey["media.videoSize"], "8k")?.key, "settings.badChoice");
  assert.equal(settingProblem(byKey["media.videoQuality"], 36)?.key, "settings.outOfRange");
  assert.equal(settingProblem(byKey["media.videoMaxBitrate"], 0), null, "0 takes the size's cap");
  assert.equal(settingProblem(byKey["media.filmstripFrames"], 201)?.key, "settings.outOfRange");
  assert.equal(settingProblem(byKey["media.linearColorSpace"], "acescg"), null);
  assert.equal(settingProblem(byKey["media.linearColorSpace"], "lin_p3")?.key, "settings.badChoice");
  assert.equal(settingProblem(byKey["media.colorView"], "filmic"), null);
});

test("the patch has only changed settings, and switching to delete asks first", () => {
  const current = { "uploads.maxFileSize": 20 * GiB, "media.originals": "keep", "media.deleteOriginalsAfterHours": 24 };
  assert.deepEqual(settingsPatch(current, { ...current }), {});
  const patch = settingsPatch(current, { ...current, "media.originals": "delete", "media.deleteOriginalsAfterHours": 48 });
  assert.deepEqual(patch, { "media.originals": "delete", "media.deleteOriginalsAfterHours": 48 });
  assert.equal(startsDeletingOriginals(current, patch), true);
  assert.equal(startsDeletingOriginals({ ...current, "media.originals": "delete" }, { "media.originals": "delete" }), false);
  assert.equal(startsDeletingOriginals(current, { "media.deleteOriginalsAfterHours": 1 }), false);
});

/** @param {Partial<import("./admin-settings.js").FieldJob>} x */
const job = (x) => ({ id: 1, entityType: "shot", field: "notes", action: "promote", state: "copying", progress: 0, error: null, ...x });

test("a job's text says what it does and how far it is", () => {
  assert.deepEqual(jobText(job({ progress: 0.456 })), { key: "admin.jobPromoting", params: { percent: 45 } });
  assert.deepEqual(jobText(job({ action: "demote", state: "switching", progress: 0.95 })), { key: "admin.jobDemoting", params: { percent: 95 } });
  assert.deepEqual(jobText(job({ state: "cleanup", progress: 1 })), { key: "admin.jobPromoting", params: { percent: 99 } }, "100% only when done");
  assert.deepEqual(jobText(job({ state: "failed", error: "disk full" })), { key: "admin.jobFailed", params: { error: "disk full" } });
  assert.equal(jobText(job({ state: "done", progress: 1 })), null);
  assert.equal(jobRunning(job({ state: "cleanup" })), true);
  assert.equal(jobRunning(job({ state: "failed" })), false);
});

test("done jobs are dropped, running and failed ones kept by field", () => {
  const jobs = jobsByField([job({ id: 1, field: "a", state: "done" }), job({ id: 2, field: "b" }), job({ id: 3, field: "c", state: "failed" })]);
  assert.deepEqual([...jobs.keys()], ["b", "c"]);
});

test("the filterable switch is blocked while a job runs and where the server refuses it", () => {
  const field = { type: "text", filterable: false, unique: false, builtin: false };
  assert.equal(filterableBlock(field, undefined), null);
  assert.equal(filterableBlock(field, job({ state: "failed" })), null, "a failed job can be retried");
  assert.equal(filterableBlock(field, job({})), "admin.filterableRunning");
  assert.equal(filterableBlock({ ...field, unique: true }, undefined), "admin.filterableUnique");
  assert.equal(filterableBlock({ ...field, type: "longtext" }, undefined), "admin.filterableNotForType");
  assert.equal(filterableBlock({ ...field, type: "longtext", filterable: true }, undefined), null, "it can always be turned off");
  assert.equal(filterableBlock({ ...field, builtin: true }, undefined), "admin.filterableBuiltin");
});
