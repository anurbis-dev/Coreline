// Spike acceptance (ADR-0011): sync from a real server, serve from cache under 200 ms, follow changes, catch up after a restart.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer as createHttpServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../server/src/app.ts";
import { MetaService, type LoadedSchema } from "../../server/src/meta/meta.ts";
import { AuthService } from "../../server/src/auth/auth.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { SchemaCache } from "../../server/src/api/schema-cache.ts";
import { RealtimeHub } from "../../server/src/realtime/hub.ts";
import { applyBatch, type WriteOp } from "../../server/src/data/write.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { AgentCache } from "./cache.ts";
import { Sync } from "./sync.ts";
import type { ApiCall } from "@coreline/shared/node";
import { WebSocketServer } from "ws";
import { acceptLanguageHeader, defaultViews, LANGUAGE_TTL_MS, LEGACY_TOKEN_HEADER, serverCaller, ServerError, startLocalApi, TOKEN_HEADER } from "./local-api.ts";
import { PipelineService } from "../../server/src/pipeline/pipeline.ts";
import { keyIdentity, userDataDir, userIdentity } from "./data-dir.ts";

describe("agent spike", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let schema: LoadedSchema;
  let server = "";
  let apiKey = "";
  let dir = "";
  let personId = 0;
  let userId = 0;
  let auth!: AuthService;
  const P = { type: "project", id: 1 };
  const LOCAL_TOKEN = "local-test-token";
  const views = () => [{ name: "my_tasks", type: "task", filter: { field: "assignees", op: "contains", value: { me: true } }, sort: [{ field: "name" as const }] }];
  const write = (ops: WriteOp[]) => applyBatch(db.pool, schema, null, ops);

  /** Resolves when the sync reports a journal position at or after `seq`. */
  // The last seq each test's sync reported: a delta can arrive before `write` returns, and a waiter added after it
  // must still see it rather than wait forever.
  const lastSeen = new WeakMap<Array<(s: number) => void>, number>();
  const notify = (waiters: Array<(s: number) => void>) => (s: number) => {
    lastSeen.set(waiters, Math.max(lastSeen.get(waiters) ?? 0, s));
    waiters.forEach((w) => w(s));
  };
  const reached = (seq: number, waiters: Array<(s: number) => void>) =>
    new Promise<void>((resolve) => ((lastSeen.get(waiters) ?? 0) >= seq ? resolve() : waiters.push((s) => s >= seq && resolve())));

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "assignees", label: "Assignees", type: "multi_entity", filterable: true, settings: { targets: ["person"] } });
    schema = await meta.load();
    const w = await write([{ op: "create", type: "project", fields: { name: "P" } }, { op: "create", type: "person", fields: {} }]);
    personId = w.records[1]!.id;
    const ops: WriteOp[] = Array.from({ length: 300 }, (_, i) => ({
      op: "create",
      type: "task",
      fields: { project: P, name: `task ${String(i).padStart(3, "0")}`, assignees: i % 3 === 0 ? [{ type: "person", id: personId }] : [] },
    }));
    await write(ops);

    auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    const user = await auth.createUser({ login: "artist", name: "Artist", person: { type: "person", id: personId } });
    userId = user.id;
    await meta.createEntityType(null, { key: "publish", label: "Publish" });
    for (const [key, type] of [["path", "text"], ["template", "text"], ["version_number", "number"]] as const) await meta.createField(null, "publish", { key, label: key, type, filterable: true });
    await meta.createField(null, "publish", { key: "task", label: "Task", type: "entity", settings: { targets: ["task"] } });
    schema = await meta.load();
    await perms.saveRole("artist", "Artist", [
      { entityType: "task", ops: ["view"] },
      { entityType: "project", ops: ["view"] },
      { entityType: "publish", ops: ["view", "create"] },
    ]);
    await perms.assignRole("artist", { userId: user.id });
    apiKey = (await auth.createApiKey(user.id, "agent")).token;

    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    server = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    dir = await mkdtemp(join(tmpdir(), "agent-"));
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("syncs a view, serves records from the cache fast, follows changes, and catches up after a restart", async () => {
    const waiters: Array<(s: number) => void> = [];
    const onUpdate = notify(waiters);
    let cache = new AgentCache(join(dir, "cache.sqlite"));
    let sync = new Sync({ server, token: apiKey, views: views(), cache, onUpdate });
    const head = () => db.pool.query("SELECT seq FROM journal_counter").then((r) => Number(r.rows[0].seq));
    let target = await head();
    let ready = reached(target, waiters);
    sync.start();
    await ready;
    assert.equal(cache.getView("my_tasks")!.ids.length, 100);

    // Local API: the record comes from SQLite, not the server.
    const local = await startLocalApi({ cache, sync, port: 0, token: LOCAL_TOKEN });
    const base = `http://127.0.0.1:${(local.server.address() as AddressInfo).port}`;
    const id = cache.getView("my_tasks")!.ids[0]!;
    const samples: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      const res = await fetch(`${base}/records/task/${id}`, { headers: { [TOKEN_HEADER]: LOCAL_TOKEN } });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
    console.log(`open a task from the local cache: p95 ${p95.toFixed(2)} ms (budget 200 ms)`);
    assert.ok(p95 < 200, `open a task from the local cache: p95 ${p95.toFixed(1)} ms (budget 200 ms)`);
    const view = (await (await fetch(`${base}/views/my_tasks`, { headers: { [TOKEN_HEADER]: LOCAL_TOKEN } })).json()) as { records: unknown[] };
    assert.equal(view.records.length, 100);

    // Local API protection.
    assert.equal((await fetch(`${base}/status`)).status, 401);
    // Both header names carry the token: X-Coreline-Agent-Token, and the old name that plugins installed before the
    // rename still send (ADR-0035).
    assert.equal(TOKEN_HEADER, "x-coreline-agent-token");
    assert.equal((await fetch(`${base}/status`, { headers: { "X-Coreline-Agent-Token": LOCAL_TOKEN } })).status, 200);
    assert.equal((await fetch(`${base}/status`, { headers: { [LEGACY_TOKEN_HEADER]: LOCAL_TOKEN } })).status, 200);
    assert.equal((await fetch(`${base}/status`, { headers: { "X-Cuetrack-Agent-Token": LOCAL_TOKEN } })).status, 200);
    assert.equal((await fetch(`${base}/status`, { headers: { [LEGACY_TOKEN_HEADER]: "wrong" } })).status, 401);
    assert.equal((await fetch(`${base}/status`, { headers: { [TOKEN_HEADER]: "wrong", [LEGACY_TOKEN_HEADER]: LOCAL_TOKEN } })).status, 401, "the new header wins");
    assert.equal((await fetch(`${base}/status`, { headers: { [TOKEN_HEADER]: LOCAL_TOKEN, origin: "https://evil.example" } })).status, 403);
    // fetch() cannot set Host; a raw request can, like a DNS-rebinding page would.
    const rebinding = await new Promise<number>((resolve, reject) => {
      const r = request(`${base}/status`, { headers: { [TOKEN_HEADER]: LOCAL_TOKEN, host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on("error", reject);
      r.end();
    });
    assert.equal(rebinding, 403);

    // A change on the server reaches the cache without any action.
    const rec = await db.pool.query("SELECT version FROM e_task WHERE id = $1", [id]);
    const changed = await write([{ op: "update", type: "task", id, version: rec.rows[0].version, fields: { name: "renamed in browser" } }]);
    ready = reached(changed.seq!.last, waiters);
    await ready;
    assert.equal(cache.getRecord("task", id)!.fields.name, "renamed in browser");

    // Stop the agent, change things, start again: only the changes come over.
    await sync.stop();
    await local.close();
    cache.close();
    const unassign = await db.pool.query("SELECT id, version FROM e_task WHERE id = $1", [id]);
    await write([{ op: "update", type: "task", id, version: unassign.rows[0].version, fields: { assignees: [] } }]);
    const created = await write([{ op: "create", type: "task", fields: { project: P, name: "new while offline", assignees: [{ type: "person", id: personId }] } }]);
    target = await head();

    cache = new AgentCache(join(dir, "cache.sqlite"));
    sync = new Sync({ server, token: apiKey, views: views(), cache, onUpdate });
    ready = reached(target, waiters);
    sync.start();
    await ready;
    const ids = cache.getView("my_tasks")!.ids;
    assert.equal(ids.includes(id), false, "unassigned task left the view");
    assert.equal(ids.includes(created.records[0]!.id), true, "new task joined the view");
    assert.equal(cache.getRecord("task", created.records[0]!.id)!.fields.name, "new while offline");
    assert.equal(ids.length, 100);
    await sync.stop();
    cache.close();
  });

  test("launches software with the task context, which reads it and follows live changes", async () => {
    const waiters: Array<(s: number) => void> = [];
    const cache = new AgentCache(join(dir, "launch.sqlite"));
    let api: Awaited<ReturnType<typeof startLocalApi>> | null = null;
    const sync = new Sync({ server, token: apiKey, views: views(), cache, onUpdate: notify(waiters), onChange: (c) => api?.publish(c) });
    const head = Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);
    const ready = reached(head, waiters);
    sync.start();
    await ready;
    const script = join(import.meta.dirname, "../../../integrations/blender/tests/check_client.py");
    api = await startLocalApi({ cache, sync, port: 0, token: LOCAL_TOKEN, apps: { blender: { path: process.platform === "win32" ? "python" : "python3", args: [script] } }, scan: { fsRoot: await mkdtemp(join(tmpdir(), "empty-")) } });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const out = join(dir, "check.jsonl");
    process.env.CHECK_OUT = out;
    const task = cache.getView("my_tasks")!.ids[0]!;

    const bad = await fetch(`${base}/launch`, { method: "POST", headers: { [TOKEN_HEADER]: LOCAL_TOKEN }, body: JSON.stringify({ app: "maya" }) });
    assert.equal(bad.status, 404, "not configured and not installed");
    const launched = await fetch(`${base}/launch`, { method: "POST", headers: { [TOKEN_HEADER]: LOCAL_TOKEN }, body: JSON.stringify({ app: "blender", task: { type: "task", id: task } }) });
    assert.equal(launched.status, 202);

    const lines = async () => (await readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { kind: string; payload: any });
    const waitFor = async (kind: string) => {
      for (let i = 0; i < 100; i++) {
        const found = (await lines()).find((l) => l.kind === kind);
        if (found) return found.payload;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`the launched program did not report "${kind}": ${JSON.stringify(await lines())}`);
    };
    assert.deepEqual((await waitFor("context")).task, ["task", task]);
    assert.equal((await waitFor("context")).project, "1");
    assert.equal((await waitFor("record")).id, task);
    await waitFor("listening");

    // A change made elsewhere (the browser) reaches the program without any action in it.
    const v = await db.pool.query("SELECT version FROM e_task WHERE id = $1", [task]);
    await write([{ op: "update", type: "task", id: task, version: v.rows[0].version, fields: { name: "changed in the browser" } }]);
    assert.equal((await waitFor("change")).fields.name, "changed in the browser");

    await api.close();
    await sync.stop();
    cache.close();
  });

  test("creates folders, finds the next work file, and publishes through the local API", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-root-"));
    const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
    await new PipelineService(db.pool).saveStudio(null, {
      publish: { entityType: "publish" },
      roots: { work: { [os]: root } },
      keys: { version: { type: "int", pad: 3 }, ext: { type: "str" } },
      templates: {
        task_dir: { root: "work", kind: "folder", path: "tasks/{task.id}" },
        task_work: { root: "work", path: "@task_dir/work/t{task.id}_v{version}.{ext}" },
        task_pub: { root: "work", path: "@task_dir/pub/t{task.id}_v{version}.{ext}", publishType: "scene" },
      },
    }, await new MetaService(db.pool).load());
    const cache = new AgentCache(join(dir, "disk.sqlite"));
    const sync = new Sync({ server, token: apiKey, views: views(), cache });
    const api = await startLocalApi({ cache, sync, port: 0, token: LOCAL_TOKEN, call: serverCaller(server, apiKey) });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const post = async (path: string, body: unknown) => {
      const r = await fetch(`${base}/${path}`, { method: "POST", headers: { [TOKEN_HEADER]: LOCAL_TOKEN }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as any };
    };
    try {
      const id = Number((await db.pool.query("SELECT id FROM e_task ORDER BY id LIMIT 1")).rows[0].id);

      const folders = await post("folders", { type: "task", id });
      assert.equal(folders.status, 200, JSON.stringify(folders.body));
      assert.deepEqual(folders.body.folders, [join(root, "tasks", String(id))]);
      const none = await post("workfile", { type: "task", id, template: "task_work", values: { ext: "blend" }, latest: true });
      assert.deepEqual(none.body, { exists: false });
      const wf = await post("workfile", { type: "task", id, template: "task_work", values: { ext: "blend" } });
      assert.equal(wf.body.path, join(root, "tasks", String(id), "work", `t${id}_v001.blend`));
      await writeFile(wf.body.path, "scene");
      const latest = await post("workfile", { type: "task", id, template: "task_work", values: { ext: "blend" }, latest: true });
      assert.deepEqual(latest.body, { path: wf.body.path, version: 1, exists: true });
      const pub = await post("publish", { type: "task", id, template: "task_pub", file: wf.body.path });
      assert.equal(pub.status, 201, JSON.stringify(pub.body));
      assert.equal(pub.body.record.fields.version_number, 1);
      assert.equal(await readFile(join(root, "tasks", String(id), "pub", `t${id}_v001.blend`), "utf8"), "scene");
      assert.equal((await post("publish", { type: "task", id, template: "task_pub", file: wf.body.path })).body.plan.version, 2);
      // Server refusals come through with their status.
      assert.equal((await post("publish", { type: "task", id, template: "task_dir", file: wf.body.path })).status, 400);
      assert.equal((await post("folders", { type: "task", id: 99_999_999 })).status, 404);
    } finally {
      await api.close();
      cache.close();
    }
  });

  test("lists the project's software found on this machine and starts the allowed version in project context", { skip: process.platform === "win32" }, async () => {
    // A fake machine with two Blender versions; each "blender" records how it was started.
    const fsRoot = await mkdtemp(join(tmpdir(), "machine-"));
    const out = join(fsRoot, "started.txt");
    for (const v of ["4.1.1", "4.2.3"]) {
      const exe = join(fsRoot, "opt", `blender-${v}-linux-x64`, "blender");
      await mkdir(dirname(exe), { recursive: true });
      await writeFile(exe, `#!/bin/sh\necho "${v} $CORELINE_PROJECT_ID $CUETRACK_PROJECT_ID $STUDIO_FLAG $1" > "${out}"\n`);
      await chmod(exe, 0o755);
    }
    await new PipelineService(db.pool).saveStudio(null, {
      roots: {},
      keys: {},
      templates: {},
      software: { blender: { versions: ["4.2"], args: ["--from-coreline"], env: { STUDIO_FLAG: "on" } }, nuke: { label: "Nuke" } },
    }, await new MetaService(db.pool).load());
    const cache = new AgentCache(join(dir, "software.sqlite"));
    const sync = new Sync({ server, token: apiKey, views: views(), cache });
    const api = await startLocalApi({ cache, sync, port: 0, token: LOCAL_TOKEN, call: serverCaller(server, apiKey), scan: { os: "linux", fsRoot, home: "/nobody" } });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const headers = { [TOKEN_HEADER]: LOCAL_TOKEN };
    try {
      const sw = (await (await fetch(`${base}/software?project=1`, { headers })).json()) as any;
      const blender = sw.software.find((x: { key: string }) => x.key === "blender");
      assert.equal(blender.available, true);
      assert.equal(blender.configured, false);
      assert.deepEqual(blender.env, { STUDIO_FLAG: "on" });
      assert.deepEqual(blender.args, ["--from-coreline"]);
      assert.deepEqual(blender.installed.map((i: { version: string; allowed: boolean }) => [i.version, i.allowed]), [["4.2.3", true], ["4.1.1", false]]);
      assert.equal(sw.software.find((x: { key: string }) => x.key === "nuke").available, false);

      const launch = (body: unknown) => fetch(`${base}/launch`, { method: "POST", headers, body: JSON.stringify(body) });
      const started = await launch({ app: "blender", project: 1 });
      assert.equal(started.status, 202);
      assert.equal(((await started.json()) as any).version, "4.2.3");
      let line = "";
      for (let i = 0; i < 50 && !line; i++) {
        line = (await readFile(out, "utf8").catch(() => "")).trim();
        if (!line) await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(line, "4.2.3 1 1 on --from-coreline", "the project id under both names (ADR-0035)");
      assert.equal((await launch({ app: "blender", project: 1, version: "4.1.1" })).status, 404, "installed but not allowed in this project");
      assert.equal((await launch({ app: "maya", project: 1 })).status, 400, "not used in this project");
      assert.equal((await launch({ app: "nuke", project: 1 })).status, 404, "used but not installed");
    } finally {
      await api.close();
      cache.close();
    }
  });

  test("a record moved to the Trash leaves the agent's cache and comes back when restored (ADR-0076)", async () => {
    const waiters: Array<(s: number) => void> = [];
    schema = await new MetaService(db.pool).load();
    const cache = new AgentCache(join(dir, "trash.sqlite"));
    const sync = new Sync({ server, token: apiKey, views: views(), cache, onUpdate: notify(waiters) });
    const head = () => db.pool.query("SELECT seq FROM journal_counter").then((r) => Number(r.rows[0].seq));
    try {
      const ready = reached(await head(), waiters);
      sync.start();
      await ready;
      const before = cache.getView("my_tasks")!.ids.length;
      const id = cache.getView("my_tasks")!.ids[0]!;
      await reached((await write([{ op: "delete", type: "task", id }])).seq!.last, waiters);
      assert.equal(cache.getView("my_tasks")!.ids.length, before - 1);
      assert.ok(!cache.getView("my_tasks")!.ids.includes(id), "trashed: removed from the view");
      await reached((await write([{ op: "restore", type: "task", id }])).seq!.last, waiters);
      assert.ok(cache.getView("my_tasks")!.ids.includes(id), "restored: back in the view");
    } finally {
      await sync.stop();
      cache.close();
    }
  });

  test("serves panel fields from the schema and drops them when the schema changes", async () => {
    const waiters: Array<(s: number) => void> = [];
    const cache = new AgentCache(join(dir, "meta.sqlite"));
    const sync = new Sync({ server, token: apiKey, views: views(), cache, onUpdate: notify(waiters) });
    const head = Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);
    const ready = reached(head, waiters);
    sync.start();
    await ready;
    let schemaGets = 0;
    const call: ApiCall = async (method, path, body) => {
      if (method === "GET" && path.startsWith("/api/schema")) schemaGets++;
      return serverCaller(server, apiKey)(method, path, body);
    };
    const api = await startLocalApi({ cache, sync, port: 0, token: LOCAL_TOKEN, call, contextPath: join(dir, "meta-context.json") });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const headers = { [TOKEN_HEADER]: LOCAL_TOKEN };
    const get = async (path: string) => {
      const r = await fetch(`${base}${path}`, { headers });
      return { status: r.status, body: (await r.json()) as any };
    };
    try {
      const first = await get("/meta/task");
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.fields.some((f: { key: string }) => f.key === "status"), false);
      assert.equal(schemaGets, 1);
      const again = await get("/meta/task");
      assert.equal(again.status, 200);
      assert.equal(schemaGets, 1, "the schema stays in memory");
      assert.equal((await get("/meta/no_such_type")).status, 404);
      assert.equal(schemaGets, 1);

      const meta = new MetaService(db.pool);
      await meta.createStatusList(null, {
        key: "task_status",
        label: "Task status",
        statuses: [
          { key: "ip", label: "In progress", color: "#3399ff" },
          { key: "old", label: "Retired", color: "#111111", hidden: true },
        ],
      });
      await meta.createField(null, "task", { key: "status", label: "Status", type: "status", settings: { statusList: "task_status" } });
      let panel: { fields: Array<{ key: string; label: string; type: string; statuses?: Array<{ key: string; label: string; color: string }> }> } | null = null;
      for (let i = 0; i < 50; i++) {
        const res = await get("/meta/task");
        const status = res.body.fields?.find((f: { key: string }) => f.key === "status");
        if (status && schemaGets > 1) {
          panel = res.body;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(panel, "the schema cache was not dropped after the schema event");
      const status = panel!.fields.find((f) => f.key === "status")!;
      assert.deepEqual(status, { key: "status", label: "Status", type: "status", statuses: [{ key: "ip", label: "In progress", color: "#3399ff" }] });
      const name = panel!.fields.find((f) => f.key === "name")!;
      assert.deepEqual(name, { key: "name", label: "Name", type: "text" });
    } finally {
      await api.close();
      await sync.stop();
      cache.close();
    }
  });

  test("serves the account language and panel fields in the asked language (ADR-0121)", async () => {
    const cache = new AgentCache(join(dir, "language.sqlite"));
    const sync = new Sync({ server, token: apiKey, views: views(), cache });
    const meta = new MetaService(db.pool);
    await meta.createStatusList(null, {
      key: "review_status",
      label: "Review status",
      statuses: [{ key: "wip", label: "In progress", color: "#3399ff", names: { ru: "В работе" } }],
    });
    await meta.createField(null, "task", { key: "review", label: "Review", names: { ru: "Проверка" }, type: "status", settings: { statusList: "review_status" } });
    const review = (body: { fields?: Array<{ key: string }> }) => body.fields?.find((f) => f.key === "review") as any;
    const asked: string[] = [];
    let offline = false;
    const call: ApiCall = async (method, path, body) => {
      asked.push(path);
      if (offline) throw new TypeError("fetch failed");
      return serverCaller(server, apiKey)(method, path, body);
    };
    let now = 1_000_000;
    const api = await startLocalApi({ cache, sync, port: 0, token: LOCAL_TOKEN, call, now: () => now, contextPath: join(dir, "language-context.json") });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const get = async (path: string) => {
      const r = await fetch(`${base}${path}`, { headers: { [TOKEN_HEADER]: LOCAL_TOKEN } });
      return { status: r.status, body: (await r.json()) as any };
    };
    try {
      assert.deepEqual(await get("/language"), { status: 200, body: { language: null } });
      await auth.setLanguage(userId, "ru");
      assert.deepEqual((await get("/language")).body, { language: null }, "kept for a while");
      now += LANGUAGE_TTL_MS;
      assert.deepEqual((await get("/language")).body, { language: "ru" });
      assert.equal(asked.filter((p) => p === "/api/auth/me").length, 2);
      offline = true;
      now += LANGUAGE_TTL_MS;
      assert.deepEqual(await get("/language"), { status: 200, body: { language: "ru" } }, "offline: the last answer");
      offline = false;

      const russian = await get("/meta/task?language=ru");
      assert.equal(russian.status, 200);
      assert.deepEqual(review(russian.body), { key: "review", label: "Проверка", type: "status", statuses: [{ key: "wip", label: "В работе", color: "#3399ff" }] });
      const english = await get("/meta/task?language=en");
      assert.equal(review(english.body).statuses[0].label, "In progress");
      assert.equal(review((await get("/meta/task")).body).label, "Проверка", "no language: the account's, on the server");
      await get("/meta/task?language=ru");
      assert.deepEqual(asked.filter((p) => p.startsWith("/api/schema")), ["/api/schema?language=ru", "/api/schema?language=en", "/api/schema"], "one read per language");
      assert.equal((await get("/meta/task?language=xx")).status, 400);
    } finally {
      await auth.setLanguage(userId, null);
      await api.close();
      cache.close();
    }
  });
});

describe("agent panel routes", () => {
  test("an empty views list subscribes to my tasks and a non-empty list is kept", () => {
    const custom = [{ name: "all", type: "shot" }];
    assert.equal(defaultViews(custom), custom);
    assert.deepEqual(defaultViews([]), [
      { name: "my_tasks", type: "task", filter: { field: "assignees", op: "contains", value: { me: true } }, sort: [{ field: "due", dir: "asc" }] },
    ]);
  });

  test("update proxies one batch update, passes 409 through, and does not write the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-update-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    cache.putRecords([{ type: "task", id: 7, version: 1, fields: { name: "old", status: "wtg" } }]);
    const sync = new Sync({ server: "http://127.0.0.1:9", token: "unused", views: [], cache });
    const seen: unknown[] = [];
    let conflict = false;
    const call: ApiCall = async (method, path, body) => {
      seen.push({ method, path, body });
      if (conflict) {
        throw new ServerError(409, {
          error: { code: "conflict", message: "record changed (now version 4)", index: 0, current: { type: "task", id: 7, version: 4, fields: { status: "ip" } } },
        });
      }
      return { seq: { first: 1, last: 1 }, records: [{ type: "task", id: 7, version: 2, fields: { name: "old", status: "fin" } }] };
    };
    const api = await startLocalApi({ cache, sync, port: 0, token: "local-test-token", call, contextPath: join(dir, "context.json") });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const post = (body: unknown) => fetch(`${base}/update`, { method: "POST", headers: { [TOKEN_HEADER]: "local-test-token" }, body: JSON.stringify(body) });
    try {
      const ok = await post({ type: "task", id: 7, version: 1, fields: { status: "fin" } });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { type: "task", id: 7, version: 2, fields: { name: "old", status: "fin" } });
      assert.deepEqual(seen, [{ method: "POST", path: "/api/batch", body: { ops: [{ op: "update", type: "task", id: 7, version: 1, fields: { status: "fin" } }] } }]);
      assert.equal(cache.getRecord("task", 7)!.version, 1, "the route does not write the cache");
      assert.equal(cache.getRecord("task", 7)!.fields.status, "wtg");

      conflict = true;
      const stale = await post({ type: "task", id: 7, version: 1, fields: { status: "rev" } });
      assert.equal(stale.status, 409);
      const body = (await stale.json()) as { error: { current: { version: number; fields: { status: string } } } };
      assert.equal(body.error.current.version, 4);
      assert.equal(body.error.current.fields.status, "ip");
      assert.equal(cache.getRecord("task", 7)!.version, 1);
      assert.equal((await post({ type: "task", id: 7, fields: {} })).status, 400);
    } finally {
      await api.close();
      cache.close();
    }
  });

  test("the context file is the active task and environment variables do not write it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-context-"));
    const contextPath = join(dir, "context.json");
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    const sync = new Sync({ server: "http://127.0.0.1:9", token: "unused", views: [], cache });
    const api = await startLocalApi({ cache, sync, port: 0, token: "local-test-token", contextPath });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const headers = { [TOKEN_HEADER]: "local-test-token" };
    const prevType = process.env.CORELINE_TASK_TYPE;
    const prevId = process.env.CORELINE_TASK_ID;
    process.env.CORELINE_TASK_TYPE = "task";
    process.env.CORELINE_TASK_ID = "5";
    try {
      const missing = await fetch(`${base}/context`, { headers });
      assert.equal(missing.status, 200);
      assert.deepEqual(await missing.json(), { type: null, id: null });
      await assert.rejects(stat(contextPath), { code: "ENOENT" });

      const saved = await fetch(`${base}/context`, { method: "PUT", headers, body: JSON.stringify({ type: "shot", id: 9 }) });
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { type: "shot", id: 9 });
      assert.deepEqual(JSON.parse(await readFile(contextPath, "utf8")), { type: "shot", id: 9 });
      if (process.platform !== "win32") assert.equal((await stat(contextPath)).mode & 0o777, 0o600);
      assert.deepEqual(await (await fetch(`${base}/context`, { headers })).json(), { type: "shot", id: 9 });
      assert.equal((await fetch(`${base}/context`)).status, 401);
    } finally {
      if (prevType === undefined) delete process.env.CORELINE_TASK_TYPE;
      else process.env.CORELINE_TASK_TYPE = prevType;
      if (prevId === undefined) delete process.env.CORELINE_TASK_ID;
      else process.env.CORELINE_TASK_ID = prevId;
      await api.close();
      cache.close();
    }
  });

  test("a schema event during the schema fetch is not cached", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-meta-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    let onSchema: (() => void) | null = null;
    const sync = {
      connected: false,
      lastError: null,
      whenSchema(listener: () => void) {
        onSchema = listener;
        return () => {
          onSchema = null;
        };
      },
      whenPipeline: () => () => {},
      whenLanguage: () => () => {},
    } as unknown as Sync;
    const stale = { entityTypes: [{ key: "task", fields: [{ key: "name", label: "Name", type: "text" }] }] };
    const fresh = {
      entityTypes: [{
        key: "task",
        fields: [
          { key: "name", label: "Name", type: "text" },
          { key: "status", label: "Status", type: "status", settings: { statusList: "task_status" } },
        ],
      }],
      statusLists: { task_status: { statuses: [{ key: "ip", label: "In progress", color: "#3399ff" }, { key: "old", label: "Retired", color: "#111111", hidden: true }] } },
    };
    let schemaGets = 0;
    const call: ApiCall = async () => {
      schemaGets++;
      if (schemaGets === 1) {
        onSchema?.();
        return stale;
      }
      return fresh;
    };
    const api = await startLocalApi({ cache, sync, port: 0, token: "local-test-token", call, contextPath: join(dir, "context.json") });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const get = async () => {
      const r = await fetch(`${base}/meta/task`, { headers: { [TOKEN_HEADER]: "local-test-token" } });
      return { status: r.status, body: (await r.json()) as { fields: Array<{ key: string }> } };
    };
    try {
      const first = await get();
      assert.equal(first.status, 200);
      assert.equal(first.body.fields.some((f) => f.key === "status"), false);
      assert.equal(schemaGets, 1);
      const second = await get();
      assert.equal(schemaGets, 2, "the pre-event schema was cached");
      assert.equal(second.body.fields.some((f) => f.key === "status"), true);
      const third = await get();
      assert.equal(schemaGets, 2, "a fetch that finished after the event is cached");
      assert.equal(third.body.fields.some((f) => f.key === "status"), true);
    } finally {
      await api.close();
      cache.close();
    }
  });
});

