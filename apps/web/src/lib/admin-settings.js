// Server settings (ADR-0015) and field storage jobs (ADR-0008) as the admin panel shows them, the pure part:
// values in human units and back to the exact numbers the server stores, the patch of changed settings, and the
// text of a running job. No DOM, no i18n: texts are translation keys with parameters.

/**
 * @typedef {{ name: string, amount: string, factor: number }} Unit translation keys for the unit's name and for an amount
 *   of it (plural forms by `count`), and how many stored units it is
 * @typedef {{ key: string, label: string, hint?: string, group: string } & (
 *   { kind: "amount", units: readonly Unit[], min: number, max: number, zeroIsNoLimit?: boolean, zeroLabel?: string }
 *   | { kind: "choice", options: readonly { value: string, label: string }[] }
 * )} SettingSpec
 * @typedef {{ id: number, entityType: string, field: string, action: "promote" | "demote",
 *   state: "copying" | "switching" | "cleanup" | "done" | "failed", progress: number, error: string | null }} FieldJob
 * @typedef {{ key: string, params?: Record<string, string | number> }} Text
 */

import { COLOR_DISPLAY_OPTIONS, COLOR_SPACE_OPTIONS, COLOR_VIEW_OPTIONS } from "./color-settings.js";

const KiB = 1024;
const MiB = KiB * 1024;
const GiB = MiB * 1024;
const TiB = GiB * 1024;

/** Sizes are binary, as the server counts them: 1 GB here is 1024³ bytes. */
export const SIZE_UNITS = /** @type {const} */ ([
  { name: "unit.mb", amount: "unit.mbAmount", factor: MiB },
  { name: "unit.gb", amount: "unit.gbAmount", factor: GiB },
  { name: "unit.tb", amount: "unit.tbAmount", factor: TiB },
]);

/** For reading stored byte counts, which can be small. */
export const BYTE_UNITS = /** @type {const} */ ([
  { name: "unit.bytes", amount: "unit.bytesAmount", factor: 1 },
  { name: "unit.kb", amount: "unit.kbAmount", factor: KiB },
  ...SIZE_UNITS,
]);

export const DURATION_UNITS = /** @type {const} */ ([
  { name: "unit.minutes", amount: "unit.minutesAmount", factor: 60 },
  { name: "unit.hours", amount: "unit.hoursAmount", factor: 3600 },
]);

/** Days only: the Trash's retention (ADR-0081). */
export const DAY_UNITS = /** @type {const} */ ([{ name: "unit.days", amount: "unit.daysAmount", factor: 1 }]);
export const HOUR_UNITS = /** @type {const} */ ([
  { name: "unit.hours", amount: "unit.hoursAmount", factor: 1 },
  { name: "unit.days", amount: "unit.daysAmount", factor: 24 },
]);

export const UPLOAD_UNITS = /** @type {const} */ ([{ name: "unit.uploads", amount: "unit.uploadsAmount", factor: 1 }]);

// Media processing (ADR-0072). Bitrates are stored in kbit/s.
export const CRF_UNITS = /** @type {const} */ ([{ name: "unit.crf", amount: "unit.crfAmount", factor: 1 }]);
export const BITRATE_UNITS = /** @type {const} */ ([
  { name: "unit.kbps", amount: "unit.kbpsAmount", factor: 1 },
  { name: "unit.mbps", amount: "unit.mbpsAmount", factor: 1000 },
]);
export const AUDIO_BITRATE_UNITS = /** @type {const} */ ([{ name: "unit.kbps", amount: "unit.kbpsAmount", factor: 1 }]);
export const SECOND_UNITS = /** @type {const} */ ([{ name: "unit.seconds", amount: "unit.secondsAmount", factor: 1 }]);
export const PERCENT_UNITS = /** @type {const} */ ([{ name: "unit.percent", amount: "unit.percentAmount", factor: 1 }]);
export const PIXEL_UNITS = /** @type {const} */ ([{ name: "unit.px", amount: "unit.pxAmount", factor: 1 }]);
export const FRAME_UNITS = /** @type {const} */ ([{ name: "unit.frames", amount: "unit.framesAmount", factor: 1 }]);

// Setting keys are the server's (apps/server/src/settings.ts). They are written in single quotes on purpose: the
// locale test reads every double-quoted dotted string as a translation key.
export const ORIGINALS = 'media.originals';
export const DELETE_AFTER = 'media.deleteOriginalsAfterHours';

/**
 * Every setting GET /api/settings exposes, in the order the page shows them. Limits match the server's checks.
 * @type {readonly SettingSpec[]}
 */
