import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  handIn,
  listTasks,
  openTask,
  publish,
  saveVersion,
  Selection,
  statusChoices,
  useTask,
} from "./actions.js";
import { AgentClient, AgentError, buildRequest, discover, discoverFromEnvAndFile, TOKEN_HEADER } from "./client.js";

const ENV_KEYS = ["CUETRACK_AGENT_URL", "CUETRACK_AGENT_TOKEN", "CUETRACK_TASK_TYPE", "CUETRACK_TASK_ID"];
let savedEnv = {};
let savedFetch;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  savedFetch = globalThis.fetch;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  globalThis.fetch = savedFetch;
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fakeHost(path = null) {
  return {
    appKey: "photoshop",
    ext: "psd",
    workTemplate: "shot_work",
    publishTemplate: "shot_publish",
    path,
    opened: [],
    saves: 0,
    savedAs: [],
    currentPath() {
      return this.path;
    },
    openFile(next) {
      this.opened.push(next);
      this.path = next;
    },
    save() {
      this.saves += 1;
    },
    saveAs(next) {
      this.savedAs.push(next);
      this.path = next;
    },
  };
}

describe("buildRequest", () => {
  it("builds the agent request without a network call", () => {
    const built = buildRequest({
      baseUrl: "http://127.0.0.1:7801/",
      token: "tok",
      method: "POST",
      path: "/workfile",
      body: { type: "task", id: 7, latest: true },
    });
    assert.deepEqual(built, {
      url: "http://127.0.0.1:7801/workfile",
      method: "POST",
      headers: {
        [TOKEN_HEADER]: "tok",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ type: "task", id: 7, latest: true }),
    });
    const empty = buildRequest({
      baseUrl: "http://127.0.0.1:7801",
      token: "",
      method: "GET",
      path: "/context",
      body: null,
    });
    assert.equal(empty.body, undefined);
    assert.equal(empty.headers[TOKEN_HEADER], "");
  });
});

describe("discoverFromEnvAndFile", () => {
  it("prefers each env value and otherwise reads the file shape", () => {
    const fileText = JSON.stringify({ port: 7811, localToken: "file-token" });
    assert.deepEqual(
      discoverFromEnvAndFile({
        env: { CUETRACK_AGENT_URL: "http://127.0.0.1:9/", CUETRACK_AGENT_TOKEN: "env-token" },
        fileText,
      }),
      { url: "http://127.0.0.1:9", token: "env-token" },
    );
    assert.deepEqual(discoverFromEnvAndFile({ env: {}, fileText }), {
      url: "http://127.0.0.1:7811",
      token: "file-token",
    });
    assert.deepEqual(
      discoverFromEnvAndFile({ env: { CUETRACK_AGENT_URL: "http://127.0.0.1:9" }, fileText }),
      { url: "http://127.0.0.1:9", token: "file-token" },
    );
    assert.deepEqual(
      discoverFromEnvAndFile({ env: { CUETRACK_AGENT_TOKEN: "env-token" }, fileText }),
      { url: "http://127.0.0.1:7811", token: "env-token" },
    );
  });

  it("keeps an empty env token, defaults a missing port, and rejects a bad file", () => {
    const fileText = JSON.stringify({ port: 7811, localToken: "file-token" });
    assert.deepEqual(
      discoverFromEnvAndFile({ env: { CUETRACK_AGENT_TOKEN: "" }, fileText }),
      { url: "http://127.0.0.1:7811", token: "" },
    );
    assert.deepEqual(
      discoverFromEnvAndFile({ env: {}, fileText: JSON.stringify({ localToken: "only-token" }) }),
      { url: "http://127.0.0.1:7801", token: "only-token" },
    );
    assert.deepEqual(discoverFromEnvAndFile({ env: {}, fileText: "{" }), {
      url: "http://127.0.0.1:7801",
      token: "",
    });
    assert.deepEqual(
      discoverFromEnvAndFile({ env: {}, fileText: JSON.stringify({ port: true, localToken: 5 }) }),
      { url: "http://127.0.0.1:7801", token: "" },
    );
  });

  it("discover() uses the supplied file text and does not need a home path", async () => {
    const found = await discover({
      env: {},
      fileText: JSON.stringify({ port: 7811, localToken: "file-token" }),
    });
    assert.deepEqual(found, { url: "http://127.0.0.1:7811", token: "file-token" });
  });
});

