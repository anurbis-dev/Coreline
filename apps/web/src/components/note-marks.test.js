// Timeline marks for notes on frames (ADR-0123): a live view of the item's notes with frames, one mark each (a band for
// a range), a click seeking the player, a preview on hover or tap, and Sight's own marked frames left alone. Runs on a
// small fake DOM: the marks only build elements, set attributes and listen.

import { test } from "node:test";
import assert from "node:assert/strict";

class FakeNode {
  /** @param {string} tag */
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    /** @type {any[]} */
    this.children = [];
    /** @type {any} */
    this.parent = null;
    /** @type {Map<string, string>} */
    this.attrs = new Map();
    /** @type {Map<string, Function[]>} */
    this.listeners = new Map();
    /** @type {Record<string, string>} */
    this.style = {};
    /** @type {Record<string, string>} */
    this.dataset = {};
    this.text = "";
    this.hidden = false;
  }
  /** @param {string} n @param {string} v */
  setAttribute(n, v) {
    this.attrs.set(n, v);
    if (n === "hidden") this.hidden = true;
    if (n === "style") for (const part of v.split(";").filter(Boolean)) this.style[part.split(":")[0]] = part.split(":")[1];
    if (n.startsWith("data-")) this.dataset[n.slice(5)] = v;
  }
  /** @param {string} n */
  getAttribute(n) {
    return this.attrs.get(n) ?? null;
  }
  /** @param {any} c */
  appendChild(c) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  /** @param {any[]} cs */
  append(...cs) {
    for (const c of cs) this.appendChild(c);
  }
  replaceChildren() {
    this.children = [];
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((/** @type {any} */ c) => c !== this);
  }
  /** @param {string} sel */
  closest(sel) {
    /** @type {any} */
    let n = this;
    while (n) {
      if (sel.startsWith(".") && String(n.attrs?.get("class") ?? "").split(" ").includes(sel.slice(1))) return n;
      n = n.parent;
    }
    return null;
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.children = [];
    this.text = String(v);
  }
  /** @param {string} type @param {Function} fn */
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)?.push(fn);
  }
  /** @param {string} type @param {any} [e] */
  fire(type, e = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn({ type, target: this, stopPropagation: () => (e.stopped = true), ...e });
    return e;
  }
}
/** @type {any} */ (globalThis).document = {
  createElement: (/** @type {string} */ tag) => new FakeNode(tag),
  createTextNode: (/** @type {string} */ t) => ({ textContent: t }),
  addEventListener() {},
  removeEventListener() {},
  visibilityState: "visible",
};
/** @type {any} */ (globalThis).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

const { NoteMarks } = await import("./note-marks.js");

const roles = { type: "note", frame: "frame", frameEnd: "frame_end", startFrame: {} };
const tick = () => new Promise((r) => setTimeout(r, 0));

