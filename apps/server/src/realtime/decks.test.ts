import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DeckError, DeckRouter, IDEMPOTENCY_MS, MAX_PENDING_PER_DECK, RATE_LIMIT, type PresenceChange } from "./decks.ts";

class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  send(msg: unknown): void {
    this.sent.push(msg as Record<string, unknown>);
  }
  last(): Record<string, unknown> {
    return this.sent[this.sent.length - 1]!;
  }
}

const hello = (device: string, extra: Record<string, unknown> = {}) => ({ t: "deck", protocol: 1, device, name: "ws-01", version: "0.1.0", commands: ["launch", "set_context"], ...extra });
const TASK = { task: { type: "task", id: 7 } };

async function rejected(p: Promise<unknown>): Promise<DeckError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof DeckError, `expected a DeckError, got ${String(e)}`);
    return e;
  }
  assert.fail("expected the promise to reject");
}

describe("Deck router (ADR-0050)", () => {
  test("presence: register, list, a reconnect keeps since, close removes", () => {
    let now = 1_000_000;
    const router = new DeckRouter({ now: () => now });
    const changes: Array<[number, PresenceChange]> = [];
    router.onPresence((user, change) => changes.push([user, change]));
    const a = new FakeSocket();
    assert.equal(router.register(1, a, hello("device-aaaa")), null);
    assert.deepEqual(router.list(1).map((d) => [d.device, d.name, d.commands]), [["device-aaaa", "ws-01", ["launch", "set_context"]]]);
    assert.deepEqual(router.list(2), []);
    const since = router.list(1)[0]!.since;

    now += 5000;
    const b = new FakeSocket();
    router.register(1, b, hello("device-aaaa", { name: "renamed" }));
    assert.equal(router.list(1)[0]!.since, since);
    assert.equal(router.list(1)[0]!.name, "renamed");
    // The old socket closing does not take the Deck offline: it lives on the new socket now.
    router.unregister(1, a);
    assert.equal(router.list(1).length, 1);
    router.unregister(1, b);
    assert.deepEqual(router.list(1), []);
    assert.deepEqual(
      changes.map(([u, c]) => [u, c.upserted?.map((d) => d.device) ?? null, c.removed ?? null]),
      [
        [1, ["device-aaaa"], null],
        [1, ["device-aaaa"], null],
        [1, null, ["device-aaaa"]],
      ],
    );
  });

  test("refuses a bad hello and ignores unknown fields", () => {
    const router = new DeckRouter();
    const s = new FakeSocket();
    assert.match(router.register(1, s, hello("device-aaaa", { protocol: 2 }))!, /protocol 2/);
    assert.match(router.register(1, s, hello("short"))!, /device/);
    assert.match(router.register(1, s, hello("device-aaaa", { commands: "launch" }))!, /commands/);
    assert.equal(router.register(1, s, hello("device-aaaa", { future: true, commands: ["launch", "Bad Kind", 3] })), null);
    assert.deepEqual(router.list(1)[0]!.commands, ["launch"]);
  });

  test("installed software and features are optional, checked, and kept with the presence (ADR-0052)", () => {
    const router = new DeckRouter();
    const s = new FakeSocket();
    router.register(1, s, hello("device-aaaa"));
    assert.deepEqual([router.list(1)[0]!.features, router.list(1)[0]!.software], [[], null], "an older Deck says nothing");
    const software = [
      { key: "blender", versions: ["4.2.1", "4.2.1", null, "", 7] },
      { key: "Bad Key", versions: [] },
      { key: "blender", versions: ["dup"] },
      { key: "comper", versions: [], configured: true },
      "junk",
    ];
    router.register(1, s, hello("device-aaaa", { features: ["launch_entity", "Bad"], software }));
    const info = router.list(1)[0]!;
    assert.deepEqual(info.features, ["launch_entity"]);
    assert.deepEqual(info.software, [{ key: "blender", versions: ["4.2.1", null] }, { key: "comper", versions: [], configured: true }]);
    const many = Array.from({ length: 100 }, (_, i) => ({ key: `app_${i}`, versions: Array.from({ length: 40 }, (_, j) => `${j}.0`) }));
    router.register(1, s, hello("device-aaaa", { software: many }));
    assert.equal(router.list(1)[0]!.software!.length, 64);
    assert.equal(router.list(1)[0]!.software![0]!.versions.length, 16);
  });

  test("a record other than a task goes only to a Deck that takes it", async () => {
    const router = new DeckRouter();
    const old = new FakeSocket();
    router.register(1, old, hello("device-aaaa"));
    const shot = { entity: { type: "shot", id: 3 }, program: "maya" };
    assert.equal((await rejected(router.send(1, { kind: "launch", args: shot }))).code, "deck_unsupported");
    assert.equal(old.sent.length, 0);
    router.register(1, old, hello("device-aaaa", { features: ["launch_entity"] }));
    void router.send(1, { kind: "launch", args: shot }).catch(() => {});
    assert.deepEqual(old.last().args, shot);
    router.unregister(1, old);
  });

  test("sends to the only Deck and relays its answer", async () => {
    const router = new DeckRouter();
    const s = new FakeSocket();
    router.register(1, s, hello("device-aaaa"));
    const answer = router.send(1, { id: "cmd-00000001", kind: "launch", args: { ...TASK, program: "blender" } });
    assert.deepEqual(s.last(), { t: "command", id: "cmd-00000001", kind: "launch", args: { ...TASK, program: "blender" }, ttl: 30_000 });
    router.result(1, s, { t: "command_result", id: "cmd-00000001", ok: true, result: { pid: 42 } });
    assert.deepEqual(await answer, { id: "cmd-00000001", device: "device-aaaa", result: { pid: 42 } });
    assert.equal(router.pendingCount(), 0);
  });

  test("never delivers to another user's Deck, and ignores answers from other sockets", async () => {
    const router = new DeckRouter();
    const mine = new FakeSocket();
    const theirs = new FakeSocket();
    router.register(2, theirs, hello("device-bbbb"));
    assert.equal((await rejected(router.send(1, { kind: "launch", args: TASK }))).code, "deck_offline");
    assert.equal((await rejected(router.send(1, { device: "device-bbbb", kind: "launch", args: TASK }))).code, "deck_offline");
    assert.equal(theirs.sent.length, 0);

    router.register(1, mine, hello("device-aaaa"));
    const answer = router.send(1, { id: "cmd-00000002", kind: "set_context", args: TASK });
    // Another user's socket, and a different socket of the right user, cannot answer for it.
    router.result(2, theirs, { id: "cmd-00000002", ok: true, result: "forged" });
    router.result(1, new FakeSocket(), { id: "cmd-00000002", ok: true, result: "forged" });
    router.result(1, mine, { id: "cmd-00000002", ok: false, error: { code: "not_installed", message: "no blender" } });
    const e = await rejected(answer);
    assert.equal(e.status, 502);
    assert.equal(e.code, "deck_failed");
    assert.deepEqual(e.details, { code: "not_installed", message: "no blender" });
  });

  test("several Decks: the caller chooses; unsupported kinds are refused", async () => {
    const router = new DeckRouter();
    const a = new FakeSocket();
    const b = new FakeSocket();
    router.register(1, a, hello("device-aaaa"));
    router.register(1, b, hello("device-bbbb", { commands: ["launch"] }));
    const choose = await rejected(router.send(1, { kind: "launch", args: TASK }));
    assert.equal(choose.code, "deck_choose");
    assert.deepEqual((choose.details as { decks: Array<{ device: string }> }).decks.map((d) => d.device), ["device-aaaa", "device-bbbb"]);
    assert.equal((await rejected(router.send(1, { device: "device-bbbb", kind: "set_context", args: TASK }))).code, "deck_unsupported");
    void router.send(1, { device: "device-bbbb", kind: "launch", args: TASK }).catch(() => {});
    assert.equal(b.sent.length, 1);
    assert.equal(a.sent.length, 0);
    router.unregister(1, b);
  });

  test("a repeated id gets the first answer and is sent once", async () => {
    let now = 0;
    const router = new DeckRouter({ now: () => now });
    const s = new FakeSocket();
    router.register(1, s, hello("device-aaaa"));
    const first = router.send(1, { id: "cmd-00000003", kind: "launch", args: TASK });
    const again = router.send(1, { id: "cmd-00000003", kind: "launch", args: TASK });
    router.result(1, s, { id: "cmd-00000003", ok: true, result: 1 });
    assert.deepEqual(await first, await again);
    assert.deepEqual(await router.send(1, { id: "cmd-00000003", kind: "launch", args: TASK }), await first);
    assert.equal(s.sent.length, 1);
    // The same id for another command is refused, not answered with the first result.
    assert.equal((await rejected(router.send(1, { id: "cmd-00000003", kind: "launch", args: { task: { type: "task", id: 8 } } }))).code, "conflict");
    assert.equal(s.sent.length, 1);
    now += IDEMPOTENCY_MS + 1;
    void router.send(1, { id: "cmd-00000003", kind: "launch", args: TASK }).catch(() => {});
    assert.equal(s.sent.length, 2);
    router.unregister(1, s);
  });

  test("a closed Deck fails its waiting commands; limits apply", async () => {
    let now = 0;
    const router = new DeckRouter({ now: () => now });
    const s = new FakeSocket();
    router.register(1, s, hello("device-aaaa"));
    const waiting = Array.from({ length: MAX_PENDING_PER_DECK }, () => router.send(1, { kind: "launch", args: TASK }));
    assert.equal((await rejected(router.send(1, { kind: "launch", args: TASK }))).code, "rate_limited");
    router.unregister(1, s);
    for (const w of waiting) assert.equal((await rejected(w)).code, "deck_gone");
    assert.equal(router.pendingCount(), 0);

    router.register(1, s, hello("device-aaaa"));
    for (let i = MAX_PENDING_PER_DECK; i < RATE_LIMIT.count; i++) {
      void router.send(1, { kind: "set_context", args: TASK }).catch(() => {});
      router.result(1, s, { id: s.last().id, ok: true });
    }
    assert.equal((await rejected(router.send(1, { kind: "set_context", args: TASK }))).status, 429);
    now += RATE_LIMIT.windowMs + 1;
    const ok = router.send(1, { kind: "set_context", args: TASK });
    router.result(1, s, { id: s.last().id, ok: true, result: { type: "task", id: 7 } });
    assert.deepEqual((await ok).result, { type: "task", id: 7 });
  });

  test("times out", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const router = new DeckRouter();
    const s = new FakeSocket();
    router.register(1, s, hello("device-aaaa"));
    const answer = router.send(1, { kind: "set_context", args: TASK });
    t.mock.timers.tick(10_000);
    const e = await rejected(answer);
    assert.equal(e.status, 504);
    assert.equal(e.code, "deck_timeout");
    // A late answer is ignored.
    router.result(1, s, { id: s.last().id, ok: true });
  });
});