describe("agent robustness (ADR-0033)", () => {
  /** A local API over a fresh cache, with a sync that never connects. */
  const local = async (dir: string, extra: Partial<Parameters<typeof startLocalApi>[0]> = {}, cache = new AgentCache(join(dir, "cache.sqlite"))) => {
    const sync = new Sync({ server: "http://127.0.0.1:9", token: "unused", views: [], cache });
    const api = await startLocalApi({ cache, sync, port: 0, token: "local-test-token", contextPath: join(dir, "context.json"), ...extra });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const headers = { [TOKEN_HEADER]: "local-test-token" };
    return { api, cache, base, headers };
  };

  test("a malformed escape in the path is a 400 and the agent keeps answering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-uri-"));
    const call: ApiCall = async () => ({ entityTypes: [] });
    const { api, cache, base, headers } = await local(dir, { call });
    try {
      for (const path of ["/meta/%E0%A4%A", "/records/%E0%A4%A/1", "/views/%E0%A4%A"]) {
        const res = await fetch(`${base}${path}`, { headers });
        assert.equal(res.status, 400, path);
        assert.deepEqual(await res.json(), { error: "malformed path" });
      }
      assert.equal((await fetch(`${base}/status`, { headers })).status, 200);
    } finally {
      await api.close();
      cache.close();
    }
  });

  test("POST /shutdown answers first, then stops; without a handler the route does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-shutdown-"));
    let stopped = 0;
    const withHandler = await local(dir, { onShutdown: () => stopped++ });
    const without = await local(dir, {}, new AgentCache(join(dir, "other.sqlite")));
    try {
      const res = await fetch(`${withHandler.base}/shutdown`, { method: "POST", headers: withHandler.headers });
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { stopping: true });
      for (let i = 0; i < 20 && !stopped; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(stopped, 1);
      assert.equal((await fetch(`${withHandler.base}/shutdown`, { method: "POST" })).status, 401, "the token is required");
      assert.notEqual((await fetch(`${without.base}/shutdown`, { method: "POST", headers: without.headers })).status, 202);
    } finally {
      await withHandler.api.close();
      await without.api.close();
      withHandler.cache.close();
      without.cache.close();
    }
  });

  test("the last software configuration of a project is saved, so configured programs start offline with its variables", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-offline-"));
    const out = join(dir, "started.json");
    const script = join(dir, "record.cjs");
    await writeFile(script, `require("fs").writeFileSync(process.argv[2], JSON.stringify({ project: process.env.CORELINE_PROJECT_ID || "", ocio: process.env.OCIO || "" }));\n`);
    const apps = { blender: { path: process.execPath, args: [script, out] } };
    const config = { config: { roots: {}, keys: {}, templates: {}, software: { blender: { label: "Blender", env: { OCIO: "/studio/config.ocio" } } } } };
    let mode: "online" | "offline" | "refused" = "online";
    const call: ApiCall = async (_method, path) => {
      if (mode === "offline") throw new TypeError("fetch failed");
      if (mode === "refused") throw new ServerError(404, { error: { code: "not_found", message: "no such project" } });
      assert.match(path, /^\/api\/pipeline\/projects\/1\/effective$/);
      return config;
    };
    const started = async () => {
      for (let i = 0; i < 50; i++) {
        const body = await readFile(out, "utf8").catch(() => "");
        if (body) return JSON.parse(body) as { project: string; ocio: string };
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("the program did not start");
    };
    const cachePath = join(dir, "cache.sqlite");
    const first = await local(dir, { call, apps, scan: { os: "linux", fsRoot: dir, home: "/nobody" } }, new AgentCache(cachePath));
    const sw = (await (await fetch(`${first.base}/software?project=1`, { headers: first.headers })).json()) as any;
    assert.deepEqual(sw.software[0].env, { OCIO: "/studio/config.ocio" });
    await first.api.close();
    first.cache.close();

    // A restarted agent with no server: the saved copy is used.
    mode = "offline";
    const second = await local(dir, { call, apps, scan: { os: "linux", fsRoot: dir, home: "/nobody" } }, new AgentCache(cachePath));
    const launch = (body: unknown) => fetch(`${second.base}/launch`, { method: "POST", headers: second.headers, body: JSON.stringify(body) });
    try {
      const offline = (await (await fetch(`${second.base}/software?project=1`, { headers: second.headers })).json()) as any;
      assert.deepEqual(offline.software[0].env, { OCIO: "/studio/config.ocio" });
      assert.equal((await launch({ app: "blender", project: 1 })).status, 202);
      assert.deepEqual(await started(), { project: "1", ocio: "/studio/config.ocio" });

      // Nothing saved for project 2: a program from the agent config still starts, without project variables.
      await writeFile(out, "");
      assert.equal((await fetch(`${second.base}/software?project=2`, { headers: second.headers })).status, 503);
      assert.equal((await launch({ app: "blender", project: 2 })).status, 202);
      assert.deepEqual(await started(), { project: "2", ocio: "" });
      assert.equal((await launch({ app: "maya", project: 2 })).status, 503, "a program found on disk needs the project's configuration");
    } finally {
      await second.api.close();
      second.cache.close();
    }

    // A refusal from the server is not answered from the saved copy.
    mode = "refused";
    const third = await local(dir, { call, apps, scan: { os: "linux", fsRoot: dir, home: "/nobody" } }, new AgentCache(cachePath));
    try {
      assert.equal((await fetch(`${third.base}/software?project=1`, { headers: third.headers })).status, 404);
      assert.equal((await fetch(`${third.base}/launch`, { method: "POST", headers: third.headers, body: JSON.stringify({ app: "blender", project: 1 }) })).status, 404);
    } finally {
      await third.api.close();
      third.cache.close();
    }
  });

  test("each server and user has its own data folder", () => {
    const a = userDataDir("/home/x/.coreline", "http://127.0.0.1:3000", userIdentity(1));
    assert.equal(a, userDataDir("/home/x/.coreline", "http://127.0.0.1:3000/", userIdentity(1)), "the origin decides, not a trailing slash");
    assert.notEqual(a, userDataDir("/home/x/.coreline", "http://127.0.0.1:3000", userIdentity(2)));
    assert.notEqual(a, userDataDir("/home/x/.coreline", "http://studio.example", userIdentity(1)));
    assert.notEqual(a, userDataDir("/home/x/.coreline", "http://127.0.0.1:3000", keyIdentity("ctk_a")));
    assert.equal(dirname(dirname(a)), "/home/x/.coreline");
  });
});

