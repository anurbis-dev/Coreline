// Connected programs (ADR-0047): plugins register with the agent, heartbeat, say goodbye, and expire when they go silent.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { AgentCache } from "./cache.ts";
import { Sync } from "./sync.ts";
import { startLocalApi, TOKEN_HEADER } from "./local-api.ts";
import { EXPIRE_MS, HEARTBEAT_MS, MAX_PROGRAMS, parseProgram, ProgramRegistry, type ProgramChange } from "./programs.ts";

const blender = { id: "b-1", program: "blender", version: "4.2.1", pid: 4242 };

describe("connected programs registry", () => {
  test("validates what a plugin sends", () => {
    assert.deepEqual(parseProgram(blender), { ...blender, project: null, task: null });
    assert.deepEqual(parseProgram({ id: "x", program: "maya", task: { type: "task", id: 5 }, project: 2, extra: "ignored" }), {
      id: "x",
      program: "maya",
      version: null,
      pid: null,
      project: 2,
      task: { type: "task", id: 5 },
    });
    for (const bad of [
      {},
      { id: "../etc", program: "blender" },
      { id: "a".repeat(65), program: "blender" },
      { id: "a", program: "Blender" },
      { id: "a", program: "" },
      { id: "a", program: "blender", version: 4 },
      { id: "a", program: "blender", version: "x".repeat(65) },
      { id: "a", program: "blender", version: "4.2\n" },
      { id: "a", program: "blender", pid: -1 },
      { id: "a", program: "blender", pid: 1.5 },
      { id: "a", program: "blender", project: "1" },
      { id: "a", program: "blender", task: { type: "task" } },
      { id: "a", program: "blender", task: [] },
      { id: "a", program: "blender", task: "task 5" },
    ]) {
      assert.equal(typeof parseProgram(bad as Record<string, unknown>), "string", JSON.stringify(bad));
    }
  });

  test("a heartbeat refreshes, a field change is announced, silence expires, goodbye removes", () => {
    let now = Date.parse("2026-12-01T10:00:00Z");
    const changes: ProgramChange[] = [];
    const reg = new ProgramRegistry({ now: () => now, onChange: (c) => changes.push(c) });
    const input = parseProgram(blender);
    assert.ok(typeof input !== "string");
    reg.put(input);
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.upserted[0]!.lastSeen, "2026-12-01T10:00:00.000Z");

    now += HEARTBEAT_MS;
    const again = reg.put(input);
    assert.equal(changes.length, 1, "a heartbeat that changes nothing is not announced");
    assert.equal(again.startedAt, "2026-12-01T10:00:00.000Z");
    assert.equal(again.lastSeen, "2026-12-01T10:00:15.000Z");

    reg.put({ ...input, task: { type: "task", id: 9 } });
    assert.equal(changes.length, 2);
    assert.deepEqual(changes[1]!.upserted[0]!.task, { type: "task", id: 9 });

    now += EXPIRE_MS;
    assert.equal(reg.list().length, 1, "exactly three intervals is still alive");
    now += 1;
    assert.deepEqual(reg.list(), []);
    assert.deepEqual(changes[2], { upserted: [], removed: ["b-1"] });

    reg.put(input);
    assert.equal(reg.remove("b-1"), true);
    assert.equal(reg.remove("b-1"), false);
    assert.deepEqual(changes.at(-1), { upserted: [], removed: ["b-1"] });
  });

  test("the registry has a size limit for new ids only", () => {
    const reg = new ProgramRegistry();
    for (let i = 0; i < MAX_PROGRAMS; i++) reg.put({ id: `p${i}`, program: "blender", version: null, pid: null, project: null, task: null });
    assert.throws(() => reg.put({ id: "one-more", program: "blender", version: null, pid: null, project: null, task: null }));
    reg.put({ id: "p0", program: "blender", version: "4.2", pid: null, project: null, task: null });
  });
});