export const SETTING_SPECS = [
  { key: 'uploads.maxFileSize', group: "settings.uploads", label: "settings.maxFileSize", hint: "settings.maxFileSizeHint", kind: "amount", units: SIZE_UNITS, min: 1, max: 1024 * GiB },
  { key: 'uploads.dailyBytesPerUser', group: "settings.uploads", label: "settings.dailyBytes", hint: "settings.dailyBytesHint", kind: "amount", units: SIZE_UNITS, min: 0, max: 1024 * TiB, zeroIsNoLimit: true },
  { key: 'uploads.maxActivePerUser', group: "settings.uploads", label: "settings.maxActive", hint: "settings.maxActiveHint", kind: "amount", units: UPLOAD_UNITS, min: 1, max: 1000 },
  { key: 'media.maxProcessSize', group: "settings.media", label: "settings.maxProcessSize", hint: "settings.maxProcessSizeHint", kind: "amount", units: SIZE_UNITS, min: 0, max: 1024 * GiB, zeroIsNoLimit: true },
  { key: 'media.maxProcessDuration', group: "settings.media", label: "settings.maxProcessDuration", hint: "settings.maxProcessDurationHint", kind: "amount", units: DURATION_UNITS, min: 0, max: 48 * 3600, zeroIsNoLimit: true },
  {
    key: 'media.videoSize',
    group: "settings.video",
    label: "settings.videoSize",
    hint: "settings.videoSizeHint",
    kind: "choice",
    options: [
      { value: "720p", label: "settings.size720" },
      { value: "1080p", label: "settings.size1080" },
      { value: "1440p", label: "settings.size1440" },
      { value: "2160p", label: "settings.size2160" },
    ],
  },
  { key: 'media.videoQuality', group: "settings.video", label: "settings.videoQuality", hint: "settings.videoQualityHint", kind: "amount", units: CRF_UNITS, min: 10, max: 35 },
  {
    key: 'media.videoPreset',
    group: "settings.video",
    label: "settings.videoPreset",
    hint: "settings.videoPresetHint",
    kind: "choice",
    options: [
      { value: "veryfast", label: "settings.presetVeryfast" },
      { value: "faster", label: "settings.presetFaster" },
      { value: "fast", label: "settings.presetFast" },
      { value: "medium", label: "settings.presetMedium" },
      { value: "slow", label: "settings.presetSlow" },
    ],
  },
  { key: 'media.videoMaxBitrate', group: "settings.video", label: "settings.videoMaxBitrate", hint: "settings.videoMaxBitrateHint", kind: "amount", units: BITRATE_UNITS, min: 0, max: 200_000, zeroLabel: "settings.bitrateBySize" },
  { key: 'media.videoKeyframeSeconds', group: "settings.video", label: "settings.keyframeSeconds", hint: "settings.keyframeSecondsHint", kind: "amount", units: SECOND_UNITS, min: 1, max: 10 },
  { key: 'media.audioBitrate', group: "settings.video", label: "settings.audioBitrate", kind: "amount", units: AUDIO_BITRATE_UNITS, min: 32, max: 512 },
  { key: 'media.posterPosition', group: "settings.stills", label: "settings.posterPosition", hint: "settings.posterPositionHint", kind: "amount", units: PERCENT_UNITS, min: 0, max: 100 },
  { key: 'media.posterWidth', group: "settings.stills", label: "settings.posterWidth", kind: "amount", units: PIXEL_UNITS, min: 160, max: 3840 },
  { key: 'media.filmstripFrames', group: "settings.stills", label: "settings.filmstripFrames", hint: "settings.filmstripFramesHint", kind: "amount", units: FRAME_UNITS, min: 1, max: 200 },
  { key: 'media.filmstripTileWidth', group: "settings.stills", label: "settings.filmstripTileWidth", kind: "amount", units: PIXEL_UNITS, min: 80, max: 480 },
  // Colour management of previews (ADR-0106); a project can override these in its own settings.
  { key: 'media.linearColorSpace', group: "settings.color", label: "color.linearSpace", hint: "color.linearSpaceHint", kind: "choice", options: COLOR_SPACE_OPTIONS },
  { key: 'media.colorView', group: "settings.color", label: "color.view", hint: "color.viewHint", kind: "choice", options: COLOR_VIEW_OPTIONS },
  { key: 'media.colorDisplay', group: "settings.color", label: "color.display", hint: "color.displayHint", kind: "choice", options: COLOR_DISPLAY_OPTIONS },
  {
    key: ORIGINALS,
    group: "settings.originals",
    label: "settings.originalsMode",
    kind: "choice",
    options: [
      { value: "keep", label: "settings.originalsKeep" },
      { value: "delete", label: "settings.originalsDelete" },
    ],
  },
  { key: DELETE_AFTER, group: "settings.originals", label: "settings.deleteAfter", hint: "settings.deleteAfterHint", kind: "amount", units: HOUR_UNITS, min: 0, max: 24 * 365 },
  // Records in the Trash longer than this are deleted permanently by a daily job (ADR-0081); 0 = off, the default.
  { key: 'trash.retentionDays', group: "settings.trash", label: "settings.retentionDays", hint: "settings.retentionDaysHint", kind: "amount", units: DAY_UNITS, min: 0, max: 3650, zeroLabel: "settings.retentionOff" },
];

