// Edit decision lists (CMX 3600, ADR-0063): the events of an edit, and a table of them to import shots and their cut
// from. Pure, so the server, the web client and the CLI read an EDL the same way.

export interface EdlEvent {
  /** The event number as written ("001"). */
  number: string;
  reel: string;
  /** "V", "A", "A2", "B", "AA/V" … */
  track: string;
  /** "C" (cut), "D" (dissolve), "W001" (wipe) … */
  transition: string;
  sourceIn: string;
  sourceOut: string;
  recordIn: string;
  recordOut: string;
  /** From "* FROM CLIP NAME:" (on a dissolve or wipe, the incoming clip's "* TO CLIP NAME:"). */
  clipName: string | null;
  /** Names of locators ("* LOC: tc color name") on the event. */
  locators: string[];
  /** Other comment lines, without the "* ". */
  comments: string[];
}

export interface Edl {
  title: string | null;
  dropFrame: boolean;
  events: EdlEvent[];
}

const TC = "(\\d{2}:\\d{2}:\\d{2}[:;.]\\d{2})";
const EVENT = new RegExp(`^(\\d{1,6})\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)(?:\\s+(\\d{1,4}))?\\s+${TC}\\s+${TC}\\s+${TC}\\s+${TC}\\s*$`);

/**
 * Reads a CMX 3600 EDL. Lines it does not know are left out; an event's comments follow it. A dissolve or wipe is
 * written as two lines with one event number: the outgoing clip (zero length) and the incoming one. They are one
 * event here, the incoming clip's.
 */
export function parseEdl(text: string): Edl {
  const edl: Edl = { title: null, dropFrame: false, events: [] };
  let last: EdlEvent | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const title = /^TITLE:\s*(.*)$/i.exec(line);
    if (title) {
      edl.title = title[1]!.trim() || null;
      continue;
    }
    const fcm = /^FCM:\s*(.*)$/i.exec(line);
    if (fcm) {
      edl.dropFrame = /^DROP/i.test(fcm[1]!.trim());
      continue;
    }
    const m = EVENT.exec(line);
    if (m) {
      // The second line of a transition replaces the outgoing clip's line: same number, same track.
      if (m[4] !== "C") {
        for (let i = edl.events.length - 1; i >= 0 && edl.events[i]!.number === m[1]; i--) {
          if (edl.events[i]!.track === m[3]) {
            edl.events.splice(i, 1);
            break;
          }
        }
      }
      last = {
        number: m[1]!,
        reel: m[2]!,
        track: m[3]!,
        transition: m[4]!,
        sourceIn: m[6]!,
        sourceOut: m[7]!,
        recordIn: m[8]!,
        recordOut: m[9]!,
        clipName: null,
        locators: [],
        comments: [],
      };
      edl.events.push(last);
      continue;
    }
    if (line.startsWith("*") && last) {
      const c = line.replace(/^\*\s*/, "");
      const clip = /^(?:FROM|TO) CLIP NAME:\s*(.*)$/i.exec(c);
      const loc = /^LOC:\s*\d{2}:\d{2}:\d{2}[:;.]\d{2}\s+(\S+)\s+(.*)$/i.exec(c);
      // A cut is named by "FROM CLIP NAME"; a transition's line by "TO CLIP NAME" (its "FROM" is the outgoing clip).
      if (clip) {
        if (/^TO/i.test(c) === (last.transition !== "C")) last.clipName = clip[1]!.trim() || null;
      }
      else if (loc) last.locators.push(loc[2]!.trim());
      else last.comments.push(c);
    }
  }
  return edl;
}

/**
 * Frames from a timecode at a frame rate. Drop-frame timecode (";" before the frames, or `dropFrame`) skips frame
 * numbers 0 and 1 of every minute but each tenth, at 29.97 and 59.94.
 */
export function tcToFrames(tc: string, fps: number, dropFrame = false): number {
  const m = /^(\d{2}):(\d{2}):(\d{2})[:;.](\d{2})$/.exec(tc);
  if (!m) throw new Error(`"${tc}" is not a timecode`);
  const [h, min, s, f] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  const rate = Math.round(fps);
  const frames = ((h * 60 + min) * 60 + s) * rate + f;
  if (!(dropFrame || tc.includes(";")) || (rate !== 30 && rate !== 60)) return frames;
  const drop = rate / 15;
  const minutes = h * 60 + min;
  return frames - drop * (minutes - Math.floor(minutes / 10));
}

/** The columns of `edlRows`, in order. */
export const EDL_COLUMNS = ["order", "name", "reel", "clip", "duration", "source_in", "source_out", "record_in", "record_out", "head_in", "cut_in", "cut_out", "tail_out"] as const;
export type EdlColumn = (typeof EDL_COLUMNS)[number];

/**
 * A table of an edit's picture events, as text to map and import: order in the edit, name (a locator's name, else the
 * clip name without its extension, else the reel), duration, source and record frames, and a cut counted from
 * `startFrame` with `handles` before and after (head in, cut in, cut out, tail out).
 * @param options.tracks which tracks count; default the picture ("V…", "B" for picture and sound, "AA/V")
 */
export function edlRows(edl: Edl, options: { fps: number; startFrame?: number; handles?: number; tracks?: (track: string) => boolean }): { columns: readonly EdlColumn[]; rows: string[][] } {
  const start = options.startFrame ?? 1001;
  const handles = options.handles ?? 0;
  const picture = options.tracks ?? ((t: string) => /^((AA\/)?V|B$)/i.test(t));
  const rows: string[][] = [];
  let order = 0;
  for (const e of edl.events) {
    if (!picture(e.track)) continue;
    order++;
    const frames = (tc: string) => tcToFrames(tc, options.fps, edl.dropFrame);
    const duration = frames(e.recordOut) - frames(e.recordIn);
    const name = e.locators[0] ?? (e.clipName ? e.clipName.replace(/\.[A-Za-z0-9]{1,5}$/, "") : e.reel);
    const cutIn = start + handles;
    const cutOut = cutIn + Math.max(duration, 1) - 1;
    rows.push(
      [order, name, e.reel, e.clipName ?? "", duration, frames(e.sourceIn), frames(e.sourceOut), frames(e.recordIn), frames(e.recordOut), start, cutIn, cutOut, cutOut + handles].map(String),
    );
  }
  return { columns: EDL_COLUMNS, rows };
}
