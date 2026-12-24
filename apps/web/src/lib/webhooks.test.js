import { test } from "node:test";
import assert from "node:assert/strict";
import { attemptOutcome, cleanDefinition, deliveryStatus, errorPart, errorsByPart, hookStatus, prettyBody, urlHost, waitingForWorker, WORKER_GRACE_MS } from "./webhooks.js";

/** @param {Record<string, any>} extra @returns {any} */
const hook = (extra) => ({
  id: 1,
  key: "k",
  name: "K",
  description: "",
  url: "https://example.com/x",
  runAs: null,
  definition: { types: ["shot"], ops: ["update"] },
  enabled: true,
  disabledReason: null,
  state: "active",
  broken: null,
  secretUnreadable: false,
  rotation: null,
  failingSince: null,
  consecutiveFailures: 0,
  version: 1,
  createdAt: "",
  updatedAt: "",
  ...extra,
});

/** @param {Record<string, any>} extra @returns {any} */
const delivery = (extra) => ({ id: "d", hook: "k", seq: 1, type: "shot", recordId: 1, op: "update", state: "pending", attempts: 0, nextAttemptAt: null, last: null, createdAt: "", updatedAt: "", ...extra });

test("urlHost: the host and a port when one is given, the text when it is not a URL", () => {
  assert.equal(urlHost("https://hooks.example.com/a/b?c=1"), "hooks.example.com");
  assert.equal(urlHost("https://hooks.example.com:8443/a"), "hooks.example.com:8443");
  assert.equal(urlHost("not a url"), "not a url");
});

test("hookStatus: says what is true, most pressing first, with the reason and what to do", () => {
  assert.deepEqual(hookStatus(hook({})), { badge: "webhooks.state.active", tone: "on", why: null });
  assert.deepEqual(hookStatus(hook({ state: "disabled", enabled: false, disabledReason: "manual" })), { badge: "webhooks.state.disabled", tone: "off", why: null });
  assert.deepEqual(hookStatus(hook({ state: "disabled", enabled: false, disabledReason: "gone" })).why, { key: "webhooks.disabledWhy.gone" });
  assert.equal(hookStatus(hook({ state: "disabled", enabled: false, disabledReason: "backlog" })).badge, "webhooks.state.autoDisabled");
  assert.deepEqual(hookStatus(hook({ state: "broken", broken: "no type" })).why, { key: "webhooks.brokenWhy", params: { reason: "no type" } });
  assert.equal(hookStatus(hook({ state: "secret_unreadable" })).badge, "webhooks.state.secretUnreadable");
  assert.deepEqual(hookStatus(hook({ state: "failing", failingSince: "2026-12-24T10:00:00Z", consecutiveFailures: 3 })).why, {
    key: "webhooks.failingWhy",
    params: { since: "2026-12-24T10:00:00Z", count: 3 },
  });
});

test("waitingForWorker: only a pending delivery overdue by more than the sweep's grace", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const due = (/** @type {number} */ ms) => new Date(now - ms).toISOString();
  assert.equal(waitingForWorker(delivery({ nextAttemptAt: due(WORKER_GRACE_MS + 1000) }), now), true);
  assert.equal(waitingForWorker(delivery({ nextAttemptAt: due(30_000) }), now), false);
  assert.equal(waitingForWorker(delivery({ state: "delivered", nextAttemptAt: due(WORKER_GRACE_MS * 10) }), now), false);
  assert.equal(waitingForWorker(delivery({ nextAttemptAt: null }), now), false);
  // A turned-off hook's deliveries wait on purpose.
  assert.equal(waitingForWorker(delivery({ nextAttemptAt: due(WORKER_GRACE_MS * 10) }), now, false), false);
});

