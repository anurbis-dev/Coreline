import { test } from "node:test";
import assert from "node:assert/strict";
import { edlRows, parseEdl, tcToFrames } from "./edl.ts";

const EDL = `TITLE: REEL 1 CUT 3
FCM: NON-DROP FRAME

001  A001C003 V     C        01:00:10:00 01:00:12:00 01:00:00:00 01:00:02:00
* FROM CLIP NAME: sh010_plate_v002.mov
* LOC: 01:00:00:12 RED     sh010
002  A001C007 V     C        02:00:00:00 02:00:01:12 01:00:02:00 01:00:03:12
* FROM CLIP NAME: sh020_plate.mov
002  A001C007 A     C        02:00:00:00 02:00:01:12 01:00:02:00 01:00:03:12
003  BL       V     D    012 00:00:00:00 00:00:01:00 01:00:03:12 01:00:04:12
* a comment
`;

test("events, clip names, locators, comments", () => {
  const e = parseEdl(EDL);
  assert.equal(e.title, "REEL 1 CUT 3");
  assert.equal(e.dropFrame, false);
  assert.equal(e.events.length, 4);
  assert.deepEqual([e.events[0]!.clipName, e.events[0]!.locators, e.events[0]!.reel], ["sh010_plate_v002.mov", ["sh010"], "A001C003"]);
  assert.equal(e.events[3]!.transition, "D");
  assert.deepEqual(e.events[3]!.comments, ["a comment"]);
});

test("timecodes, drop frame included", () => {
  assert.equal(tcToFrames("01:00:00:00", 24), 86400);
  assert.equal(tcToFrames("00:00:01:12", 24), 36);
  // 29.97 drop frame: 00:01:00;02 is frame 1800.
  assert.equal(tcToFrames("00:01:00;02", 29.97), 1800);
  assert.equal(tcToFrames("00:10:00;00", 29.97), 17982);
  assert.throws(() => tcToFrames("1:00", 24));
});

test("a table of picture events: names, durations, the cut from the start frame with handles", () => {
  const { columns, rows } = edlRows(parseEdl(EDL), { fps: 24, startFrame: 1001, handles: 8 });
  const at = (r: string[], c: string) => r[columns.indexOf(c as never)];
  assert.equal(rows.length, 3, "the audio event is left out");
  assert.deepEqual(rows.map((r) => [at(r, "order"), at(r, "name"), at(r, "duration")]), [
    ["1", "sh010", "48"],
    ["2", "sh020_plate", "36"],
    ["3", "BL", "24"],
  ]);
  assert.deepEqual([at(rows[0]!, "head_in"), at(rows[0]!, "cut_in"), at(rows[0]!, "cut_out"), at(rows[0]!, "tail_out")], ["1001", "1009", "1056", "1064"]);
  assert.equal(at(rows[0]!, "source_in"), String(86400 + 240));
});

test("a dissolve's two lines are one event, the incoming clip's; track B is picture", () => {
  const e = parseEdl(`FCM: NON-DROP FRAME
001  A001 V     C        01:00:00:00 01:00:02:00 01:00:00:00 01:00:02:00
* FROM CLIP NAME: sh010.mov
002  A001 V     C        01:00:02:00 01:00:02:00 01:00:02:00 01:00:02:00
002  A002 V     D    012 02:00:00:00 02:00:02:00 01:00:02:00 01:00:04:00
* FROM CLIP NAME: sh010.mov
* TO CLIP NAME: sh020.mov
003  A003 B     C        03:00:00:00 03:00:01:00 01:00:04:00 01:00:05:00
* FROM CLIP NAME: sh030.mov
`);
  assert.deepEqual(e.events.map((x) => [x.number, x.reel, x.clipName]), [["001", "A001", "sh010.mov"], ["002", "A002", "sh020.mov"], ["003", "A003", "sh030.mov"]]);
  const { rows } = edlRows(e, { fps: 24 });
  assert.deepEqual(rows.map((r) => [r[0], r[1], r[4]]), [["1", "sh010", "48"], ["2", "sh020", "48"], ["3", "sh030", "24"]]);
});
