// Plugins a launched program loads (ADR-0052): the contract of `software.<key>.plugins`, the environment and arguments
// built per host, the local API's answers, and the installed software a Deck declares with its presence.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { ApiCall } from "@coreline/shared/node";
import { AgentCache } from "./cache.ts";
import { installedSummary, PANEL_WAIT_MS, panelOutcome, startLocalApi, TOKEN_HEADER, type PanelOutcome } from "./local-api.ts";
import { CORELINE_PLUGIN, enabledPlugins, INTEGRATED_SOFTWARE, launchPlugins, pluginStatuses, prependPath } from "./plugins.ts";
import { Sync } from "./sync.ts";

describe("enabled plugins (ADR-0051 contract)", () => {
  test("integrated software has the Coreline plugin unless the list says otherwise", () => {
    assert.deepEqual(enabledPlugins("blender", {}), [CORELINE_PLUGIN]);
    assert.deepEqual(enabledPlugins("blender", undefined), [CORELINE_PLUGIN]);
    assert.deepEqual(enabledPlugins("nuke", {}), [], "no integration, nothing by default");
    assert.deepEqual(enabledPlugins("blender", { plugins: [] } as never), [], "an empty list disables");
    assert.deepEqual(enabledPlugins("nuke", { plugins: ["coreline", "studio_tools", "coreline"] } as never), ["coreline", "studio_tools"]);
    for (const key of INTEGRATED_SOFTWARE) assert.deepEqual(enabledPlugins(key, null), [CORELINE_PLUGIN], key);
  });

  test("each enabled plugin says how it loads", () => {
    assert.deepEqual(pluginStatuses("maya", {}, "/deck/integrations"), [{ key: "coreline", loading: "auto" }]);
    assert.deepEqual(pluginStatuses("photoshop", {}, "/deck/integrations"), [{ key: "coreline", loading: "manual" }], "UXP panels are installed once");
    assert.deepEqual(pluginStatuses("maya", {}, null), [{ key: "coreline", loading: "unavailable" }], "no plugin files with this agent");
    assert.deepEqual(pluginStatuses("maya", { plugins: ["studio_tools"] } as never, "/x"), [{ key: "studio_tools", loading: "unavailable" }]);
    assert.deepEqual(pluginStatuses("nuke", { plugins: ["coreline"] } as never, "/x"), [{ key: "coreline", loading: "unavailable" }], "no Coreline plugin for Nuke");
  });
});

