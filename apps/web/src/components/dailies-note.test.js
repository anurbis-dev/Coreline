// The dailies note box under fast item switches (ADR-0066, ADR-0113): a note always goes on the item it was typed for,
// and the head never shows another item's context or frame. Runs on a small fake DOM: the box only builds elements,
// sets attributes and text, and listens to its textarea.

import { test } from "node:test";
import assert from "node:assert/strict";

class FakeNode {
  /** @param {string} tag */
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    /** @type {any[]} */
    this.children = [];
    /** @type {Map<string, string>} */
    this.attrs = new Map();
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map();
    this.text = "";
    this.value = "";
    this.disabled = false;
    this.hidden = false;
    this.title = "";
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }
  /** @param {string} n @param {string} v */
  setAttribute(n, v) {
    this.attrs.set(n, v);
    if (n === "disabled") this.disabled = true;
    if (n === "hidden") this.hidden = true;
  }
  /** @param {string} n */
  getAttribute(n) {
    return this.attrs.get(n) ?? null;
  }
  /** @param {string} n */
  removeAttribute(n) {
    this.attrs.delete(n);
  }
  /** @param {any} c */
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  replaceChildren() {
    this.children = [];
    this.text = "";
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
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(fn);
  }
  /** @param {Event} e */
  dispatchEvent(e) {
    for (const fn of this.listeners.get(e.type) ?? []) fn(e);
    return true;
  }
  focus() {}
  /** @param {number} a @param {number} b */
  setSelectionRange(a, b) {
    this.selectionStart = a;
    this.selectionEnd = b;
  }
}

class FakeText {
  /** @param {string} t */
  constructor(t) {
    this.textContent = t;
  }
}

/** @type {any} */ (globalThis).document = {
  createElement: (/** @type {string} */ tag) => new FakeNode(tag),
  createTextNode: (/** @type {string} */ t) => new FakeText(t),
  addEventListener() {},
  removeEventListener() {},
  visibilityState: "visible",
};
/** @type {any} */ (globalThis).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

const { DailiesNote } = await import("./dailies-note.js");

const schema = {
  version: 1,
  statusLists: {},
  entityTypes: [
    {
      key: "note",
      fields: [
        { key: "subject", type: "text" },
        { key: "status", type: "status" },
        { key: "body", type: "longtext" },
        { key: "reply_to", type: "entity", targets: ["note"] },
        { key: "author", type: "entity", targets: ["person"] },
        { key: "about", type: "entity", targets: ["version"] },
        { key: "playlist", type: "entity", targets: ["playlist"] },
      ],
    },
  ],
};

const V = (/** @type {number} */ id) => ({ type: "version", id });
const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * A server whose note saves can be held, so a save is still running while the screening moves on.
 */
