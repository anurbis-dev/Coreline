import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { copies, REPO, stale } from "../../tools/dev/sync-integrations.mjs";
import {
  activeTask,
  chooseLanguage,
  corelineOff,
  corelineState,
  extOf,
  handIn,
  linkType,
  listTasks,
  openTask,
  projectOf,
  publish,
  saveVersion,
  Selection,
  statusChoices,
  templatesFor,
  useTask,
} from "./actions.js";
import {
  AgentClient,
  AgentError,
  AgentTimeoutError,
  buildRequest,
  DEFAULT_TIMEOUT_MS,
  discover,
  contextTask,
  discoverFromEnvAndFile,
  envVar,
  FILE_TIMEOUT_MS,
  LEGACY_TOKEN_HEADER,
  OLD_AGENT_MS,
  Presence,
  TOKEN_HEADER,
} from "./client.js";
import { CATALOGS, LANGUAGES, language, normalize, resolveLanguage, setLanguage, STRINGS, text } from "./strings.js";

const ENV_KEYS = ["AGENT_URL", "AGENT_TOKEN", "TASK_TYPE", "TASK_ID"].flatMap((name) => [`CORELINE_${name}`, `CUETRACK_${name}`]);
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
    workTemplate: "{link}_work",
    publishTemplate: "{link}_publish",
    linkTypes: ["shot", "asset"],
    defaultLink: "shot",
    path,
    dirty: false,
    existing: new Set(),
    opened: [],
    saves: 0,
    savedAs: [],
    currentPath() {
      return this.path;
    },
    hasUnsavedChanges() {
      return this.dirty;
    },
    fileExists(next) {
      return this.existing.has(next);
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
        [LEGACY_TOKEN_HEADER]: "tok",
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
        env: { CORELINE_AGENT_URL: "http://127.0.0.1:9/", CORELINE_AGENT_TOKEN: "env-token" },
        fileText,
      }),
      { url: "http://127.0.0.1:9", token: "env-token" },
    );
    assert.deepEqual(discoverFromEnvAndFile({ env: {}, fileText }), {
      url: "http://127.0.0.1:7811",
      token: "file-token",
    });
    assert.deepEqual(
      discoverFromEnvAndFile({ env: { CORELINE_AGENT_URL: "http://127.0.0.1:9" }, fileText }),
      { url: "http://127.0.0.1:9", token: "file-token" },
    );
    assert.deepEqual(
      discoverFromEnvAndFile({ env: { CORELINE_AGENT_TOKEN: "env-token" }, fileText }),
      { url: "http://127.0.0.1:7811", token: "env-token" },
    );
  });

  it("reads the CUETRACK_ names from before the rename while the new ones are unset", async () => {
    assert.equal(TOKEN_HEADER, "X-Coreline-Agent-Token");
    assert.equal(LEGACY_TOKEN_HEADER, "X-Cuetrack-Agent-Token", "sent too, for an agent from before the rename");
    assert.equal(envVar({ CORELINE_TASK_ID: "2", CUETRACK_TASK_ID: "1" }, "TASK_ID"), "2");
    assert.equal(envVar({ CUETRACK_TASK_ID: "1" }, "TASK_ID"), "1");
    assert.equal(envVar({ CUETRACK_TASK_ID: 1 }, "TASK_ID"), undefined, "strings only");
    assert.deepEqual(
      discoverFromEnvAndFile({ env: { CUETRACK_AGENT_URL: "http://127.0.0.1:9/", CUETRACK_AGENT_TOKEN: "old-token" }, fileText: null }),
      { url: "http://127.0.0.1:9", token: "old-token" },
    );
    const offline = { context: async () => assert.fail("the environment names the task") };
    assert.deepEqual(await contextTask(offline, { CUETRACK_TASK_TYPE: "task", CUETRACK_TASK_ID: "7" }), ["task", 7]);
    let read = 0;
    const found = await discover({ env: { CUETRACK_AGENT_URL: "http://127.0.0.1:9", CUETRACK_AGENT_TOKEN: "t" }, readFileText: async () => (read++, null) });
    assert.deepEqual([found, read], [{ url: "http://127.0.0.1:9", token: "t" }, 0], "old names count as set: the file is not read");
  });

  it("reads ~/.coreline/agent.json, else the one an agent from before the rename wrote in ~/.cuetrack", async () => {
    const home = mkdtempSync(join(tmpdir(), "uxp-home-"));
    const saved = [process.env.HOME, process.env.USERPROFILE];
    process.env.HOME = process.env.USERPROFILE = home;
    try {
      mkdirSync(join(home, ".cuetrack"));
      writeFileSync(join(home, ".cuetrack", "agent.json"), JSON.stringify({ port: 7812, localToken: "old-folder" }));
      assert.deepEqual(await discover({ env: {} }), { url: "http://127.0.0.1:7812", token: "old-folder" });
      mkdirSync(join(home, ".coreline"));
      writeFileSync(join(home, ".coreline", "agent.json"), JSON.stringify({ port: 7813, localToken: "new-folder" }));
      assert.deepEqual(await discover({ env: {} }), { url: "http://127.0.0.1:7813", token: "new-folder" });
    } finally {
      for (const [key, value] of [["HOME", saved[0]], ["USERPROFILE", saved[1]]]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("keeps an empty env token, defaults a missing port, and rejects a bad file", () => {
    const fileText = JSON.stringify({ port: 7811, localToken: "file-token" });
    assert.deepEqual(
      discoverFromEnvAndFile({ env: { CORELINE_AGENT_TOKEN: "" }, fileText }),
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
    await client.meta("task", "ru");
    await client.language();
    await client.context();
    await client.setContext("shot", 9);
    await client.plugins("photoshop");
    await client.plugins("premiere", 12);

    assert.deepEqual(seen.map((call) => [call.method, call.url]), [
      ["GET", "http://127.0.0.1:9/views/my_tasks"],
      ["GET", "http://127.0.0.1:9/records/task/7"],
      ["POST", "http://127.0.0.1:9/workfile"],
      ["POST", "http://127.0.0.1:9/workfile"],
      ["POST", "http://127.0.0.1:9/publish"],
      ["POST", "http://127.0.0.1:9/publish"],
      ["POST", "http://127.0.0.1:9/update"],
      ["GET", "http://127.0.0.1:9/meta/task"],
      ["GET", "http://127.0.0.1:9/meta/task?language=ru"],
      ["GET", "http://127.0.0.1:9/language"],
      ["GET", "http://127.0.0.1:9/context"],
      ["PUT", "http://127.0.0.1:9/context"],
      ["GET", "http://127.0.0.1:9/plugins?program=photoshop"],
      ["GET", "http://127.0.0.1:9/plugins?program=premiere&project=12"],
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
    assert.deepEqual(JSON.parse(seen[11].body), { type: "shot", id: 9 });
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


describe("timeouts", () => {
  function abortAfter(init) {
    return new Promise((resolve, reject) => {
      // AbortSignal.timeout does not keep Node's event loop alive; this timer does until the abort.
      const keepAlive = setTimeout(() => reject(new Error("the request was not aborted")), 2000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      });
    });
  }

  it("gives work file and publish calls the long timeout and says a slow publish may still finish", async () => {
    const client = new AgentClient({ url: "http://127.0.0.1:9", token: "tok", timeout: 20, fileTimeout: 80 });
    globalThis.fetch = async (url, init) => {
      if (url.endsWith("/workfile")) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return jsonResponse({ path: "/p/a_v001.psd", version: 1 });
      }
      return abortAfter(init);
    };
    assert.equal((await client.workfile("task", 7, "shot_work")).version, 1);
    await assert.rejects(() => client.view("my_tasks"), (error) => {
      assert.ok(error instanceof AgentTimeoutError);
      assert.ok(error instanceof AgentError);
      assert.equal(error.code, "error.timeout");
      assert.match(error.message, /\/views\/my_tasks/);
      return true;
    });
    await assert.rejects(() => client.publish("task", 7, "shot_publish", "/p/a.psd"), (error) => {
      assert.ok(error instanceof AgentTimeoutError);
      assert.equal(error.code, "error.timeout_publish");
      assert.match(error.message, /may still finish/);
      return true;
    });
    assert.equal(FILE_TIMEOUT_MS > DEFAULT_TIMEOUT_MS * 100, true);
  });
});

describe("integration copies", () => {
  it("UXP panels and the Blender add-on carry the current shared files", () => {
    const names = copies().map(([, copy]) => relative(REPO, copy).replaceAll("\\", "/"));
    for (const host of ["photoshop", "premiere"]) {
      for (const file of ["client.js", "actions.js", "strings.js"]) assert.ok(names.includes(`integrations/${host}/${file}`));
    }
    assert.ok(names.includes("integrations/blender/coreline/coreline_common/actions.py"));
    assert.ok(names.includes("integrations/blender/coreline/coreline_common/strings.json"));
    assert.deepEqual(stale(), [], "run npm run sync:integrations");
  });
});

describe("strings", () => {
  afterEach(() => setLanguage("en"));

  it("strings.js holds the same tables as coreline_common/strings*.json", () => {
    for (const code of LANGUAGES) {
      const file = code === "en" ? "strings.json" : `strings.${code}.json`;
      const table = JSON.parse(readFileSync(new URL(`./coreline_common/${file}`, import.meta.url), "utf8"));
      assert.deepEqual(JSON.parse(JSON.stringify(CATALOGS[code])), table, code);
    }
    assert.deepEqual(Object.keys(CATALOGS), [...LANGUAGES]);
    assert.equal(text("save.done", { version: 3, path: "/p/a.psd" }), "Saved version 3: /p/a.psd");
    assert.equal(text("open.done"), "Opened {path}");
    assert.equal(text("no.such.key"), "no.such.key");
  });

  it("every catalog has the English keys, placeholders and plural shape", () => {
    const placeholders = (value) => new Set(Object.values(typeof value === "object" ? value : { v: value }).flatMap((form) => [...form.matchAll(/\{(\w+)\}/g)].map((m) => m[1])));
    for (const code of LANGUAGES.slice(1)) {
      assert.deepEqual(Object.keys(CATALOGS[code]).sort(), Object.keys(STRINGS).sort(), code);
      for (const [key, value] of Object.entries(CATALOGS[code])) {
        assert.equal(typeof value, typeof STRINGS[key], `${code} ${key}`);
        for (const form of typeof value === "object" ? Object.values(value) : [value]) assert.deepEqual(placeholders(form), placeholders(STRINGS[key]), `${code} ${key}`);
      }
    }
  });

  it("chooses the account language, then the host's, and pluralizes", async () => {
    assert.equal(normalize("ru_RU"), "ru");
    assert.equal(normalize("Russian_Russia"), "ru");
    assert.equal(normalize("ja_JP"), null);
    assert.equal(resolveLanguage("en", "ru_RU"), "en");
    assert.equal(resolveLanguage(null, "ru-RU"), "ru");
    assert.equal(resolveLanguage("fr", null), "en");
    const agent = (answer) => ({
      async language() {
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    assert.equal(await chooseLanguage(agent({ language: "ru" }), "en_US"), "ru");
    assert.equal(text("tasks.listed", { count: 21 }), "21 задача");
    assert.equal(text("tasks.listed", { count: 3 }), "3 задачи");
    assert.equal(text("tasks.listed", { count: 14 }), "14 задач");
    assert.equal(await chooseLanguage(agent({ language: null }), "en_US"), "en");
    assert.equal(await chooseLanguage(agent(new AgentError("HTTP 404", "error.http", {}, 404)), "ru_RU"), "ru");
    assert.equal(await chooseLanguage(agent(new TypeError("broken")), undefined), "en");
    assert.equal(language(), "en");
  });

  it("asks for status labels in the panel language", async () => {
    const asked = [];
    const client = {
      async meta(type, lang) {
        asked.push([type, lang]);
        return { fields: [{ key: "status", type: "status", statuses: [{ key: "ip", label: "В работе" }] }] };
      },
    };
    setLanguage("ru");
    const choices = await statusChoices(client, "task");
    assert.deepEqual(asked, [["task", "ru"]]);
    assert.equal(choices.statuses[0].label, "В работе");
  });

  it("every string id the shared code and the UXP panels use exists", () => {
    const files = ["actions.js", "client.js", "../photoshop/index.js", "../photoshop/index.html", "../premiere/index.js", "../premiere/index.html"];
    const used = new Set();
    const patterns = [
      /\btext\(\s*"([^"]+)"/g,
      /\bresult\(\s*(?:true|false)\s*,\s*"([^"]+)"/g,
      /\bagentError\(\s*"([^"]+)"/g,
      /timeoutCode:\s*"([^"]+)"/g,
      /data-i18n(?:-placeholder|-title)?="([^"]+)"/g,
    ];
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const pattern of patterns) for (const match of source.matchAll(pattern)) used.add(match[1]);
    }
    assert.ok(used.size > 20);
    const missing = [...used].filter((key) => !Object.prototype.hasOwnProperty.call(STRINGS, key));
    assert.deepEqual(missing, []);
  });
});

function taskRecord(id, link = "asset") {
  const fields = { name: "Layout", status: "ip", step: { type: "step", id: 1 } };
  if (link) fields.entity = { type: link, id: 30 };
  return { type: "task", id, version: 3, fields };
}

describe("Coreline switched off for the project at hand (ADR-0056)", () => {
  it("finds a record's project", () => {
    assert.equal(projectOf({ type: "task", id: 1, fields: { project: { type: "project", id: 7 } } }), 7);
    assert.equal(projectOf({ type: "project", id: 7, fields: {} }), 7);
    assert.equal(projectOf({ type: "task", id: 1, fields: { project: null } }), null);
    assert.equal(projectOf({}), null);
    assert.equal(projectOf(null), null);
  });

  it("is off only when the project lists the program without the coreline plugin", () => {
    assert.equal(corelineOff({ project: 7, used: true, plugins: [] }), true);
    assert.equal(corelineOff({ project: 7, used: true, plugins: ["studio_tool"] }), true);
    assert.equal(corelineOff({ project: 7, used: true, plugins: ["coreline"] }), false);
    assert.equal(corelineOff({ project: 7, used: false, plugins: null }), false, "a project without the program says nothing");
    assert.equal(corelineOff({ project: null, used: false, plugins: null }), false, "no project at hand");
    assert.equal(corelineOff(null), false);
    assert.equal(corelineOff({ used: true }), false, "an answer in another shape");
  });

  it("asks about the active task's project, else the project the program was started in", async () => {
    const asked = [];
    const answers = {
      7: { program: "photoshop", project: 7, source: "request", used: true, plugins: [] },
      null: { program: "photoshop", project: 8, source: "launch", used: true, plugins: ["coreline"] },
    };
    const client = {
      async record(type, id) {
        return id === 1 ? { type, id, fields: { project: { type: "project", id: 7 } } } : { type, id, fields: {} };
      },
      async plugins(program, project) {
        asked.push([program, project]);
        return answers[String(project)];
      },
    };
    assert.deepEqual(await corelineState(client, "photoshop", ["task", 1]), { off: true, project: 7, message: STRINGS["coreline.off"] });
    assert.deepEqual(await corelineState(client, "photoshop", ["task", 2]), { off: false, project: 8, message: "" }, "a task without its project: the launch's project");
    assert.deepEqual(await corelineState(client, "photoshop", null), { off: false, project: 8, message: "" });
    assert.deepEqual(asked, [["photoshop", 7], ["photoshop", null], ["photoshop", null]]);

    // An agent that is not running, or older than GET /plugins, shows no notice.
    const old = {
      async record() {
        throw new AgentError("down", "error.unreachable");
      },
      async plugins() {
        throw new AgentError("HTTP 404", "error.http", {}, 404);
      },
    };
    assert.deepEqual(await corelineState(old, "premiere", ["task", 1]), { off: false, project: null, message: "" });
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
    assert.equal(listed.code, "tasks.listed");
    assert.equal(listed.message, "1 task");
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

  it("open does not create a version and refuses to discard unsaved changes", async () => {
    const calls = [];
    let exists = false;
    const client = {
      async record(type, id) {
        return taskRecord(id, "shot");
      },
      async workfile(type, id, template, values, latest) {
        calls.push({ type, id, template, values, latest });
        if (!exists) return { exists: false };
        return { path: "/p/sh010_v002.psd", version: 2, exists: true };
      },
    };
    const host = fakeHost();
    const selection = new Selection();
    selection.choose("task", 4);
    host.dirty = true;
    const dirty = await openTask(client, host, selection);
    assert.equal(dirty.ok, false);
    assert.equal(dirty.code, "open.unsaved");
    assert.match(dirty.message, /Save or discard your changes first/);
    assert.equal(calls.length, 0);
    host.dirty = false;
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

  it("saves the next version, never over an existing file, and publishes only after a path exists", async () => {
    const calls = [];
    const client = {
      async context() {
        return { type: null, id: null };
      },
      async setContext() {
        return { type: "task", id: 99 };
      },
      async record(type, id) {
        return taskRecord(id, "asset");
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
    assert.equal(none.code, "task.none");
    assert.equal(calls.length, 0);
    const used = await useTask(client, selection, "task", 99);
    assert.equal(used.message, "Using task 99");
    host.existing.add("/p/chosen_v003.psd");
    const taken = await saveVersion(client, host, selection);
    assert.equal(taken.ok, false);
    assert.equal(taken.code, "save.exists");
    assert.deepEqual(host.savedAs, []);
    host.existing.clear();
    const saved = await saveVersion(client, host, selection);
    assert.equal(saved.message, "Saved version 3: /p/chosen_v003.psd");
    assert.deepEqual(host.savedAs, ["/p/chosen_v003.psd"]);
    assert.equal(calls[0].latest, undefined);
    assert.equal(calls[0].id, 99);
    assert.equal(calls[0].template, "asset_work");
    host.path = null;
    const blocked = await publish(client, host, selection, "nope");
    assert.equal(blocked.message, "Save the scene first (Save version)");
    assert.equal(host.saves, 1);
    assert.equal(calls.some((call) => call.kind === "publish"), false);
    host.path = "/p/paint/current.TIF";
    const posted = await publish(client, host, selection, "");
    assert.equal(posted.message, "Published version 2");
    assert.equal(posted.path, "/p/pub_v002.psd");
    const publishCall = calls.find((call) => call.kind === "publish");
    assert.equal(publishCall.file, "/p/paint/current.TIF");
    assert.equal(publishCall.template, "asset_publish");
    assert.deepEqual(publishCall.values, { app: "photoshop", ext: "tif" });
    assert.equal(publishCall.description, "");
  });

  it("handIn writes the field statusChoices returned", async () => {
    const calls = [];
    const client = {
      async context() {
        return { type: null, id: null };
      },
      async record(type, id) {
        calls.push(["record", type, id]);
        return { type, id, version: 3, fields: { task_state: "ip" } };
      },
      async update(type, id, version, fields) {
        calls.push(["update", type, id, version, fields]);
        return { type, id, version: 4, fields };
      },
    };
    const selection = new Selection();
    const missing = await handIn(client, selection, "task_state", "picked_custom");
    assert.equal(missing.code, "task.none");
    selection.choose("task", 4);
    assert.equal((await handIn(client, selection, "task_state", "")).message, "Pick a status");
    assert.equal((await handIn(client, selection, null, "picked_custom")).code, "hand_in.no_field");
    assert.deepEqual(calls, []);
    const result = await handIn(client, selection, "task_state", "picked_custom");
    assert.equal(result.ok, true);
    assert.equal(result.message, "Status updated");
    assert.deepEqual(calls[1], ["update", "task", 4, 3, { task_state: "picked_custom" }]);
  });

  it("statusChoices returns the status field key and otherwise the first status field", async () => {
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
    assert.equal(preferred.field, "status");
    assert.deepEqual(preferred.statuses, kept);
    fields = [
      { key: "name", type: "text" },
      { key: "review", type: "status", statuses: first },
      { key: "other", type: "status", statuses: [{ key: "b", label: "B", color: "#000" }] },
    ];
    const fallback = await statusChoices(client, "task");
    assert.equal(fallback.field, "review");
    assert.deepEqual(fallback.statuses, first);
    fields = [{ key: "name", type: "text" }];
    const none = await statusChoices(client, "task");
    assert.equal(none.ok, false);
    assert.equal(none.field, null);
  });

  it("activeTask shows the task the actions use and its statuses", async () => {
    const statuses = [{ key: "ip", label: "In progress", color: "#39f" }];
    const client = {
      async context() {
        return { type: null, id: null };
      },
      async record(type, id) {
        if (id === 5) throw new AgentError("GET /records/task/5: not found");
        return taskRecord(id);
      },
      async meta() {
        return { key: "task", fields: [{ key: "status", type: "status", statuses }] };
      },
    };
    const selection = new Selection();
    const empty = await activeTask(client, selection);
    assert.equal(empty.ok, false);
    assert.equal(empty.code, "task.none");
    assert.equal(empty.task, null);
    selection.choose("task", 4);
    const shown = await activeTask(client, selection);
    assert.equal(shown.ok, true);
    assert.deepEqual(shown.task, ["task", 4]);
    assert.equal(shown.label, "Layout (task 4)");
    assert.equal(shown.message, "Active task: Layout (task 4)");
    assert.equal(shown.field, "status");
    assert.deepEqual(shown.statuses, statuses);
    selection.choose("task", 5);
    assert.equal((await activeTask(client, selection)).label, "task 5");
  });

  it("templatesFor follows the task's linked entity type", () => {
    const host = fakeHost();
    assert.deepEqual(templatesFor(host, taskRecord(1, "asset")), ["asset_work", "asset_publish"]);
    assert.deepEqual(templatesFor(host, taskRecord(1, "shot")), ["shot_work", "shot_publish"]);
    assert.deepEqual(templatesFor(host, taskRecord(1, null)), ["shot_work", "shot_publish"]);
    assert.deepEqual(templatesFor({ ...host, defaultLink: "asset" }, {}), ["asset_work", "asset_publish"]);
    assert.deepEqual(templatesFor({ ...host, workTemplate: "layout_work" }, taskRecord(1)), ["layout_work", "asset_publish"]);
    const both = { type: "task", fields: { a: { type: "asset", id: 1 }, b: { type: "shot", id: 2 } } };
    assert.equal(linkType(both, ["shot", "asset"]), "shot");
    assert.equal(linkType(both, ["asset", "shot"]), "asset");
    assert.equal(linkType({ type: "shot", fields: {} }, ["shot"]), "shot");
    assert.equal(extOf("/p/a.b/name.####.EXR"), "exr");
    assert.equal(extOf("/p/noext"), null);
  });
});

describe("Presence (ADR-0047)", () => {
  /** A fake agent behind globalThis.fetch: answers POST /programs with `answer`, records every call. */
  function fakeAgent(answer = () => jsonResponse({ heartbeatMs: 20 })) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ method: init.method, path: new URL(url).pathname, body: init.body ? JSON.parse(init.body) : null });
      return answer(init.method);
    };
    return calls;
  }
  const client = () => new AgentClient({ url: "http://127.0.0.1:9", token: "tok" });
  const until = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(condition());
  };
  // Lets pending fetches settle while setTimeout is mocked.
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };

  it("registers, heartbeats at the agent's interval, sends a task change at once, and says goodbye", async () => {
    const calls = fakeAgent();
    const presence = new Presence({ program: "photoshop", version: "26.1.0", pid: 77, project: 3, client, minHeartbeatMs: 1 });
    const selection = new Selection({ onChange: (task) => presence.setTask(task) });
    presence.start();
    await until(() => calls.length >= 3);
    assert.deepEqual(calls[0], { method: "POST", path: "/programs", body: { id: presence.id, program: "photoshop", pid: 77, version: "26.1.0", project: 3 } });
    assert.match(presence.id, /^[A-Za-z0-9_-]{1,64}$/);
    assert.equal(presence.registered, true);

    selection.choose("task", 7);
    await until(() => calls.at(-1).body?.task?.id === 7);
    assert.deepEqual(calls.at(-1).body.task, { type: "task", id: 7 });
    assert.equal(calls.at(-1).body.project, 3, "the agent replaces it when it has the task cached");

    await presence.stop();
    assert.deepEqual(calls.at(-1), { method: "DELETE", path: `/programs/${presence.id}`, body: null });
    const count = calls.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls.length, count, "nothing is sent after the goodbye");
    await presence.stop();
  });

  it("an old agent (404) is asked rarely and an unreachable one does not throw", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls = fakeAgent(() => jsonResponse({ error: "not found" }, 404));
    const presence = new Presence({ program: "premiere", version: null, client }).start();
    await settle();
    assert.equal(presence.registered, false);
    t.mock.timers.tick(OLD_AGENT_MS - 1);
    await settle();
    assert.equal(calls.length, 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(calls.length, 2);
    await presence.stop();
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 0, "no goodbye to an agent that never registered us");

    globalThis.fetch = async () => {
      throw new TypeError("connect ECONNREFUSED");
    };
    const offline = new Presence({ program: "premiere", client }).start();
    await settle();
    assert.equal(offline.registered, false);
    offline.setTask(["task", 1]);
    await offline.stop();
  });

  it("cleans what it sends", () => {
    const presence = new Presence({ program: "photoshop", version: "26.1\n\u0000" + "x".repeat(100), task: { type: "task", id: "5" }, project: 2, client });
    const body = presence.body();
    assert.equal(body.version.length, 64);
    assert.doesNotMatch(body.version, /[\n\u0000]/);
    assert.deepEqual(body.task, { type: "task", id: 5 });
    assert.equal(body.project, 2);
    assert.equal(body.pid, undefined);
    presence.setTask(null);
    assert.equal(presence.body().task, undefined);
    for (const bad of [["task", 0], ["task", -1], ["x".repeat(65), 1], ["task\n", 1], ["task", "abc"], "task 5"]) {
      assert.equal(new Presence({ program: "photoshop", task: bad, client }).body().task, undefined, JSON.stringify(bad));
    }
    const broken = new Selection({ onChange: () => {
      throw new Error("listener");
    } });
    broken.choose("task", 2);
    assert.deepEqual(broken.task, ["task", 2]);
  });
});