describe("launch environment per host", () => {
  const linux = (softwareKey: string, base: Record<string, string | undefined> = {}, entry: object = {}) =>
    launchPlugins({ softwareKey, entry, pluginsDir: "/opt/deck/integrations", os: "linux", base });

  test("path lists are prepended once, and empty or missing ones get just the entry", () => {
    assert.equal(prependPath(undefined, "/a", "linux"), "/a");
    assert.equal(prependPath("", "/a", "linux"), "/a");
    assert.equal(prependPath("/studio", "/a", "linux"), "/a:/studio");
    assert.equal(prependPath("/studio:/a", "/a", "linux"), "/studio:/a", "already there");
    assert.equal(prependPath("S:\\tools", "C:\\a", "windows"), "C:\\a;S:\\tools");
    assert.equal(prependPath("c:\\A;S:\\tools", "C:\\a", "windows"), "c:\\A;S:\\tools", "Windows paths compare without case");
  });

  test("Maya gets MAYA_SCRIPT_PATH in front of the studio's", () => {
    const r = linux("maya", { MAYA_SCRIPT_PATH: "/studio/maya", OTHER: "x" });
    assert.equal(r.env.MAYA_SCRIPT_PATH, `${posix.join("/opt/deck/integrations", "maya", "coreline")}:/studio/maya`);
    assert.equal(r.env.OTHER, "x");
    assert.deepEqual(r.args, []);
    assert.deepEqual(r.plugins, [{ key: "coreline", loading: "auto" }]);
  });

  test("Houdini gets its package folder, Painter and Designer their plugin paths", () => {
    assert.equal(linux("houdini").env.HOUDINI_PACKAGE_DIR, "/opt/deck/integrations/houdini/packages");
    assert.equal(linux("houdini", { HOUDINI_PACKAGE_DIR: "/studio/pkgs" }).env.HOUDINI_PACKAGE_DIR, "/opt/deck/integrations/houdini/packages:/studio/pkgs");
    assert.equal(linux("substance_painter").env.SUBSTANCE_PAINTER_PLUGINS_PATH, "/opt/deck/integrations/substance_painter/painter_plugins");
    assert.equal(linux("substance_designer").env.SBS_DESIGNER_PYTHON_PATH, "/opt/deck/integrations/substance_designer");
  });

  test("Blender gets a startup script argument and no variables", () => {
    const r = linux("blender", { PATH: "/usr/bin" });
    assert.deepEqual(r.args, ["--python", "/opt/deck/integrations/blender/deck_startup.py"]);
    assert.deepEqual(r.env, { PATH: "/usr/bin" });
  });

  test("Windows joins with backslashes, uses ; and finds a variable whatever its case", () => {
    const r = launchPlugins({ softwareKey: "maya", entry: {}, pluginsDir: "C:\\Deck\\integrations", os: "windows", base: { maya_script_path: "S:\\maya" } });
    assert.equal(r.env.maya_script_path, `${win32.join("C:\\Deck\\integrations", "maya", "coreline")};S:\\maya`);
    assert.equal(r.env.MAYA_SCRIPT_PATH, undefined, "the studio's variable is extended, not doubled");
  });

  test("every path a host gets exists in the integrations folder Deck ships", () => {
    const repo = fileURLToPath(new URL("../../../integrations", import.meta.url));
    const expected: Record<string, string[]> = {
      blender: ["coreline/__init__.py"],
      maya: ["userSetup.py"],
      houdini: ["coreline.json"],
      substance_painter: ["startup/coreline.py"],
      substance_designer: ["coreline.py"],
    };
    for (const key of INTEGRATED_SOFTWARE) {
      const r = launchPlugins({ softwareKey: key, entry: {}, pluginsDir: repo, os: process.platform === "win32" ? "windows" : "linux", base: {} });
      const paths = [...Object.values(r.env), ...r.args.filter((a) => !a.startsWith("--"))] as string[];
      if (!expected[key]) {
        assert.deepEqual(paths, [], `${key} is installed by hand`);
        continue;
      }
      assert.equal(paths.length, 1, key);
      for (const file of expected[key]!) {
        const target = key === "blender" ? join(paths[0]!, "..", file) : join(paths[0]!, file);
        assert.ok(existsSync(target), `${key}: ${target}`);
      }
      assert.ok(existsSync(paths[0]!), `${key}: ${paths[0]}`);
    }
  });

  test("disabled, manual, unavailable and unknown plugins add nothing", () => {
    const base = { MAYA_SCRIPT_PATH: "/studio" };
    assert.deepEqual(linux("maya", base, { plugins: [] }).env, base);
    assert.deepEqual(linux("maya", base, { plugins: ["studio_tools"] }).env, base);
    assert.deepEqual(linux("photoshop", base).env, base);
    assert.deepEqual(linux("photoshop", base).plugins, [{ key: "coreline", loading: "manual" }]);
    assert.deepEqual(linux("nuke", base).env, base);
    assert.deepEqual(launchPlugins({ softwareKey: "maya", entry: {}, pluginsDir: null, os: "linux", base }).env, base);
  });
});

describe("installed software for the Deck's presence", () => {
  test("keys with distinct versions newest first, and programs from the agent config", () => {
    const installs = [
      { key: "blender", label: "Blender", icon: "blender", version: "4.2.1", path: "/a" },
      { key: "blender", label: "Blender", icon: "blender", version: "3.6.0", path: "/b" },
      { key: "blender", label: "Blender", icon: "blender", version: "3.6.0", path: "/c" },
      { key: "maya", label: "Maya", icon: "maya", version: null, path: "/d" },
    ];
    assert.deepEqual(installedSummary(installs, { comper: { path: "/x" } }), [
      { key: "blender", versions: ["4.2.1", "3.6.0"] },
      { key: "comper", versions: [], configured: true },
      { key: "maya", versions: [null] },
    ]);
  });
});