test("deliveryStatus: queued, retrying with the time, waiting for the worker, and the final states", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  assert.equal(deliveryStatus(delivery({ nextAttemptAt: new Date(now).toISOString() }), now).key, "webhooks.delivery.queued");
  const retry = deliveryStatus(delivery({ attempts: 2, nextAttemptAt: new Date(now + 60_000).toISOString() }), now);
  assert.equal(retry.key, "webhooks.delivery.retrying");
  assert.equal(retry.params?.count, 2);
  assert.equal(deliveryStatus(delivery({ nextAttemptAt: new Date(now - WORKER_GRACE_MS * 2).toISOString() }), now).key, "webhooks.delivery.waitingWorker");
  assert.equal(deliveryStatus(delivery({ state: "delivered" }), now).tone, "on");
  assert.deepEqual(deliveryStatus(delivery({ state: "failed", attempts: 8 }), now), { key: "webhooks.delivery.failed", params: { count: 8 }, tone: "danger" });
  assert.equal(deliveryStatus(delivery({ state: "failed", op: "ping", attempts: 1 }), now).key, "webhooks.delivery.testFailed");
  assert.equal(deliveryStatus(delivery({ state: "cancelled" }), now).key, "webhooks.delivery.cancelled");
  assert.equal(deliveryStatus(delivery({ nextAttemptAt: new Date(now - WORKER_GRACE_MS * 2).toISOString() }), now, false).key, "webhooks.delivery.paused");
  assert.equal(deliveryStatus(delivery({ state: "delivered" }), now, false).key, "webhooks.delivery.delivered");
});

test("attemptOutcome: an HTTP status, or the kind of failure", () => {
  assert.deepEqual(attemptOutcome({ status: 204 }), { text: "204", ok: true });
  assert.deepEqual(attemptOutcome({ status: 500 }), { text: "500", ok: false });
  assert.deepEqual(attemptOutcome({ error: "dns" }), { key: "webhooks.error.dns", ok: false });
  assert.deepEqual(attemptOutcome({ error: "something_new" }), { key: "webhooks.error.other", ok: false });
});

test("errorPart and errorsByPart: server pointers land beside the part of the editor they name", () => {
  assert.deepEqual(errorPart("/url"), { part: "url" });
  assert.deepEqual(errorPart("/run_as"), { part: "run_as" });
  assert.deepEqual(errorPart("/types/1"), { part: "types" });
  assert.deepEqual(errorPart("/filter/shot/and/0/value"), { part: "filter", type: "shot" });
  assert.deepEqual(errorPart("/filter"), { part: "filter" });
  assert.deepEqual(errorPart("/whatever"), { part: "definition" });
  assert.deepEqual(errorPart(""), { part: "definition" });
  const grouped = errorsByPart({
    errors: [
      { at: "/types/0", message: '"x" is not an entity type the service user may see' },
      { at: "/filter/shot/value", message: "not a status" },
      { at: "/filter/shot", message: "bad" },
      { at: "/url", message: "https only" },
      { nonsense: true },
    ],
  });
  assert.deepEqual([...grouped.keys()], ["types", "filter:shot", "url"]);
  assert.deepEqual(grouped.get("filter:shot"), ["value: not a status", "bad"]);
  assert.deepEqual(grouped.get("types"), ['"x" is not an entity type the service user may see']);
  assert.equal(errorsByPart(null).size, 0);
  assert.equal(errorsByPart({ current: {} }).size, 0);
});

test("cleanDefinition: fields only with updates, filters only for listed types, empty lists as null", () => {
  assert.deepEqual(
    cleanDefinition({ types: ["shot"], ops: ["delete", "create"], fields: ["status"], filter: { shot: { field: "status", op: "is", value: "fin" }, asset: { field: "x", op: "is_null" } }, projects: [] }),
    { types: ["shot"], ops: ["create", "delete"], fields: null, filter: { shot: { field: "status", op: "is", value: "fin" } }, projects: null, include_record: true },
  );
  assert.deepEqual(cleanDefinition({ types: ["shot"], ops: ["update"], fields: ["status"], filter: { shot: null }, projects: [3], include_record: false }), {
    types: ["shot"],
    ops: ["update"],
    fields: ["status"],
    filter: null,
    projects: [3],
    include_record: false,
  });
});

test("prettyBody: JSON indented, anything else as it came", () => {
  assert.equal(prettyBody('{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(prettyBody("ok"), "ok");
  assert.equal(prettyBody(null), "");
});
