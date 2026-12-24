// The webhook sender's network rules (ADR-0091 "Network safety"): addresses checked at connect time, no redirects,
// time and size limits; and the retry schedule.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { lookup } from "node:dns";
import type { AddressInfo } from "node:net";
import { guardedLookup, postJson, retryAfterSeconds } from "./http.ts";
import { parseAllowList, NO_ALLOW_LIST } from "./net.ts";
import { MAX_ATTEMPTS, retryDelay, RETRY_DELAYS_S } from "./deliver.ts";

/** A resolver answering fixed addresses for every name. */
const resolveTo = (...addresses: string[]) =>
  ((_host: string, _options: unknown, callback: (err: null, list: Array<{ address: string; family: number }>) => void) =>
    callback(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })))) as unknown as typeof lookup;

const lookupOnce = (fn: ReturnType<typeof guardedLookup>, all: boolean) =>
  new Promise<{ err: Error | null; address: unknown }>((resolve) =>
    (fn as unknown as (h: string, o: object, cb: (err: Error | null, address: unknown) => void) => void)("hooks.example.com", { all }, (err, address) => resolve({ err, address })),
  );

describe("webhook network rules", () => {
  let server: Server;
  let port = 0;

  before(async () => {
    server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" });
        res.end();
      } else if (req.url === "/slow") {
        // Never answers.
      } else if (req.url === "/big") {
        res.writeHead(200);
        res.end("x".repeat(100_000));
      } else {
        req.resume();
        req.on("end", () => {
          res.writeHead(503, { "Retry-After": "30" });
          res.end("busy");
        });
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  test("a name is refused when any of its addresses is private, unless the operator allowlisted it", async () => {
    const open = await lookupOnce(guardedLookup(NO_ALLOW_LIST, resolveTo("93.184.216.34")), false);
    assert.deepEqual([open.err, open.address], [null, "93.184.216.34"]);
    const all = await lookupOnce(guardedLookup(NO_ALLOW_LIST, resolveTo("93.184.216.34", "2606:2800:220:1::1")), true);
    assert.equal((all.address as unknown[]).length, 2);
    for (const bad of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::ffff:192.168.1.1", "fd00::1"]) {
      const r = await lookupOnce(guardedLookup(NO_ALLOW_LIST, resolveTo("93.184.216.34", bad)), false);
      assert.match(String(r.err?.message), /private or local address/, bad);
    }
    assert.equal((await lookupOnce(guardedLookup(parseAllowList("10.0.0.0/8"), resolveTo("10.1.2.3")), false)).err, null);
    assert.equal((await lookupOnce(guardedLookup(parseAllowList("hooks.example.com"), resolveTo("127.0.0.1")), false)).err, null);
  });

  test("the request connects only to checked addresses: a name resolving to this machine is refused", async () => {
    const r = await postJson(`https://hooks.example.com:${port}/`, "{}", {}, { allow: NO_ALLOW_LIST, resolve: resolveTo("127.0.0.1") });
    assert.equal(r.error, "refused_address");
    const literal = await postJson(`https://127.0.0.1:${port}/`, "{}", {}, { allow: NO_ALLOW_LIST });
    assert.equal(literal.error, "refused_address");
    const v6 = await postJson("https://[::1]/", "{}", {}, { allow: NO_ALLOW_LIST });
    assert.equal(v6.error, "refused_address");
  });

  test("http:// only to an allowlisted target; no credentials in the URL", async () => {
    assert.equal((await postJson(`http://hooks.example.com:${port}/`, "{}", {}, { allow: NO_ALLOW_LIST, resolve: resolveTo("93.184.216.34") })).error, "bad_url");
    assert.equal((await postJson("https://u:p@hooks.example.com/", "{}", {}, { allow: NO_ALLOW_LIST })).error, "bad_url");
    assert.equal((await postJson("not a url", "{}", {}, { allow: NO_ALLOW_LIST })).error, "bad_url");
    const ok = await postJson(`http://127.0.0.1:${port}/`, "{}", {}, { allow: parseAllowList("127.0.0.1") });
    assert.deepEqual([ok.status, ok.body, ok.retryAfter], [503, "busy", 30]);
  });

  test("redirects are answers, never followed; slow receivers time out; long answers are cut", async () => {
    const allow = parseAllowList("127.0.0.1");
    const redirect = await postJson(`http://127.0.0.1:${port}/redirect`, "{}", {}, { allow });
    assert.equal(redirect.status, 302);
    const slow = await postJson(`http://127.0.0.1:${port}/slow`, "{}", {}, { allow, limits: { totalMs: 300 } });
    assert.equal(slow.error, "timeout");
    assert.ok(slow.ms >= 250 && slow.ms < 2000, String(slow.ms));
    const big = await postJson(`http://127.0.0.1:${port}/big`, "{}", {}, { allow });
    assert.equal(big.status, 200);
    assert.equal(big.body!.length, 2048);
    const tooLarge = await postJson(`http://127.0.0.1:${port}/`, "x".repeat(300 * 1024), {}, { allow });
    assert.equal(tooLarge.error, "too_large");
  });

  test("retries follow the schedule with jitter; Retry-After is honoured up to an hour; the eighth attempt is the last", () => {
    assert.equal(MAX_ATTEMPTS, 8);
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      const base = RETRY_DELAYS_S[n - 1]!;
      assert.equal(retryDelay(n, { status: 500 }, () => 0), Math.round(base * 0.9));
      assert.equal(retryDelay(n, { status: 500 }, () => 1), Math.round(base * 1.1));
    }
    assert.equal(retryDelay(MAX_ATTEMPTS, { status: 500 }), null);
    assert.equal(retryDelay(1, { status: 429, retryAfter: 120 }), 120);
    assert.equal(retryDelay(1, { status: 503, retryAfter: 99_999 }), 3600);
    assert.equal(retryAfterSeconds("17"), 17);
    assert.equal(retryAfterSeconds(new Date(Date.now() + 60_000).toUTCString()) !== undefined, true);
    assert.equal(retryAfterSeconds("soon"), undefined);
  });
});