describe("the local API with plugins (ADR-0052)", () => {
  const config = (software: Record<string, unknown>) => ({ config: { roots: {}, keys: {}, templates: {}, software } });

  test("lists plugins per software, injects them on launch with a record as context, and follows configuration changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-plugins-"));
    const out = join(dir, "started.json");
    const script = join(dir, "record.cjs");
    await writeFile(
      script,
      `const e = process.env; require("fs").writeFileSync(process.argv[2], JSON.stringify({ maya: e.MAYA_SCRIPT_PATH || "", project: e.CORELINE_PROJECT_ID || "", entityType: e.CORELINE_ENTITY_TYPE || "", entityId: e.CORELINE_ENTITY_ID || "", task: e.CORELINE_TASK_ID || "" }));\n`,
    );
    let software: Record<string, unknown> = { maya: { env: { MAYA_SCRIPT_PATH: "/studio/maya" } }, photoshop: {} };
    let reads = 0;
    const call: ApiCall = async (_method, path) => {
      assert.match(path, /^\/api\/pipeline\/projects\/7\/effective$/);
      reads++;
      return config(software);
    };
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    cache.putRecords([{ type: "shot", id: 12, version: 1, fields: { code: "sh010", project: { type: "project", id: 7 } } }, { type: "note", id: 3, version: 1, fields: {} }]);
    const sync = new Sync({ server: "http://127.0.0.1:9", token: "unused", views: [], cache });
    const scans: unknown[] = [];
    const pluginsDir = join(dir, "integrations");
    const api = await startLocalApi({
      cache,
      sync,
      port: 0,
      token: "t0ken",
      contextPath: join(dir, "context.json"),
      call,
      apps: { maya: { path: process.execPath, args: [script, out] } },
      scan: { os: "linux", fsRoot: dir, home: "/nobody" },
      pluginsDir,
      onInstalls: (installs) => scans.push(installs),
    });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const headers = { [TOKEN_HEADER]: "t0ken" };
    const started = async () => {
      for (let i = 0; i < 50; i++) {
        const body = await readFile(out, "utf8").catch(() => "");
        if (body) return JSON.parse(body) as Record<string, string>;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("the program did not start");
    };
    try {
      const listed = (await (await fetch(`${base}/software?project=7`, { headers })).json()) as { software: Array<{ key: string; plugins: unknown }> };
      assert.deepEqual(
        listed.software.map((s) => [s.key, s.plugins]),
        [
          ["maya", [{ key: "coreline", loading: "auto" }]],
          ["photoshop", [{ key: "coreline", loading: "manual" }]],
        ],
      );
      assert.equal(scans.length, 1, "the scan was reported for the presence");

      const launched = await fetch(`${base}/launch`, { method: "POST", headers, body: JSON.stringify({ app: "maya", entity: { type: "shot", id: 12 } }) });
      assert.equal(launched.status, 202);
      const body = (await launched.json()) as { project: number; entity: unknown; task: unknown; plugins: unknown };
      assert.deepEqual([body.project, body.entity, body.task, body.plugins], [7, { type: "shot", id: 12 }, null, [{ key: "coreline", loading: "auto" }]]);
      assert.deepEqual(await started(), { maya: `${join(pluginsDir, "maya", "coreline")}${process.platform === "win32" ? ";" : ":"}/studio/maya`, project: "7", entityType: "shot", entityId: "12", task: "" });

      assert.equal((await fetch(`${base}/launch`, { method: "POST", headers, body: JSON.stringify({ app: "maya", entity: { type: "note", id: 3 } }) })).status, 400, "a record of no project");
      assert.equal((await fetch(`${base}/launch`, { method: "POST", headers, body: JSON.stringify({ app: "maya", entity: { type: "shot", id: 99 } }) })).status, 404);

      // The project disables the plugin: the server says the configuration changed, Deck's window hears it on /events.
      const events = await fetch(`${base}/events`, { headers });
      const reader = events.body!.getReader();
      software = { maya: { plugins: [] } };
      (sync as unknown as { apply(msg: unknown): Promise<void> }).apply({ t: "pipeline", project: 7 });
      let text = "";
      while (!text.includes("event: software")) text += new TextDecoder().decode((await reader.read()).value);
      assert.match(text, /event: software\ndata: \{"project":7\}/);
      await reader.cancel();
      const before = reads;
      await writeFile(out, "");
      assert.equal((await fetch(`${base}/launch`, { method: "POST", headers, body: JSON.stringify({ app: "maya", project: 7 }) })).status, 202);
      assert.equal(reads, before + 1, "the configuration was read again");
      assert.equal((await started()).maya, "", "nothing injected once disabled");
    } finally {
      await api.close();
      cache.close();
    }
  });

  test("a Photoshop launch waits for Deck to install the panel, within the time left; GET /plugins names the project's plugins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-panels-"));
    const out = join(dir, "started.txt");
    const script = join(dir, "record.cjs");
    await writeFile(script, `require("fs").writeFileSync(process.argv[2], "started");\n`);
    const software: Record<number, Record<string, unknown>> = { 7: { photoshop: {}, maya: {} }, 8: { photoshop: { plugins: [] } }, 9: { maya: {} } };
    const call: ApiCall = async (_method, path) =>
      path.startsWith("/api/records/") ? { type: "task", id: 1, version: 1, fields: { name: "paint", project: { type: "project", id: 7 } } } : config(software[Number(/projects\/(\d+)\//.exec(path)?.[1])] ?? {});
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    const sync = new Sync({ server: "http://127.0.0.1:9", token: "unused", views: [], cache });
    const asked: Array<{ app: string; project: number; timeoutMs: number }> = [];
    let answer: (app: string) => Promise<PanelOutcome> = async () => ({ status: "installed", version: "1.2.0", message: null });
    const api = await startLocalApi({
      cache,
      sync,
      port: 0,
      token: "t0ken",
      contextPath: join(dir, "context.json"),
      call,
      apps: { photoshop: { path: process.execPath, args: [script, out] }, maya: { path: process.execPath, args: [script, out] } },
      scan: { os: "linux", fsRoot: dir, home: "/nobody" },
      pluginsDir: join(dir, "integrations"),
      ensurePanel: async (app, project, timeoutMs) => {
        asked.push({ app, project, timeoutMs });
        return answer(app);
      },
    });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const headers = { [TOKEN_HEADER]: "t0ken" };
    const launch = async (body: unknown) => {
      const res = await fetch(`${base}/launch`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as { panel?: PanelOutcome } };
    };
    const plugins = async (query: string) => (await fetch(`${base}/plugins?${query}`, { headers })).json();
    try {
      assert.deepEqual(await plugins("program=photoshop"), { program: "photoshop", project: null, source: null, used: false, plugins: null }, "nothing launched yet");

      const first = await launch({ app: "photoshop", project: 7 });
      assert.equal(first.status, 202);
      assert.deepEqual(first.body.panel, { status: "installed", version: "1.2.0", message: null });
      assert.deepEqual(asked, [{ app: "photoshop", project: 7, timeoutMs: PANEL_WAIT_MS }]);

      // Maya loads its plugin through the launch: nothing to wait for. A disabled plugin: no wait either.
      assert.equal((await launch({ app: "maya", project: 7 })).body.panel, undefined);
      assert.equal((await launch({ app: "photoshop", project: 8 })).body.panel, undefined);
      assert.equal(asked.length, 1);

      // Deck's answer is slow: the launch still starts, with the reason.
      answer = async () => ({ status: "timeout", version: null, message: "still installing" });
      const late = await launch({ app: "photoshop", project: 7 });
      assert.equal(late.status, 202);
      assert.equal(late.body.panel?.status, "timeout");

      // A web command waits only within its deadline, minus a margin to start the program in time.
      answer = async () => ({ status: "installed", version: "1.2.0", message: null });
      const command = await api.runCommand("launch", { task: { type: "task", id: 1 }, program: "photoshop" }, Date.now() + 10_000);
      assert.equal(command.ok, true);
      assert.ok(asked.at(-1)!.timeoutMs <= 8000 && asked.at(-1)!.timeoutMs > 7000, `waited ${asked.at(-1)!.timeoutMs} ms`);
      const count = asked.length;
      const hurried = await api.runCommand("launch", { task: { type: "task", id: 1 }, program: "photoshop" }, Date.now() + 1500);
      assert.equal(hurried.ok, true, "started anyway");
      assert.equal((hurried as { result: { panel: PanelOutcome } }).result.panel.status, "timeout");
      assert.equal(asked.length, count, "no time left: Deck is not asked");

      // The panels ask which project they serve: the last launch of their program, or the one they name.
      assert.deepEqual(await plugins("program=photoshop"), { program: "photoshop", project: 7, source: "launch", used: true, plugins: ["coreline"] });
      assert.deepEqual(await plugins("program=photoshop&project=8"), { program: "photoshop", project: 8, source: "request", used: true, plugins: [] });
      assert.deepEqual(await plugins("program=photoshop&project=9"), { program: "photoshop", project: 9, source: "request", used: false, plugins: null });
      assert.equal((await fetch(`${base}/plugins`, { headers })).status, 400);
      assert.equal((await fetch(`${base}/plugins?program=photoshop&project=x`, { headers })).status, 400);
    } finally {
      await api.close();
      cache.close();
    }
  });

  test("Deck's answer to a panel request, as the launch reports it", () => {
    assert.deepEqual(panelOutcome({ ok: true, result: { status: "installed", version: "1.0.0" } }, 20_000), { status: "installed", version: "1.0.0", message: null });
    assert.deepEqual(panelOutcome({ ok: true, result: { status: "manual", message: "confirm in Creative Cloud" } }, 20_000), { status: "manual", version: null, message: "confirm in Creative Cloud" });
    assert.deepEqual(panelOutcome({ ok: true, result: { status: "failed", message: "UPIA: access denied" } }, 20_000), { status: "failed", version: null, message: "UPIA: access denied" });
    assert.equal(panelOutcome({ ok: true, result: { status: "weird" } }, 20_000).status, "failed");
    assert.match(panelOutcome({ ok: false, error: { code: "timeout", message: "x" } }, 20_000).message ?? "", /after 20 s/);
    assert.equal(panelOutcome({ ok: false, error: { code: "unsupported", message: "x" } }, 20_000).status, "unsupported");
    assert.deepEqual(panelOutcome({ ok: false, error: { code: "failed", message: "boom" } }, 20_000), { status: "failed", version: null, message: "boom" });
  });

  test("a Deck declares its installed software and declares it again after a scan", async () => {
    const wss = new WebSocketServer({ port: 0 });
    const decks: Array<Record<string, unknown>> = [];
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.t === "deck") decks.push(msg);
      });
      ws.send(JSON.stringify({ t: "hello", seq: 0 }));
    });
    const dir = await mkdtemp(join(tmpdir(), "agent-presence-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    const sync = new Sync({
      server: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
      token: "k",
      views: [],
      cache,
      deck: { device: "device-0001", name: "ws1", version: "0.1.0", commands: ["launch"], features: ["launch_entity"] },
    });
    const until = async (n: number) => {
      for (let i = 0; i < 100 && decks.length < n; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(decks.length, n);
    };
    try {
      sync.setInstalled([{ key: "maya", versions: ["2025"] }]);
      sync.start();
      await until(1);
      assert.deepEqual(decks[0], { t: "deck", protocol: 1, device: "device-0001", name: "ws1", version: "0.1.0", commands: ["launch"], features: ["launch_entity"], software: [{ key: "maya", versions: ["2025"] }] });
      sync.setInstalled([{ key: "maya", versions: ["2025"] }]);
      sync.setInstalled([{ key: "blender", versions: ["4.2.1"] }, { key: "maya", versions: ["2025"] }]);
      await until(2);
      assert.deepEqual(decks[1]!.software, [{ key: "blender", versions: ["4.2.1"] }, { key: "maya", versions: ["2025"] }], "an unchanged list is not sent again");
    } finally {
      await sync.stop();
      cache.close();
      wss.close();
    }
  });
});
