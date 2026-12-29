// A note's frame and frame range (ADR-0123). The note fields that hold them, and each reviewed type's first-frame
// field, are named by the server (`GET /api/review/note-mirror` → `frames`), never here (rule 1). Frames are source
// frames: the record's first frame plus the media frame (Sight numbers media frames from 0, `round(t × fps)`).

import { timecode } from "./format.js";

/**
 * @typedef {{ type: string, frame: string | null, frameEnd: string | null, startFrame: Record<string, string> }} FrameRoles
 * @typedef {{ start: number, fps: number }} Clock how a video's times become source frames
 * @typedef {{ id: number, frame: number, end: number | null, text: string }} FrameNote a note with a frame
 * @typedef {{ id: number, left: number, width: number, frame: number, end: number | null, text: string }} Mark
 * @typedef {{ left: number, width: number, marks: Mark[] }} MarkGroup marks drawn as one press target
 */

/** @type {Promise<FrameRoles | null> | null} */
let cached = null;

/**
 * The note frame roles of this server, read once per page (null: the request failed; asked again next time).
 * @param {(method: string, path: string) => Promise<any>} api
 * @returns {Promise<FrameRoles | null>}
 */
export function loadFrameRoles(api) {
  cached ??= api("GET", "/review/note-mirror").then(
    (r) => (r?.frames && typeof r.frames === "object" ? /** @type {FrameRoles} */ (r.frames) : null),
    () => {
      cached = null;
      return null;
    },
  );
  return cached;
}

/** Tests: forget the roles read. */
export function resetFrameRoles() {
  cached = null;
}

/**
 * The first frame of a record's media: its `startFrame` field when the roles name one and it holds a number, else 0.
 * @param {FrameRoles | null} roles
 * @param {{ type: string, fields?: Record<string, unknown> } | null | undefined} record
 */
export function startFrameOf(roles, record) {
  const key = record ? roles?.startFrame?.[record.type] : undefined;
  const v = key ? record?.fields?.[key] : null;
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0;
}

/**
 * The source frame a video time is on, or null.
 * @param {number} time seconds
 * @param {Clock} clock
 */
export function frameOfTime(time, clock) {
  if (!Number.isFinite(time) || time < 0 || !(clock.fps > 0)) return null;
  return clock.start + Math.round(time * clock.fps);
}

/**
 * The video time of a source frame (seconds, never before 0), or null.
 * @param {number} frame
 * @param {Clock} clock
 */
export function timeOfFrame(frame, clock) {
  if (!Number.isFinite(frame) || !(clock.fps > 0)) return null;
  return Math.max(0, (frame - clock.start) / clock.fps);
}

/**
 * A frame range in order: the end is null for one frame, and swapped with the start when it comes first.
 * @param {number | null} frame
 * @param {number | null} end
 * @returns {{ frame: number | null, end: number | null }}
 */
export function orderRange(frame, end) {
  if (frame === null) return { frame: end, end: null };
  if (end === null || end === frame) return { frame, end: null };
  return end < frame ? { frame: end, end: frame } : { frame, end };
}

/**
 * The frame as shown: `1012` or `1012–1030`, with the timecode of the first frame at the media's rate when it has one.
 * @param {number} frame
 * @param {number | null} end
 * @param {number} fps
 */
export function frameLabel(frame, end, fps) {
  const span = end !== null && end !== frame ? `${frame}–${end}` : String(frame);
  return fps > 0 ? `${span} · ${timecode(frame, fps)}` : span;
}

/**
 * The frame and end a note record holds, or null when it has no frame.
 * @param {FrameRoles | null} roles
 * @param {{ fields?: Record<string, unknown> }} rec
 */
export function noteFrame(roles, rec) {
  if (!roles?.frame) return null;
  const f = rec.fields?.[roles.frame];
  if (typeof f !== "number" || !Number.isFinite(f)) return null;
  const e = roles.frameEnd ? rec.fields?.[roles.frameEnd] : null;
  return orderRange(f, typeof e === "number" && Number.isFinite(e) ? e : null);
}

/**
 * Timeline marks of notes with frames, in frame order: where each starts (percent of the clip) and how wide its range
 * is. Notes outside the clip are left out, and so are notes whose frame `skip` says is already marked (Sight marks its
 * own notes; their mirrored records sit on the same frame).
 * @param {FrameNote[]} notes
 * @param {Clock} clock
 * @param {number} duration seconds
 * @param {(frame: number) => boolean} [skip]
 * @returns {Mark[]}
 */
export function layoutMarks(notes, clock, duration, skip = () => false) {
  if (!(duration > 0) || !(clock.fps > 0)) return [];
  const pct = (/** @type {number} */ t) => Math.min(100, Math.max(0, (t / duration) * 100));
  /** @type {Mark[]} */
  const out = [];
  for (const n of notes) {
    const a = (n.frame - clock.start) / clock.fps;
    const b = n.end === null ? a : (n.end - clock.start) / clock.fps;
    if (b < 0 || a > duration + 1 / clock.fps) continue;
    if (n.end === null && skip(n.frame)) continue;
    const left = pct(a);
    out.push({ id: n.id, left, width: n.end === null ? 0 : Math.max(0, pct(b) - left), frame: n.frame, end: n.end, text: n.text });
  }
  return out.sort((x, y) => x.frame - y.frame || x.id - y.id);
}

/**
 * A note's first words for a mark's preview: one line, at most `max` characters.
 * @param {string} text
 * @param {number} [max]
 */
export function previewText(text, max = 80) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Marks drawn as press targets: single frames closer than `minPx` on a track `trackPx` wide become one group (on a
 * phone a 10 s clip puts a second of notes 15 px apart, under one finger), so every note stays reachable. Ranges keep
 * a target of their own.
 * @param {Mark[]} marks in frame order
 * @param {number} trackPx
 * @param {number} minPx
 * @returns {MarkGroup[]}
 */
export function groupMarks(marks, trackPx, minPx) {
  /** @type {MarkGroup[]} */
  const out = [];
  const near = trackPx > 0 ? (minPx / trackPx) * 100 : 0;
  for (const m of marks) {
    const last = out[out.length - 1];
    const lastMark = last?.marks[last.marks.length - 1];
    if (last && m.end === null && lastMark && lastMark.end === null && m.left - lastMark.left < near) last.marks.push(m);
    else out.push({ left: m.left, width: m.width, marks: [m] });
  }
  return out;
}