describe("AgentClient routes", () => {
  it("sends the same routes as the Python client and skips latest unless asked", async () => {
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers, body: init.body });
      return jsonResponse({ path: "/p/a.psd", version: 4, exists: true, folders: [], plan: { version: 1, path: "/p/pub.psd" } });
    };
    const client = new AgentClient({ url: "http://127.0.0.1:9/", token: "tok" });
    await client.view("my_tasks");
    await client.record("task", 7);
    await client.workfile("task", 7, "shot_work", { app: "photoshop", ext: "psd" }, false);
    await client.workfile("task", 7, "shot_work", { app: "photoshop", ext: "psd" }, true);
    await client.publish("task", 7, "shot_publish", "/p/a.psd", { app: "photoshop", ext: "psd" }, "");
    await client.publish("task", 7, "shot_publish", "/p/a.psd", { app: "photoshop", ext: "psd" }, "first look");
    await client.update("task", 7, 3, { status: "picked_custom" });
    await client.meta("task");
    await client.context();
    await client.setContext("shot", 9);

    assert.deepEqual(seen.map((call) => [call.method, call.url]), [
      ["GET", "http://127.0.0.1:9/views/my_tasks"],
      ["GET", "http://127.0.0.1:9/records/task/7"],
      ["POST", "http://127.0.0.1:9/workfile"],
      ["POST", "http://127.0.0.1:9/workfile"],
      ["POST", "http://127.0.0.1:9/publish"],
      ["POST", "http://127.0.0.1:9/publish"],
      ["POST", "http://127.0.0.1:9/update"],
      ["GET", "http://127.0.0.1:9/meta/task"],
      ["GET", "http://127.0.0.1:9/context"],
      ["PUT", "http://127.0.0.1:9/context"],
    ]);
    for (const call of seen) assert.equal(call.headers[TOKEN_HEADER], "tok");
    assert.equal(JSON.parse(seen[2].body).latest, undefined);
    assert.equal(JSON.parse(seen[3].body).latest, true);
    assert.deepEqual(JSON.parse(seen[2].body).values, { app: "photoshop", ext: "psd" });
    assert.equal(JSON.parse(seen[4].body).description, undefined);
    assert.equal(JSON.parse(seen[5].body).description, "first look");
    assert.deepEqual(JSON.parse(seen[6].body), {
      type: "task",
      id: 7,
      version: 3,
      fields: { status: "picked_custom" },
    });
    assert.deepEqual(JSON.parse(seen[9].body), { type: "shot", id: 9 });
  });

  it("reads a server error object and a refused connection", async () => {
    const client = new AgentClient({ url: "http://127.0.0.1:9", token: "tok", timeout: 50 });
    globalThis.fetch = async () => jsonResponse({ error: { code: "conflict", message: "version 3 of this is already published" } }, 409);
    await assert.rejects(
      () => client.publish("task", 7, "shot_publish", "/p/a.psd", {}, "first"),
      (error) => {
        assert.ok(error instanceof AgentError);
        assert.match(error.message, /POST \/publish: version 3 of this is already published/);
        return true;
      },
    );
    globalThis.fetch = async () => {
      throw new TypeError("connect ECONNREFUSED");
    };
    await assert.rejects(() => client.view("my_tasks"), /not reachable/);
  });
});

describe("photoshop copies", () => {
  it("matches the shared client and actions byte for byte", () => {
    const pairs = [
      ["client.js", "../photoshop/client.js"],
      ["actions.js", "../photoshop/actions.js"],
    ];
    for (const [sharedName, copyName] of pairs) {
      const shared = readFileSync(new URL(sharedName, import.meta.url));
      const copy = readFileSync(new URL(copyName, import.meta.url));
      assert.deepEqual(copy, shared);
    }
  });
});

