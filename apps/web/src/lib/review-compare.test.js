import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compareAnnotatorHooks, compareAnnotating, compareAsset, compareExtra, MAX_SESSION, nearby, noteCompare, olderQuery, partnerCandidates, sessionOf, SIBLINGS, siblingLink, siblingsQuery } from "./review-compare.js";

const template = JSON.parse(readFileSync(new URL("../../../../templates/production-schema.json", import.meta.url), "utf8"));
const schema = /** @type {any} */ ({
  version: 1,
  statusLists: {},
  entityTypes: template.entityTypes.map((/** @type {any} */ t) => ({ ...t, fields: t.fields.map((/** @type {any} */ f) => ({ ...f, targets: f.settings?.targets })) })),
});

test("a version's other takes share its task, else its shot or asset (ADR-0043)", () => {
  const task = { type: "task", id: 4 };
  const shot = { type: "shot", id: 9 };
  assert.deepEqual(siblingLink(schema, "version", { task, entity: shot })?.value, task);
  assert.equal(siblingLink(schema, "version", { task, entity: shot })?.field.key, "task");
  assert.deepEqual(siblingLink(schema, "version", { entity: shot })?.value, shot);
  // The artist is a person: never what makes two versions takes of one thing.
  assert.equal(siblingLink(schema, "version", { artist: { type: "person", id: 1 } }), null);
  assert.equal(siblingLink(schema, "nope", {}), null);
  const q = siblingsQuery(schema, { type: "version", id: 7, fields: { entity: shot } });
  assert.deepEqual(q, {
    type: "version",
    filter: { and: [{ field: "entity", op: "is", value: shot }, { field: "id", op: "is_not", value: 7 }] },
    sort: [{ field: "created_at", dir: "desc" }],
    limit: SIBLINGS,
  });
  assert.equal(siblingsQuery(schema, { type: "version", id: 7, fields: {} }), null);
});

test("compare shows pictures and videos only", () => {
  assert.deepEqual(compareAsset("version/1/media", { name: "a.MP4", mime: "video/mp4", width: 640, height: 360, duration: 2 }), {
    id: "version/1/media",
    kind: "video",
    name: "a.MP4",
    ext: ".mp4",
    width: 640,
    height: 360,
    duration: 2,
  });
  assert.equal(compareAsset("x", { name: "a.mp4", mime: "video/mp4" }, "sh010_v002")?.name, "sh010_v002");
  assert.equal(compareAsset("x", { name: "a.glb", mime: "model/gltf-binary" }), null);
  assert.equal(compareAsset("x", null), null);
});

test("the takes tried beside an item: older ones, then the newest, then the list's neighbours, each once", () => {
  const item = { type: "version", id: 5 };
  const V = (/** @type {number} */ id) => ({ type: "version", id });
  const list = [V(1), item, V(8)];
  assert.deepEqual(partnerCandidates(item, [{ id: 4 }, { id: 2 }], [{ id: 9 }, { id: 4 }], list), [V(4), V(2), V(9), V(1), V(8)]);
  assert.deepEqual(partnerCandidates(V(1), [], [], list), [item]);
  assert.deepEqual(partnerCandidates(item, [], [], []), []);
  const q = olderQuery(schema, { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } }, createdAt: "2026-12-01T10:00:00Z" });
  assert.deepEqual(q?.filter.and.at(-1), { field: "created_at", op: "lt", value: "2026-12-01T10:00:00Z" });
  assert.equal(q?.limit, 3);
  assert.equal(olderQuery(schema, { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } } }), null);
  // With the reviewed field: only takes with a file in it (file fields are never "filterable", and still take is_not_null).
  const rec = { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } }, createdAt: "2026-12-01T10:00:00Z" };
  const withFile = olderQuery(schema, rec, "media");
  assert.deepEqual(withFile?.filter.and.at(-1), { field: "media", op: "is_not_null" });
  assert.equal(withFile?.limit, 3);
  const unknown = olderQuery(schema, { type: "version", id: 5, fields: { entity: { type: "shot", id: 9 } }, createdAt: "2026-12-01T10:00:00Z" }, "nope");
  assert.deepEqual(unknown?.filter.and.at(-1), { field: "created_at", op: "lt", value: "2026-12-01T10:00:00Z" });
});

