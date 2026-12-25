import { test } from "node:test";
import assert from "node:assert/strict";
import { ClientLive, CLOSE_SESSION_ENDED, LIVE_BRANDING_EVENT, RECONNECT_GRACE_MS } from "./client-live.js";

const g = /** @type {any} */ (globalThis);
g.location ??= { protocol: "http:", host: "localhost" };
g.window ??= new EventTarget();

/** A socket the test drives: what the page sent, and the server's side. */
class FakeSocket {
  readyState = 1;
  /** @type {any[]} */
  sent = [];
  /** @type {((e: { data: string }) => void) | null} */
  onmessage = null;
  /** @type {((e: { code: number }) => void) | null} */
  onclose = null;
  /** @param {string} data */
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  /** @param {unknown} msg */
  server(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  /** @param {number} code */
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const setup = (/** @type {{ status: number, body: any } | null} */ me = { status: 200, body: {} }) => {
  /** @type {FakeSocket[]} */
  const sockets = [];
  let clock = 0;
  const live = new ClientLive({
    socket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return /** @type {any} */ (s);
    },
    fetchMe: async () => me,
    now: () => clock,
  });
  return { live, sockets, tick: (/** @type {number} */ ms) => (clock += ms) };
};

test("a view subscribes from the REST body's seq and applies deltas by key", () => {
  const { live, sockets } = setup();
  /** @type {any[]} */
  const got = [];
  const body = { seq: 12, types: {}, container: { type: "playlist", id: 4 }, project: null, items: [{ id: 1, fields: { code: "a" } }, { id: 2, fields: { code: "b" } }] };
  const h = live.subscribe({ view: "container", type: "playlist", id: 4 }, body, (b, info) => got.push({ b, info }));
  assert.equal(live.state, "connecting");
  const ws = sockets[0];
  ws.server({ t: "hello" });
  assert.equal(live.state, "live");
  assert.deepEqual(ws.sent[0], { t: "sub", sub: "s1", view: "container", type: "playlist", id: 4, since: 12 });
  ws.server({ t: "view", sub: "s1", seq: 12, same: true });
  assert.equal(got.length, 0, "nothing changed since the GET");
  ws.server({ t: "delta", sub: "s1", seq: 15, set: { "item:2": { id: 2, fields: { code: "b2" } }, "item:3": { id: 3, fields: { code: "c" } } }, del: ["item:1"], order: ["item:3", "item:2"] });
  assert.deepEqual(got[0].b.items.map((/** @type {any} */ i) => [i.id, i.fields.code]), [[3, "c"], [2, "b2"]]);
  assert.deepEqual([...got[0].info.changed].sort(), ["item:1", "item:2", "item:3"]);
  assert.equal(live.subs.get("s1")?.seq, 15);
  h.stop();
  assert.deepEqual(ws.sent.at(-1), { t: "unsub", sub: "s1" });
  live.close();
});

test("a gone view ends; a reconnect asks again from the last position", async () => {
  const { live, sockets } = setup();
  let gone = 0;
  live.subscribe({ view: "feedback", type: "version", id: 9 }, { seq: 3, decision: null, notes: [] }, () => {}, () => gone++);
  live.subscribe({ view: "home" }, { seq: 3, user: null, types: {}, projects: [] }, () => {});
  sockets[0].server({ t: "hello" });
  sockets[0].server({ t: "delta", sub: "s2", seq: 8, set: { "project:1": { id: 1, fields: {} } }, del: [] });
  sockets[0].server({ t: "gone", sub: "s1" });
  assert.equal(gone, 1);
  assert.equal(live.subs.has("s1"), false);
  sockets[0].drop();
  await new Promise((r) => setImmediate(r));
  assert.equal(live.state, "reconnecting");
  live.wake();
  sockets[1].server({ t: "hello" });
  assert.deepEqual(sockets[1].sent, [{ t: "sub", sub: "s2", view: "home", since: 8 }]);
  live.close();
});

test("a lost connection is 'reconnecting' during the grace time and 'offline' only after it", async () => {
  const { live, sockets, tick } = setup(null);
  live.subscribe({ view: "home" }, { seq: 1, projects: [] }, () => {});
  sockets[0].server({ t: "hello" });
  sockets[0].drop();
  await new Promise((r) => setImmediate(r));
  assert.equal(live.state, "reconnecting");
  tick(RECONNECT_GRACE_MS - 1);
  live.wake();
  sockets[1].drop();
  await new Promise((r) => setImmediate(r));
  assert.equal(live.state, "reconnecting");
  tick(2);
  live.wake();
  assert.equal(live.state, "offline");
  sockets[2].server({ t: "hello" });
  assert.equal(live.state, "live");
  live.close();
});

test("an ended session signs the site out instead of reconnecting", async () => {
  const { live, sockets } = setup({ status: 401, body: null });
  let signedOut = 0;
  g.window.addEventListener("ct-unauthorized", () => signedOut++);
  live.subscribe({ view: "home" }, { seq: 1, projects: [] }, () => {});
  sockets[0].server({ t: "hello" });
  sockets[0].drop(CLOSE_SESSION_ENDED);
  await new Promise((r) => setImmediate(r));
  assert.equal(signedOut, 1);
  assert.equal(live.state, "idle");
  assert.equal(live.subs.size, 0);
  assert.equal(sockets.length, 1, "no reconnect");
});

test("a view the server failed to read is asked for again from where it was", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { live, sockets } = setup();
  live.subscribe({ view: "home" }, { seq: 4, projects: [] }, () => {});
  sockets[0].server({ t: "hello" });
  sockets[0].sent.length = 0;
  sockets[0].server({ t: "error", sub: "s1", retry: true, message: "the view could not be read" });
  assert.equal(sockets[0].sent.length, 0);
  t.mock.timers.tick(5000);
  assert.deepEqual(sockets[0].sent, [{ t: "sub", sub: "s1", view: "home", since: 4 }]);
  live.close();
});

test("the branding (ADR-0101) comes with hello and on change", () => {
  const { live, sockets } = setup();
  /** @type {any[]} */
  const got = [];
  live.addEventListener(LIVE_BRANDING_EVENT, (e) => got.push(/** @type {CustomEvent} */ (e).detail));
  live.subscribe({ view: "home" }, { seq: 1, projects: [] }, () => {});
  const ws = sockets[0];
  ws.server({ t: "hello", branding: { name: "Acme", color: null, colorText: null, logo: null } });
  ws.server({ t: "branding", branding: { name: "Acme Pictures", color: null, colorText: null, logo: null } });
  assert.deepEqual(got.map((b) => b.name), ["Acme", "Acme Pictures"]);
  live.close();
});
