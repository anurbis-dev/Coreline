// Connected programs in Deck's window: the merge by id, the event stream parser, and the order "stream first, then
// the list" against a stand-in agent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { applyProgramChange, ProgramsFeed, sseParser } from "./programs.js";

/**
 * @param {string} id
 * @param {string} startedAt
 * @param {Partial<import("./programs.js").Program>} [extra]
 * @returns {import("./programs.js").Program}
 */
const program = (id, startedAt, extra = {}) => ({ id, program: "blender", version: "4.2", pid: 1, project: 7, task: null, startedAt, lastSeen: startedAt, ...extra });

test("applyProgramChange upserts and removes by id, oldest first, without changing its input", () => {
  const a = program("a", "2026-01-01T00:00:01Z");
  const b = program("b", "2026-01-01T00:00:02Z");
  const list = applyProgramChange([], { upserted: [b, a] });
  assert.deepEqual(list.map((p) => p.id), ["a", "b"]);
  const moved = applyProgramChange(list, { upserted: [{ ...a, task: { type: "task", id: 9 } }], removed: ["b"] });
  assert.deepEqual(moved.map((p) => p.id), ["a"]);
  assert.deepEqual(moved[0]?.task, { type: "task", id: 9 });
  assert.equal(list.length, 2, "the input list is not changed");
  assert.deepEqual(applyProgramChange(moved, { removed: ["unknown"] }), moved);
  assert.deepEqual(applyProgramChange(moved, {}), moved);
});

test("sseParser handles events split across chunks, CRLF, comments and multi-line data", () => {
  const parse = sseParser();
  assert.deepEqual(parse("event: hello\ndata: {\"seq\":1}\n\n: ping\n\nevent: prog"), [{ event: "hello", data: '{"seq":1}' }]);
  assert.deepEqual(parse("rams\r\ndata: {\"removed\":[\"a\"]}\r\n\r\n"), [{ event: "programs", data: '{"removed":["a"]}' }]);
  assert.deepEqual(parse("data: one\ndata: two\n\n"), [{ event: "message", data: "one\ntwo" }]);
  assert.deepEqual(parse(": only a comment\n\n"), []);
});

test("the feed opens the stream before reading the list, and applies changes that came in between", async () => {
  const a = program("a", "2026-01-01T00:00:01Z");
  const b = program("b", "2026-01-01T00:00:02Z");
  /** @type {import("node:http").ServerResponse | null} */
  let stream = null;
  /** @type {string[]} */
  const order = [];
  const server = createServer((req, res) => {
    if (req.headers["x-coreline-agent-token"] !== "tok") return void res.writeHead(401).end();
    order.push(req.url ?? "");
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: hello\ndata: {"seq":0}\n\n');
      // Between the stream opening and the list: program b connects.
      res.write(`event: programs\ndata: ${JSON.stringify({ upserted: [b], removed: [] })}\n\n`);
      stream = res;
      return;
    }
    if (req.url === "/programs") {
      // Answered a moment later, so the change above is already in.
      setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ programs: [a] })), 100);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  /** @type {string[][]} */
  const lists = [];
  let ended = false;
  /** @type {Array<number | null>} */
  const software = [];
  let schemas = 0;
  const feed = new ProgramsFeed({ base: `http://127.0.0.1:${port}`, token: "tok", onList: (list) => lists.push(list.map((p) => p.id)), onSoftware: (p) => software.push(p), onSchema: () => schemas++, onEnd: () => (ended = true) });
  try {
    await feed.start();
    assert.deepEqual(order, ["/events", "/programs"]);
    assert.deepEqual(lists, [["a", "b"]]);
    const s = /** @type {import("node:http").ServerResponse} */ (/** @type {unknown} */ (stream));
    s.write(`event: change\ndata: {"records":[],"removed":[]}\n\nevent: programs\ndata: ${JSON.stringify({ upserted: [], removed: ["a"] })}\n\n`);
    for (let i = 0; i < 50 && lists.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(lists, [["a", "b"], ["b"]]);
    s.write(`event: software
data: {"project":7}

event: software
data: {"project":null}

`);
    for (let i = 0; i < 50 && software.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(software, [7, null]);
    // The agent dropped its schema copy (ADR-0120): type names are read again.
    s.write(`event: schema\ndata: {"language":"ru"}\n\n`);
    for (let i = 0; i < 50 && schemas < 1; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(schemas, 1);
    // The agent stopped: the feed ends by itself.
    s.end();
    for (let i = 0; i < 50 && !ended; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(ended, true);
  } finally {
    feed.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});