test("+ Add offers at most a dozen screening items around the one on screen", () => {
  const list = Array.from({ length: 40 }, (_, i) => ({ type: "version", id: i + 1 }));
  assert.deepEqual(nearby({ type: "version", id: 20 }, list).map((x) => x.id), [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
  assert.deepEqual(nearby({ type: "version", id: 1 }, list).map((x) => x.id)[0], 1);
  assert.deepEqual(nearby({ type: "version", id: 40 }, list).map((x) => x.id).at(-1), 40);
  assert.equal(nearby({ type: "version", id: 1 }, list.slice(0, 3)).length, 3);
});

test("a stored comparison (FORMAT.md `compare`) is checked before it opens (ADR-0111)", () => {
  const a = "version/7/media";
  const b = "version/6/media";
  assert.deepEqual(sessionOf({ ids: [a, b], sel: b, ref: a, layout: "swipe", blend: "difference", dir: "y", starts: { [b]: 12.4, [a]: 0, x: 3 } }), {
    ids: [a, b],
    sel: b,
    layout: "swipe",
    blend: "difference",
    dir: "y",
    starts: { [b]: 12 },
  });
  // Ids that name no review, repeats and unknown looks are dropped; sel falls back to the first file.
  assert.deepEqual(sessionOf({ ids: [a, "../../x", a, 5, b], sel: "nope", layout: "spiral", blend: "add", dir: "z", starts: [] }), { ids: [a, b], sel: a });
  assert.equal(sessionOf({ ids: [a, "bad"] }), null, "one file is no comparison");
  assert.equal(sessionOf(null), null);
  assert.equal(sessionOf({ ids: "x" }), null);
  const many = Array.from({ length: 40 }, (_, i) => `version/${i + 1}/media`);
  assert.equal(sessionOf({ ids: many })?.ids.length, MAX_SESSION);
});

test("a note or its reply finds the comparison it was written in, with its frame", () => {
  const compare = { ids: ["version/7/media", "version/6/media"], sel: "version/7/media", layout: "grid" };
  const rows = [
    { id: "00000000000000a1", kind: "stroke", data: { note: "00000000000000a2" } },
    { id: "00000000000000a2", kind: "note", data: { text: "warmer", ctx: { t: 2.25, hold: 0 }, compare, replies: [{ id: "00000000000000B3", text: "ok" }] } },
    { id: "00000000000000a4", kind: "note", data: { text: "plain", ctx: { t: 1 } } },
    { id: "00000000000000a5", kind: "note", deleted_at: 9, data: { compare } },
    { id: "00000000000000a6", kind: "note", data: { compare, ctx: null } },
  ];
  assert.deepEqual(noteCompare(rows, "00000000000000a2"), { note: "00000000000000a2", session: { ids: compare.ids, sel: compare.sel, layout: "grid" }, at: 2.25 });
  assert.equal(noteCompare(rows, "00000000000000b3")?.note, "00000000000000a2", "a reply opens its note's comparison");
  assert.equal(noteCompare(rows, "00000000000000a4"), null, "a note written on the review screen");
  assert.equal(noteCompare(rows, "00000000000000a5"), null, "a deleted note");
  assert.equal(noteCompare(rows, "00000000000000a6")?.at, null, "a picture has no frame");
  assert.equal(noteCompare(rows, "00000000000000a1"), null, "a drawing is not a note");
  assert.equal(noteCompare(rows, ""), null);
});

test("a note written in compare stores the comparison only when it holds two files or more", () => {
  const s = { ids: ["version/7/media", "version/6/media"], sel: "version/7/media", layout: "swipe", blend: "over", dir: "x", starts: {} };
  assert.deepEqual(compareExtra(s), { compare: s });
  assert.equal(compareExtra({ ...s, ids: ["version/7/media"] }), null);
  assert.equal(compareExtra(null), null);
});

/** A stand-in for Sight's annotator: records calls, answers isOn / helpOpen / onKey as set. */
function fakeAnnot() {
  /** @type {any[]} */
  const calls = [];
  const a = /** @type {any} */ ({
    calls,
    on: false,
    help: false,
    keyUsed: false,
    isOn: () => a.on,
    helpOpen: () => a.help,
    hidden: () => false,
    loading: () => false,
    marks: () => [{ t: 1, note: true }],
    drawList: () => ({ items: [{ id: "s" }], noteIds: ["n"] }),
    onKey: (/** @type {any} */ e) => (calls.push(["onKey", e.code]), a.keyUsed),
    toggle: (/** @type {boolean} */ v) => {
      calls.push(["toggle", v]);
      a.on = v;
    },
  });
  for (const m of ["mount", "unmount", "setAsset", "refreshCaps", "bind2d", "repaintEye", "applyRows", "viewChanged", "abortGesture"]) a[m] = (/** @type {any[]} */ ...args) => calls.push([m, ...args]);
  return a;
}
const key = (/** @type {string} */ code, /** @type {any} */ over = {}) => {
  let prevented = false;
  return /** @type {any} */ ({ code, repeat: false, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...over, preventDefault: () => (prevented = true), get prevented() { return prevented; } });
};
const hotkey = (/** @type {any} */ e, /** @type {string} */ combo) => (combo.startsWith("Shift+") ? e.shiftKey && e.code === combo.slice(6) : !e.shiftKey && e.code === combo);

test("annotating in compare (ADR-0111): the annotator follows the selected layer and its live rows", () => {
  const annot = fakeAnnot();
  /** @type {Map<string, (rows: any[]) => void>} */
  const watched = new Map();
  const unwatched = /** @type {string[]} */ ([]);
  /** @type {any[]} */
  const shared = [];
  let noLayer = 0;
  const an = compareAnnotating({
    annot,
    watch: (aid, apply) => (watched.set(aid, apply), () => unwatched.push(aid)),
    onShared: (c) => shared.push(c),
    onNoLayer: () => noLayer++,
    hotkey,
  });
  const el = /** @type {any} */ ({});
  an.hooks.onOpen(el);
  assert.equal(an.ctx.el, el);
  assert.deepEqual(shared, [an.ctx], "the page's compare while it is open");
  assert.deepEqual(annot.calls.shift(), ["mount", el]);
  // ✎ with no layer shown refuses with a message.
  an.hooks.onAnnotButton();
  assert.equal(noLayer, 1);
  assert.equal(annot.on, false);
  const viewA = { asset: { id: "version/7/media" } };
  an.hooks.onView(viewA);
  assert.equal(an.ctx.aid, "version/7/media");
  assert.deepEqual(annot.calls.map((/** @type {any[]} */ c) => c[0]), ["setAsset", "refreshCaps", "bind2d", "repaintEye"]);
  annot.calls.length = 0;
  // The same file again (a re-placed surface): bound again, not read again.
  an.hooks.onView(viewA);
  assert.deepEqual(annot.calls.map((/** @type {any[]} */ c) => c[0]), ["bind2d", "repaintEye"]);
  // Rows written elsewhere on that file reach the annotator.
  watched.get("version/7/media")?.([{ id: "r1" }]);
  assert.deepEqual(annot.calls.at(-1), ["applyRows", [{ id: "r1" }]]);
  // Another layer selected: the old file's subscription ends, the new one starts.
  an.hooks.onView({ asset: { id: "version/6/media" } });
  assert.deepEqual(unwatched, ["version/7/media"]);
  annot.calls.length = 0;
  watched.get("version/7/media")?.([{ id: "late" }]);
  assert.equal(annot.calls.length, 0, "a late delta of the old file is dropped");
  an.hooks.onAnnotButton();
  assert.equal(annot.on, true);
  assert.ok(an.ctx.used.has("version/6/media"), "files annotated here are remembered");
  // The selected layer hidden: drawing stops.
  an.hooks.onView(null);
  assert.equal(annot.on, false);
  an.close();
  an.close();
  assert.deepEqual(unwatched, ["version/7/media", "version/6/media"]);
  assert.deepEqual(shared.at(-1), null);
  assert.equal(annot.calls.filter((/** @type {any[]} */ c) => c[0] === "unmount").length, 1, "closed once");
});

test("keys in compare: the annotator's help and drawing keys first, then A, C, Shift+H; text boxes keep theirs", () => {
  const annot = fakeAnnot();
  const an = compareAnnotating({ annot, watch: () => () => {}, onShared: () => {}, onNoLayer: () => {}, hotkey });
  an.hooks.onView({ asset: { id: "version/7/media" } });
  let e = key("KeyA");
  assert.equal(an.onKey(e, false), true);
  assert.equal(e.prevented, true);
  assert.equal(annot.on, true, "A draws");
  annot.keyUsed = true;
  assert.equal(an.onKey(key("KeyB"), false), true, "drawing: the tool key is the annotator's");
  annot.keyUsed = false;
  assert.equal(an.onKey(key("Space"), false), false, "an unused key goes on to the compare");
  assert.equal(an.onKey(key("KeyA"), true), false, "typing in a note: A is a letter");
  assert.equal(annot.on, true);
  assert.equal(an.onKey(key("KeyA", { repeat: true }), false), false, "a held A does not flicker");
  an.onKey(key("KeyA"), false);
  assert.equal(annot.on, false);
  annot.calls.length = 0;
  e = key("KeyC");
  assert.equal(an.onKey(e, false), true, "C opens the notes while watching");
  assert.deepEqual(annot.calls, [["onKey", "KeyC"]]);
  assert.equal(an.onKey(key("KeyH", { shiftKey: true }), false), true, "Shift+H hides the drawings");
  annot.help = true;
  assert.equal(an.onKey(key("Escape"), true), true, "the annotator's help owns the keyboard");
});

test("the second annotator's compare hooks: one clock, the compare's bar, the layer's capabilities, the stored comparison", () => {
  /** @type {any[]} */
  const calls = [];
  const btn = { classList: { on: false, toggle: (/** @type {string} */ _c, /** @type {boolean} */ v) => (btn.classList.on = v) } };
  const session = { ids: ["version/7/media", "version/6/media"], sel: "version/6/media", layout: "swipe" };
  const cmp = {
    isOpen: () => true,
    pause: () => calls.push("pause"),
    selectedId: () => "version/6/media",
    seekLayer: (/** @type {string} */ id, /** @type {number} */ t) => calls.push(["seek", id, t]),
    session: () => session,
    wantsPress: () => true,
    layersHaveDraws: () => true,
    syncDraws: () => calls.push("sync"),
    selTime: () => 2.5,
    captureView: (/** @type {number} */ dpr) => ({ dpr }),
    relayout: () => calls.push("relayout"),
    setMarks: (/** @type {string} */ id, /** @type {any} */ m) => calls.push(["marks", id, m]),
    setDraws: (/** @type {string} */ id, /** @type {any} */ items, /** @type {any} */ notes) => calls.push(["draws", id, items, notes]),
  };
  const el = { querySelector: (/** @type {string} */ sel) => (sel === ".cmp-annb" ? btn : { sel }) };
  /** @type {any} */
  let ctx = null;
  const annot = fakeAnnot();
  const hooks = compareAnnotatorHooks(() => ctx, { can: (aid, cap) => aid === "version/6/media" && cap === "view" }, () => annot);
  // No compare open: nothing to drive, everything allowed until a file is known.
  assert.equal(hooks.can("write"), true);
  assert.equal(hooks.notesBtn(), null);
  assert.equal(hooks.notesBtnShown(), false);
  assert.equal(hooks.noteExtra(), null);
  hooks.marksChanged();
  ctx = { cmp, el, view: null, aid: "version/6/media", unwatch: null, used: new Set() };
  assert.equal(hooks.can("view"), true);
  assert.equal(hooks.can("write"), false, "the selected take's capabilities");
  assert.deepEqual(hooks.notesBtn(), { sel: ".cmp-notesb" });
  assert.deepEqual(hooks.eyeBtn(), { sel: ".cmp-eyeb" });
  hooks.pauseVideo();
  hooks.seekVideo(1.25);
  assert.deepEqual(calls.splice(0), ["pause", ["seek", "version/6/media", 1.25]]);
  assert.deepEqual(hooks.noteExtra(), { compare: session }, "a new note stores the comparison");
  assert.equal(hooks.videoTime(), 2.5);
  assert.deepEqual(hooks.captureView(2), { dpr: 2 });
  hooks.onModeChange(true);
  assert.equal(btn.classList.on, true);
  assert.ok(ctx.used.has("version/6/media"));
  hooks.marksChanged();
  assert.deepEqual(calls.splice(0), ["relayout", ["marks", "version/6/media", [{ t: 1, note: true }]], ["draws", "version/6/media", [{ id: "s" }], ["n"]]]);
});