describe("connected programs routes", () => {
  const TOKEN = "local-test-token";
  const headers = { [TOKEN_HEADER]: TOKEN };

  const local = async (now: () => number) => {
    const dir = await mkdtemp(join(tmpdir(), "agent-programs-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    const sync = new Sync({ server: "http://127.0.0.1:9", token: "unused", views: [], cache });
    const api = await startLocalApi({ cache, sync, port: 0, token: TOKEN, contextPath: join(dir, "context.json"), now });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    return { api, cache, base };
  };

  /** Collects `event: programs` from /events until `count` arrived. */
  const follow = (base: string) => {
    const seen: ProgramChange[] = [];
    let hello = false;
    let wake: (() => void) | null = null;
    const req = request(`${base}/events`, { headers }, (res) => {
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event === "hello") hello = true;
          if (event === "programs" && data) seen.push(JSON.parse(data) as ProgramChange);
          wake?.();
        }
      });
    });
    req.end();
    const open = async () => {
      for (let i = 0; i < 100 && !hello; i++) await new Promise<void>((r) => ((wake = r), setTimeout(r, 50)));
      assert.ok(hello, "the event stream did not open");
    };
    const until = async (count: number) => {
      for (let i = 0; i < 100 && seen.length < count; i++) await new Promise<void>((r) => ((wake = r), setTimeout(r, 50)));
      assert.ok(seen.length >= count, `expected ${count} programs events, got ${seen.length}`);
    };
    return { seen, open, until, close: () => req.destroy() };
  };

  test("register, list, heartbeat, change, expire, and goodbye, with live events", async () => {
    let now = Date.parse("2026-12-01T10:00:00Z");
    const { api, cache, base } = await local(() => now);
    cache.putRecords([{ type: "task", id: 7, version: 1, fields: { name: "anim", project: { type: "project", id: 3 } } }]);
    const events = follow(base);
    const post = (body: unknown) => fetch(`${base}/programs`, { method: "POST", headers, body: JSON.stringify(body) });
    try {
      await events.open();

      const first = await post({ ...blender, project: 1 });
      assert.equal(first.status, 200);
      const answer = (await first.json()) as { program: { project: number }; heartbeatMs: number; expiresMs: number };
      assert.equal(answer.heartbeatMs, HEARTBEAT_MS);
      assert.equal(answer.expiresMs, EXPIRE_MS);
      assert.equal(answer.program.project, 1);
      await events.until(1);

      // The task's cached project wins over what the plugin sent.
      now += HEARTBEAT_MS;
      const moved = (await (await post({ ...blender, project: 1, task: { type: "task", id: 7 } })).json()) as { program: { project: number } };
      assert.equal(moved.program.project, 3);
      await events.until(2);
      assert.deepEqual(events.seen[1]!.upserted[0]!.task, { type: "task", id: 7 });

      const listed = (await (await fetch(`${base}/programs`, { headers })).json()) as { programs: Array<{ id: string; lastSeen: string; startedAt: string }> };
      assert.deepEqual(
        listed.programs.map((p) => [p.id, p.startedAt, p.lastSeen]),
        [["b-1", "2026-12-01T10:00:00.000Z", "2026-12-01T10:00:15.000Z"]],
      );

      await post({ id: "m-1", program: "maya", version: "2025" });
      await events.until(3);
      const gone = await fetch(`${base}/programs/m-1`, { method: "DELETE", headers });
      assert.deepEqual(await gone.json(), { removed: true });
      await events.until(4);
      assert.deepEqual(events.seen[3], { upserted: [], removed: ["m-1"] });

      now += EXPIRE_MS + 1;
      assert.deepEqual(((await (await fetch(`${base}/programs`, { headers })).json()) as { programs: unknown[] }).programs, []);
      await events.until(5);
      assert.deepEqual(events.seen[4], { upserted: [], removed: ["b-1"] });
    } finally {
      events.close();
      await api.close();
      cache.close();
    }
  });

  test("refuses bad input, missing tokens, and browsers", async () => {
    const { api, cache, base } = await local(Date.now);
    try {
      const post = (body: string, extra: Record<string, string> = headers) => fetch(`${base}/programs`, { method: "POST", headers: extra, body });
      assert.equal((await post(JSON.stringify({ id: "a/b", program: "blender" }))).status, 400);
      assert.equal((await post("not json")).status, 400);
      assert.equal((await post(JSON.stringify({ ...blender, version: "x".repeat(5000) }))).status, 400, "an oversized body is cut and refused");
      assert.equal((await post(JSON.stringify(blender), {})).status, 401);
      assert.equal((await post(JSON.stringify(blender), { ...headers, origin: "https://evil.example" })).status, 403);
      assert.equal((await fetch(`${base}/programs/b-1`, { method: "DELETE" })).status, 401);
      assert.deepEqual(await (await fetch(`${base}/programs/unknown`, { method: "DELETE", headers })).json(), { removed: false });
      assert.equal((await fetch(`${base}/programs/%E0%A4%A`, { method: "DELETE", headers })).status, 400);
    } finally {
      await api.close();
      cache.close();
    }
  });
});