describe("actions", () => {
  it("lists tasks and does not hardcode status keys", async () => {
    const client = {
      async view(name) {
        assert.equal(name, "my_tasks");
        return {
          records: [{
            type: "task",
            id: 7,
            version: 2,
            fields: { name: "Layout", status: "ip", due: "2026-12-01", assignees: [] },
          }],
        };
      },
    };
    const listed = await listTasks(client);
    assert.equal(listed.ok, true);
    assert.equal(listed.message, "1 tasks");
    assert.deepEqual(listed.tasks, [{
      type: "task",
      id: 7,
      version: 2,
      name: "Layout",
      status: "ip",
      due: "2026-12-01",
    }]);
    const source = readFileSync(fileURLToPath(new URL("./actions.js", import.meta.url)), "utf8");
    assert.equal(source.includes('"rev"') || source.includes("'rev'"), false);
    assert.equal(source.includes('"fin"') || source.includes("'fin'"), false);
  });

  it("open does not create a version", async () => {
    const calls = [];
    let exists = false;
    const client = {
      async workfile(type, id, template, values, latest) {
        calls.push({ type, id, template, values, latest });
        if (!exists) return { exists: false };
        return { path: "/p/sh010_v002.psd", version: 2, exists: true };
      },
    };
    const host = fakeHost();
    const selection = new Selection();
    selection.choose("task", 4);
    const missing = await openTask(client, host, selection);
    assert.equal(missing.ok, false);
    assert.equal(missing.message, "No work file on disk for this task yet");
    assert.deepEqual(host.opened, []);
    assert.deepEqual(host.savedAs, []);
    assert.equal(host.saves, 0);
    assert.equal(calls[0].latest, true);
    assert.equal(calls[0].template, "shot_work");
    assert.deepEqual(calls[0].values, { app: "photoshop", ext: "psd" });
    exists = true;
    const opened = await openTask(client, host, selection);
    assert.equal(opened.ok, true);
    assert.equal(opened.message, "Opened /p/sh010_v002.psd");
    assert.deepEqual(host.opened, ["/p/sh010_v002.psd"]);
    assert.equal(calls.every((call) => call.latest === true), true);
  });

  it("saves the next version and publishes only after a path exists", async () => {
    const calls = [];
    const client = {
      async context() {
        return { type: null, id: null };
      },
      async setContext() {
        return { type: "shot", id: 99 };
      },
      async workfile(type, id, template, values, latest) {
        calls.push({ kind: "workfile", type, id, template, values, latest });
        return { path: "/p/chosen_v003.psd", version: 3, template };
      },
      async publish(type, id, template, file, values, description) {
        calls.push({ kind: "publish", type, id, template, file, values, description });
        return { plan: { version: 2, path: "/p/pub_v002.psd" } };
      },
    };
    const host = fakeHost();
    const selection = new Selection();
    const none = await saveVersion(client, host, selection);
    assert.equal(none.message, "No task selected");
    assert.equal(calls.length, 0);
    const used = await useTask(client, selection, "shot", 99);
    assert.equal(used.message, "Using shot 99");
    const saved = await saveVersion(client, host, selection);
    assert.equal(saved.message, "Saved version 3: /p/chosen_v003.psd");
    assert.deepEqual(host.savedAs, ["/p/chosen_v003.psd"]);
    assert.equal(calls[0].latest, undefined);
    assert.equal(calls[0].id, 99);
    host.path = null;
    const blocked = await publish(client, host, selection, "nope");
    assert.equal(blocked.message, "Save the scene first (Save version)");
    assert.equal(host.saves, 1);
    assert.equal(calls.some((call) => call.kind === "publish"), false);
    host.path = "/p/current.psd";
    const posted = await publish(client, host, selection, "");
    assert.equal(posted.message, "Published version 2");
    assert.equal(posted.path, "/p/pub_v002.psd");
    const publishCall = calls.find((call) => call.kind === "publish");
    assert.equal(publishCall.file, "/p/current.psd");
    assert.equal(publishCall.template, "shot_publish");
    assert.equal(publishCall.description, "");
  });

  it("handIn sends the picked key", async () => {
    const calls = [];
    const client = {
      async context() {
        return { type: null, id: null };
      },
      async record(type, id) {
        calls.push(["record", type, id]);
        return { type, id, version: 3, fields: { status: "ip" } };
      },
      async update(type, id, version, fields) {
        calls.push(["update", type, id, version, fields]);
        return { type, id, version: 4, fields };
      },
    };
    const selection = new Selection();
    const missing = await handIn(client, selection, "picked_custom");
    assert.equal(missing.message, "No task selected");
    selection.choose("task", 4);
    const blank = await handIn(client, selection, "");
    assert.equal(blank.message, "Pick a status");
    assert.deepEqual(calls, []);
    const result = await handIn(client, selection, "picked_custom");
    assert.equal(result.ok, true);
    assert.equal(result.message, "Status updated");
    assert.deepEqual(calls[1], ["update", "task", 4, 3, { status: "picked_custom" }]);
  });

  it("statusChoices uses the status field and otherwise the first status field", async () => {
    const kept = [
      { key: "ip", label: "In progress", color: "#3399ff" },
      { key: "old", label: "Retired", color: "#111111" },
    ];
    const first = [{ key: "a", label: "A", color: "#fff" }];
    let fields = [
      { key: "name", label: "Name", type: "text" },
      { key: "review", label: "Review", type: "status", statuses: [{ key: "no", label: "No", color: "#000" }] },
      { key: "status", label: "Status", type: "status", statuses: kept },
    ];
    const client = {
      async meta(type) {
        assert.equal(type, "task");
        return { key: "task", fields };
      },
    };
    const preferred = await statusChoices(client, "task");
    assert.equal(preferred.ok, true);
    assert.equal(preferred.message, "");
    assert.deepEqual(preferred.statuses, kept);
    fields = [
      { key: "name", type: "text" },
      { key: "review", type: "status", statuses: first },
      { key: "other", type: "status", statuses: [{ key: "b", label: "B", color: "#000" }] },
    ];
    const fallback = await statusChoices(client, "task");
    assert.deepEqual(fallback.statuses, first);
  });
});