/**
 * A stored number as an amount of the largest unit it is a whole multiple of, so the form shows "20 GB", not
 * "20480 MB". A value no unit divides is shown in the largest unit below it, as an exact fraction.
 * @param {number} value
 * @param {readonly Unit[]} units smallest first
 * @returns {{ amount: number, unit: Unit }}
 */
export function splitValue(value, units) {
  const smallest = /** @type {Unit} */ (units[0]);
  if (value === 0) return { amount: 0, unit: smallest };
  const whole = [...units].reverse().find((u) => value % u.factor === 0);
  if (whole) return { amount: value / whole.factor, unit: whole };
  const below = [...units].reverse().find((u) => value >= u.factor) ?? smallest;
  return { amount: value / below.factor, unit: below };
}

/**
 * The exact number the server stores for an amount in a unit; null when it is not a number.
 * @param {number | null} amount
 * @param {Unit} unit
 */
export function joinValue(amount, unit) {
  if (amount === null || !Number.isFinite(amount)) return null;
  return Math.round(amount * unit.factor);
}

/**
 * A short reading of a value: "20 GB", "1.5 hours", for lists and defaults. Rounded to two decimals.
 * @param {number} value
 * @param {readonly Unit[]} units smallest first
 * @returns {{ amount: number, unit: Unit }}
 */
export function displayValue(value, units) {
  const unit = [...units].reverse().find((u) => value >= u.factor) ?? /** @type {Unit} */ (units[0]);
  return { amount: Math.round((value / unit.factor) * 100) / 100, unit };
}

/**
 * Checks an edited value against its setting; returns a translation key for the problem, or null.
 * @param {SettingSpec} spec
 * @param {unknown} value
 * @returns {Text | null}
 */
export function settingProblem(spec, value) {
  if (spec.kind === "choice") return spec.options.some((o) => o.value === value) ? null : { key: "settings.badChoice" };
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return { key: "settings.notNumber" };
  if (value < spec.min || value > spec.max) return { key: "settings.outOfRange" };
  return null;
}

/**
 * The body of PATCH /api/settings: only the settings whose value changed.
 * @param {Record<string, unknown>} current
 * @param {Record<string, unknown>} edited
 * @returns {Record<string, unknown>}
 */
export function settingsPatch(current, edited) {
  /** @type {Record<string, unknown>} */
  const patch = {};
  for (const [key, value] of Object.entries(edited)) if (value !== current[key]) patch[key] = value;
  return patch;
}

/**
 * Whether saving the patch starts deleting originals, which the administrator confirms first: previews cannot be
 * made again once an original is gone.
 * @param {Record<string, unknown>} current
 * @param {Record<string, unknown>} patch
 */
export function startsDeletingOriginals(current, patch) {
  return patch[ORIGINALS] === "delete" && current[ORIGINALS] !== "delete";
}

// --- Field storage jobs (ADR-0008) ---------------------------------------------------------------

/** How often a running job is asked for its state while the page is open. */
export const JOB_POLL_MS = 1500;

/** Field types the server never keeps in a column. */
/** Field types the server never stores as a column (filterable). */
export const NOT_FILTERABLE = new Set(["longtext", "file", "image", "date_ranges", "link_terms"]);

/** @param {Pick<FieldJob, "state">} job */
export const jobRunning = (job) => job.state !== "done" && job.state !== "failed";

/**
 * What to say about a field's newest job: progress while it runs, the error when it failed, nothing when done.
 * @param {FieldJob} job
 * @returns {Text | null}
 */
export function jobText(job) {
  if (job.state === "done") return null;
  if (job.state === "failed") return { key: "admin.jobFailed", params: { error: job.error ?? "" } };
  const percent = Math.max(0, Math.min(99, Math.floor(job.progress * 100)));
  return { key: job.action === "promote" ? "admin.jobPromoting" : "admin.jobDemoting", params: { percent } };
}

/**
 * The jobs worth keeping by field: running and failed ones (a done job has nothing to show).
 * @param {FieldJob[]} jobs the newest job of each field (GET /api/schema/jobs)
 * @returns {Map<string, FieldJob>}
 */
export function jobsByField(jobs) {
  return new Map(jobs.filter((j) => j.state !== "done").map((j) => [j.field, j]));
}

/**
 * Why the filterable switch of a field cannot be used now, as a translation key, or null when it can.
 * @param {{ type: string, filterable: boolean, unique: boolean, builtin: boolean }} field
 * @param {FieldJob | undefined} job the field's newest job
 * @returns {string | null}
 */
export function filterableBlock(field, job) {
  if (field.builtin) return "admin.filterableBuiltin";
  if (job && jobRunning(job)) return "admin.filterableRunning";
  if (!field.filterable && NOT_FILTERABLE.has(field.type)) return "admin.filterableNotForType";
  if (field.unique) return "admin.filterableUnique";
  return null;
}