describe("agent ownership and server answers (ADR-0033)", () => {
  /** An HTTP server answering every request with `answer`, and counting WebSocket upgrades. */
  const fakeServer = async (answer: (req: IncomingMessage, res: ServerResponse) => void, upgrade?: (socket: Duplex) => void) => {
    const srv = createHttpServer(answer);
    let upgrades = 0;
    srv.on("upgrade", (_req, socket) => {
      upgrades++;
      if (upgrade) upgrade(socket);
      else socket.destroy();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    return { srv, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, upgrades: () => upgrades };
  };

  test("a cache of another owner, or with data and no owner, is emptied when claimed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-claim-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    try {
      const fill = () => {
        cache.putRecords([{ type: "task", id: 1, version: 1, fields: { name: "a" } }]);
        cache.setView("my_tasks", "task", [1], 5);
        cache.seq = 5;
        cache.putSaved("software:1", { blender: {} });
      };
      fill();
      assert.equal(cache.claim("ann"), true, "data of an unknown owner");
      assert.equal(cache.getRecord("task", 1), null);
      assert.equal(cache.getView("my_tasks"), null);
      assert.equal(cache.seq, null);
      assert.equal(cache.getSaved("software:1"), null);
      fill();
      assert.equal(cache.claim("ann"), false, "the same owner keeps the data");
      assert.equal(cache.getRecord("task", 1)?.fields.name, "a");
      assert.equal(cache.claim("bob"), true);
      assert.equal(cache.getRecord("task", 1), null);
      assert.equal(cache.claim("bob"), false);
    } finally {
      cache.close();
    }
  });

  test("an HTML refusal from a proxy is a ServerError with its status, and only gateway errors use the saved copy", async () => {
    let mode: "json" | "html403" | "html502" = "json";
    const fake = await fakeServer((_req, res) => {
      if (mode === "json") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ config: { roots: {}, keys: {}, templates: {}, software: { blender: { env: { OCIO: "/a.ocio" } } } } }));
      }
      res.writeHead(mode === "html403" ? 403 : 502, { "content-type": "text/html" });
      res.end("<html><body>Forbidden by proxy</body></html>");
    });
    const dir = await mkdtemp(join(tmpdir(), "agent-proxy-"));
    const cachePath = join(dir, "cache.sqlite");
    const call = serverCaller(fake.base, "key");
    const open = async () => {
      const cache = new AgentCache(cachePath);
      const sync = new Sync({ server: "http://127.0.0.1:9", token: "unused", views: [], cache });
      const api = await startLocalApi({ cache, sync, port: 0, token: "local-test-token", call, contextPath: join(dir, "context.json"), scan: { os: "linux", fsRoot: dir, home: "/nobody" } });
      const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
      const get = () => fetch(`${base}/software?project=1`, { headers: { [TOKEN_HEADER]: "local-test-token" } });
      return { cache, api, get };
    };
    try {
      mode = "html403";
      await assert.rejects(() => call("GET", "/api/anything"), (e: unknown) => e instanceof ServerError && e.status === 403);
      mode = "json";
      const first = await open();
      assert.equal((await first.get()).status, 200);
      await first.api.close();
      first.cache.close();

      mode = "html403";
      const second = await open();
      assert.equal((await second.get()).status, 403, "a refusal is not answered from the saved copy");
      await second.api.close();
      second.cache.close();

      mode = "html502";
      const third = await open();
      const res = await third.get();
      assert.equal(res.status, 200, "a gateway error counts as an unreachable server");
      assert.deepEqual(((await res.json()) as any).software[0].env, { OCIO: "/a.ocio" });
      await third.api.close();
      third.cache.close();
    } finally {
      fake.srv.close();
    }
  });

  test("sync stops on a 401 instead of retrying, and reconnects after other refusals", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-401-"));
    const refuse = (status: string) => (socket: Duplex) => socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    const denied = await fakeServer((_req, res) => res.end(), refuse("401 Unauthorized"));
    const busy = await fakeServer((_req, res) => res.end(), refuse("502 Bad Gateway"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    let unauthorized = 0;
    const stopsOn401 = new Sync({ server: denied.base, token: "revoked", views: [], cache, onUnauthorized: () => unauthorized++ });
    const retries = new Sync({ server: busy.base, token: "key", views: [], cache, onUnauthorized: () => unauthorized++ });
    try {
      stopsOn401.start();
      retries.start();
      await new Promise((r) => setTimeout(r, 2000));
      assert.equal(unauthorized, 1);
      assert.equal(denied.upgrades(), 1, "no retry after a 401");
      assert.match(stopsOn401.lastError ?? "", /401/);
      assert.ok(busy.upgrades() >= 2, `reconnected after a 502 (${busy.upgrades()} attempts)`);
    } finally {
      await stopsOn401.stop();
      await retries.stop();
      cache.close();
      denied.srv.close();
      busy.srv.close();
    }
  });
});