function fakeServer() {
  /** @type {{ about: number | null, body: string, id: number }[]} */
  const saved = [];
  /** @type {(() => void)[]} */
  const held = [];
  let hold = false;
  let nextId = 100;
  /** @type {Map<number, { id: number, version: number, about: number }>} */
  const notes = new Map();
  const api = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
    if (method === "POST" && path === "/query") return { records: [] };
    if (method === "POST" && path === "/batch") {
      if (hold) await new Promise((r) => held.push(() => r(undefined)));
      const op = body.ops[0];
      if (op.op === "create") {
        const id = nextId++;
        notes.set(id, { id, version: 1, about: op.fields.about.id });
        saved.push({ about: op.fields.about.id, body: op.fields.body, id });
        return { records: [{ id, version: 1 }] };
      }
      const n = /** @type {{ id: number, version: number, about: number }} */ (notes.get(op.id));
      n.version++;
      saved.push({ about: n.about, body: op.fields.body, id: n.id });
      return { records: [{ id: n.id, version: n.version }] };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return {
    saved,
    api,
    holdSaves: (/** @type {boolean} */ on) => (hold = on),
    release: () => held.splice(0).forEach((r) => r()),
  };
}

/** @param {ReturnType<typeof fakeServer>} server */
const makeBox = (server) =>
  new DailiesNote({
    list: { type: "playlist", id: 1 },
    listName: "Dailies",
    projectId: 3,
    session: "2026-12-28",
    deps: { api: /** @type {any} */ (server.api), subscribe: () => () => {}, loadSchema: async () => /** @type {any} */ (schema), author: () => ({ type: "person", id: 7 }) },
  });

/** @param {any} box @param {string} text */
const type = (box, text) => {
  box.area.value = text;
  box.area.dispatchEvent(new Event("input"));
};

test("switching items fast: each note lands on the item it was typed for, none on an item passed over", async () => {
  const server = fakeServer();
  const box = makeBox(server);
  await box.show(V(1), "v001");
  assert.equal(box.area.disabled, false);
  type(box, "Edge flicker on the left");
  // The save of item 1 is slow; the reviewer steps twice before it answers.
  server.holdSaves(true);
  const toTwo = box.show(V(2), "v002");
  const toThree = box.show(V(3), "v003");
  // Nothing can be typed while the leaving item's text is on its way.
  assert.equal(box.area.disabled, true);
  await tick();
  server.release();
  server.holdSaves(false);
  await Promise.all([toTwo, toThree]);
  assert.deepEqual(box.item, V(3));
  assert.equal(box.area.value, "");
  type(box, "Good to go");
  assert.equal(await box.flush(), true);
  assert.deepEqual(
    server.saved.map((s) => [s.about, s.body]),
    [
      [1, "Edge flicker on the left"],
      [3, "Good to go"],
    ],
  );
  box.destroy();
});

test("a later edit of an item's note updates that item's note, after visiting others", async () => {
  const server = fakeServer();
  const box = makeBox(server);
  await box.show(V(1), "v001");
  type(box, "First");
  await box.show(V(2), "v002");
  type(box, "Second");
  await box.show(V(1), "v001");
  // The note of item 1 was found again by its links on the server: an empty query here, so a new note is made;
  // what matters is the item each write names.
  type(box, "First, more");
  await box.flush();
  for (const s of server.saved) assert.ok((s.body.startsWith("First") && s.about === 1) || (s.body === "Second" && s.about === 2), JSON.stringify(s));
  box.destroy();
});

test("the head shows only the context and frame of the item the text goes on", async () => {
  const server = fakeServer();
  const box = makeBox(server);
  await box.show(V(1), "v001");
  box.setContext(V(1), { name: "sh010_comp_v001", typeLabel: "Version", parents: [{ field: "Shot", name: "sh010" }], take: 1, position: "1 / 3" });
  assert.match(box.title.textContent, /sh010_comp_v001/);
  assert.match(box.meta.textContent, /^Version · Shot sh010 · \S+ · 1 \/ 3$/);
  box.setFrame(V(1), { tag: "f12" });
  assert.equal(box.frameBtn.hidden, false);
  assert.equal(box.frameTag.textContent, "f12");

  await box.show(V(2), "v002");
  // Item 1's late context and frame (its record read, a timeupdate) never show on item 2.
  box.setContext(V(1), { name: "sh010_comp_v001 (late)", typeLabel: "Version" });
  box.setFrame(V(1), { tag: "f99" });
  assert.equal(box.title.textContent, "v002");
  assert.equal(box.frameBtn.hidden, true);
  box.insertFrame();
  assert.equal(box.area.value, "");

  // Back on item 1: its context, kept, shows again.
  await box.show(V(1), "v001");
  assert.match(box.title.textContent, /late/);
  box.setFrame(V(1), { tag: "f40" });
  box.area.value = "Fix";
  box.area.selectionStart = box.area.selectionEnd = 3;
  box.insertFrame();
  assert.equal(box.area.value, "Fix f40 ");
  await box.flush();
  assert.deepEqual(server.saved.at(-1), { about: 1, body: "Fix f40 ", id: server.saved.at(-1)?.id });
  box.destroy();
});

test("a note's frame (ADR-0123): the frame on screen when started paused, set, ranged, cleared, and seeked", async () => {
  /** @type {any[]} */
  const ops = [];
  let nextId = 200;
  const api = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
    if (method === "POST" && path === "/query") return { records: [] };
    if (method === "POST" && path === "/batch") {
      const op = body.ops[0];
      ops.push(op);
      return { records: [{ id: op.op === "create" ? nextId++ : op.id, version: (op.version ?? 0) + 1 }] };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const framed = { ...schema, entityTypes: [{ ...schema.entityTypes[0], fields: [...schema.entityTypes[0].fields, { key: "frame", type: "number" }, { key: "frame_end", type: "number" }] }] };
  /** @type {[object, number][]} */
  const seeks = [];
  const box = new DailiesNote({
    list: { type: "playlist", id: 1 },
    listName: "Dailies",
    projectId: 3,
    session: "2026-12-29",
    seek: (item, frame) => seeks.push([item, frame]),
    deps: {
      api: /** @type {any} */ (api),
      subscribe: () => () => {},
      loadSchema: async () => /** @type {any} */ (framed),
      author: () => ({ type: "person", id: 7 }),
      frameRoles: async () => ({ type: "note", frame: "frame", frameEnd: "frame_end", startFrame: { version: "first_frame" } }),
    },
  });
  await box.show(V(1), "v001");
  assert.equal(box.rangeRow.hidden, false);
  // Playing: typing gives the note no frame.
  box.setFrame(V(1), { tag: "f10", source: 1011, paused: false, fps: 24 });
  type(box, "Overall too warm");
  assert.equal(box.range.frame, null);
  await box.flush();
  assert.equal(ops[0].op, "create");
  assert.equal("frame" in ops[0].fields, false, "no frame field sent while none is set");
  await box.show(V(2), "v002");
  // Paused on frame 1012: the new note takes it, saved with the text.
  box.setFrame(V(2), { tag: "f11", source: 1012, paused: true, fps: 24 });
  type(box, "Flicker on the left");
  assert.deepEqual(box.range, { frame: 1012, end: null });
  assert.match(box.rangeBtn.textContent, /^1012 · 00:00:42:04$/);
  await box.flush();
  assert.equal(ops[1].fields.frame, 1012);
  assert.equal(ops[1].fields.frame_end, null);
  // Later frames do not move it; "End here" before the start swaps the two into a range.
  box.setFrame(V(2), { tag: "f2", source: 1003, paused: true, fps: 24 });
  type(box, "Flicker on the left, and right");
  assert.deepEqual(box.range, { frame: 1012, end: null });
  box.setRange("end");
  assert.deepEqual(box.range, { frame: 1003, end: 1012 });
  await box.flush();
  assert.deepEqual([ops[2].op, ops[2].fields.frame, ops[2].fields.frame_end], ["update", 1003, 1012]);
  // The frame seeks the player; a text-only edit sends no frame fields again.
  box.seekToRange();
  assert.deepEqual(seeks, [[V(2), 1003]]);
  type(box, "Flicker on both sides");
  await box.flush();
  assert.equal("frame" in ops[3].fields, false);
  // Cleared, it stays cleared while typing on.
  box.setRange("clear");
  type(box, "Flicker on both sides.");
  await box.flush();
  assert.deepEqual([ops[4].fields.frame, ops[4].fields.frame_end], [null, null]);
  assert.equal(box.range.frame, null);
  // A frame of another item is never used.
  box.setFrame(V(9), { tag: "f1", source: 1, paused: true, fps: 24 });
  assert.equal(box.setBtn.disabled, true);
  box.destroy();
});

test("without frame fields the box shows no frame row", async () => {
  const server = fakeServer();
  const box = new DailiesNote({
    list: { type: "playlist", id: 1 },
    listName: "Dailies",
    projectId: 3,
    session: "2026-12-29",
    deps: { api: /** @type {any} */ (server.api), subscribe: () => () => {}, loadSchema: async () => /** @type {any} */ (schema), author: () => ({ type: "person", id: 7 }), frameRoles: async () => ({ type: "note", frame: "frame", frameEnd: null, startFrame: {} }) },
  });
  await box.show(V(1), "v001");
  assert.equal(box.rangeRow.hidden, true, "the project's note type has no frame field");
  box.destroy();
});