test("notes with frames become marks that seek, preview, follow deltas and skip Sight's marks", async () => {
  /** @type {any[]} */
  const queries = [];
  /** @type {any} */
  let spec = null;
  /** @type {(msg: any) => void} */
  let push = () => {};
  let stopped = false;
  const records = [
    { id: 1, fields: { frame: 1010, frame_end: null, body: "Flicker" } },
    { id: 2, fields: { frame: 1030, frame_end: 1040, body: "Pop between these" } },
    { id: 3, fields: { frame: 1050, frame_end: null, body: "Mirrored, Sight marks it" } },
  ];
  const deps = {
    api: async (/** @type {string} */ _m, /** @type {string} */ path, /** @type {any} */ body) => {
      queries.push([path, body]);
      return { records: records.filter((r) => body.filter.value.includes(r.id)) };
    },
    subscribe: (/** @type {any} */ s, /** @type {any} */ on) => {
      spec = s;
      push = on;
      return () => (stopped = true);
    },
  };
  const track = new FakeNode("div");
  /** @type {number[]} */
  const seeks = [];
  const marks = new NoteMarks({
    track: /** @type {any} */ (track),
    roles,
    anchor: "about",
    body: "body",
    item: { type: "version", id: 9 },
    clock: { start: 1000, fps: 10 },
    duration: () => 10,
    seek: (f) => seeks.push(f),
    skip: (f) => f === 1050,
    deps: /** @type {any} */ (deps),
  });
  // A live view of the item's notes that have a frame, read through the permission-checked query.
  assert.deepEqual(spec, { type: "note", filter: { and: [{ field: "about", op: "is", value: { type: "version", id: 9 } }, { field: "frame", op: "is_not_null" }] } });
  push({ t: "view", ids: [1, 2, 3] });
  await tick();
  assert.deepEqual(queries[0][1].filter, { field: "id", op: "in", value: [1, 2, 3] });
  const shown = () => marks.box.children.map((/** @type {any} */ m) => [m.dataset.frame, m.style.left, m.style.width ?? null]);
  assert.deepEqual(shown(), [
    ["1010", "10.000%", null],
    ["1030", "30.000%", "10.000%"],
  ]);
  assert.match(marks.box.children[1].attrs.get("class"), /ct-note-mark--range/);
  // (Tests run without the locale files: strings read as their keys; the label's frame text is lib/note-frames.js'.)
  assert.equal(marks.box.children[0].attrs.get("aria-label"), "noteMarks.mark");
  // Hover previews (a mouse), a tap seeks and previews for a while.
  marks.box.children[0].fire("pointerenter", { pointerType: "mouse" });
  assert.equal(marks.tip.hidden, false);
  assert.equal(marks.tip.textContent, "noteMarks.mark");
  assert.equal(marks.tip.dataset.edge, "start", "a preview near the start leans inwards");
  marks.box.children[0].fire("pointerleave");
  assert.equal(marks.tip.hidden, true);
  marks.box.children[0].fire("pointerenter", { pointerType: "touch" });
  assert.equal(marks.tip.hidden, true, "a finger previews on tap, not on enter");
  marks.box.children[1].fire("click");
  assert.deepEqual(seeks, [1030]);
  assert.equal(marks.tip.hidden, false);
  // A press on a mark is kept from the track, which would scrub to the finger.
  const press = marks.box.fire("pointerdown", { target: marks.box.children[0].children[0] });
  assert.equal(press.stopped, true);
  // Deltas by key: a moved note moves its mark, a note without a frame or deleted goes.
  push({ t: "delta", changes: [{ op: "upsert", id: 1, record: { id: 1, fields: { frame: 1080, body: "Flicker" } } }, { op: "remove", id: 2 }] });
  assert.deepEqual(shown(), [["1080", "80.000%", null]]);
  push({ t: "delta", changes: [{ op: "upsert", id: 1, record: { id: 1, fields: { frame: null, body: "Flicker" } } }] });
  assert.deepEqual(shown(), []);
  marks.destroy();
  assert.equal(stopped, true);
  assert.equal(track.children.length, 0);
});

test("close marks on a narrow track are one target that steps through its notes", async () => {
  /** @type {(msg: any) => void} */
  let push = () => {};
  const records = [
    { id: 1, fields: { frame: 1010, body: "One" } },
    { id: 2, fields: { frame: 1012, body: "Two" } },
  ];
  const deps = {
    api: async () => ({ records }),
    subscribe: (/** @type {any} */ _s, /** @type {any} */ on) => {
      push = on;
      return () => {};
    },
  };
  const track = Object.assign(new FakeNode("div"), { clientWidth: 150 });
  /** @type {number[]} */
  const seeks = [];
  const marks = new NoteMarks({ track: /** @type {any} */ (track), roles, anchor: "about", body: "body", item: { type: "version", id: 9 }, clock: { start: 1000, fps: 10 }, duration: () => 10, seek: (f) => seeks.push(f), deps: /** @type {any} */ (deps) });
  push({ t: "view", ids: [1, 2] });
  await tick();
  assert.equal(marks.box.children.length, 1);
  const group = marks.box.children[0];
  assert.match(group.attrs.get("class"), /ct-note-mark--group/);
  assert.equal(group.attrs.get("aria-label"), "noteMarks.group");
  group.fire("click");
  group.fire("click");
  group.fire("click");
  assert.deepEqual(seeks, [1010, 1012, 1010]);
  marks.destroy();
});