describe("the account language (ADR-0120)", () => {
  test("Accept-Language keeps only language tags", () => {
    assert.equal(acceptLanguageHeader("ru-RU, en-US"), "ru-RU,en-US");
    assert.equal(acceptLanguageHeader("ru\r\nX-Evil: 1,en"), "en");
    assert.equal(acceptLanguageHeader(""), null);
    assert.equal(acceptLanguageHeader(undefined), null);
  });

  test("sync sends the system languages, follows the account language, and the schema copy and Deck hear a change", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-language-"));
    const cache = new AgentCache(join(dir, "cache.sqlite"));
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    const headers: Array<string | undefined> = [];
    let socket: import("ws").WebSocket | null = null;
    wss.on("connection", (ws, req) => {
      headers.push(req.headers["accept-language"]);
      socket = ws;
      ws.send(JSON.stringify({ t: "hello", seq: 0, language: null }));
    });
    const sync = new Sync({ server: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`, token: "key", acceptLanguage: "ru-RU,en-US", views: [], cache });
    const heard: Array<string | null> = [];
    sync.whenLanguage((language) => heard.push(language));
    const names = ["Shot", "Шот"];
    let schemaGets = 0;
    const call: ApiCall = async () => ({ entityTypes: [{ key: "shot", label: names[Math.min(schemaGets++, 1)], fields: [] }] });
    const api = await startLocalApi({ cache, sync, port: 0, token: "local-test-token", call, contextPath: join(dir, "context.json") });
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    const auth = { [TOKEN_HEADER]: "local-test-token" };
    const status = async () => (await (await fetch(`${base}/status`, { headers: auth })).json()) as { language?: string | null };
    const until = async (check: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 20));
    };
    const events = await fetch(`${base}/events`, { headers: auth });
    const reader = events.body!.getReader();
    let streamed = "";
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        streamed += new TextDecoder().decode(value);
      }
    })().catch(() => {});
    try {
      assert.equal("language" in (await status()), false, "unknown before hello");
      sync.start();
      await until(async () => "language" in (await status()));
      assert.equal((await status()).language, null);
      assert.equal(headers[0], "ru-RU,en-US");
      assert.deepEqual(await (await fetch(`${base}/meta/shot`, { headers: auth })).json(), { key: "shot", label: "Shot", fields: [] });
      assert.deepEqual(heard, [], "the first hello is no change");
      const language = async () => ((await (await fetch(`${base}/language`, { headers: auth })).json()) as { language: string | null }).language;
      assert.equal(await language(), null, "from the socket's hello (ADR-0121)");

      socket!.send(JSON.stringify({ t: "language", language: "ru" }));
      await until(() => heard.length > 0);
      assert.deepEqual(heard, ["ru"]);
      assert.equal((await status()).language, "ru");
      await until(() => streamed.includes("event: schema"));
      assert.match(streamed, /event: schema\ndata: \{"language":"ru"\}/);
      assert.equal(((await (await fetch(`${base}/meta/shot`, { headers: auth })).json()) as { label: string }).label, "Шот", "the schema copy was dropped");
      assert.equal(await language(), "ru", "pushed by the socket, no server read");
      assert.equal(schemaGets, 2);

      // A reconnect whose hello says the same language changes nothing.
      socket!.send(JSON.stringify({ t: "language", language: "ru" }));
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(heard, ["ru"]);
    } finally {
      await reader.cancel().catch(() => {});
      await sync.stop();
      await api.close();
      cache.close();
      for (const c of wss.clients) c.terminate();
      wss.close();
    }
  });
});
