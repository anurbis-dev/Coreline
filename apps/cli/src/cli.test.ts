// ROADMAP "CLI" done criterion: build a schema, users, and roles and read data back with the CLI only.

import { after, before, describe, test } from "node:test";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../server/src/app.ts";
import { MetaService } from "../../server/src/meta/meta.ts";
import { AuthService } from "../../server/src/auth/auth.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { SchemaCache } from "../../server/src/api/schema-cache.ts";
import { RealtimeHub } from "../../server/src/realtime/hub.ts";
import { DeckRouter } from "../../server/src/realtime/decks.ts";
import { WebSocket } from "ws";
import { createTestDb, skipWithoutDb, type TestDb } from "../../server/src/db/testing.ts";
import { ensureStarterSetup } from "../../server/src/setup/starter.ts";
import { applyBatch } from "../../server/src/data/write.ts";
import { EXIT, parseDuration, run, UPLOAD_CHUNK, USAGE } from "./cli.ts";
import { base32Decode, hotp, totpStep } from "../../server/src/auth/totp.ts";
import { FakeOidcProvider } from "../../server/src/auth/testing-oidc.ts";
import { addDays, parseCsv } from "@coreline/shared";
import { DiskStorage, StorageRegistry } from "../../server/src/files/storage.ts";
import { FileService } from "../../server/src/files/files.ts";
import { makeZip } from "../../server/src/files/zip-testing.ts";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, mkdtempSync } from "node:fs";
import type { lookup } from "node:dns";

/** A resolver for webhook test sends: every name is this machine, which the sender must refuse. */
const localResolve = ((_host: string, _options: unknown, callback: (err: null, addresses: Array<{ address: string; family: number }>) => void) =>
  callback(null, [{ address: "127.0.0.1", family: 4 }])) as unknown as typeof lookup;
import { fileURLToPath } from "node:url";

test("coreline and its deprecated second name cuetrack run the same CLI", () => {
  // A throwaway home: starting the CLI moves ~/.cuetrack, and a test must not touch the real one.
  const home = mkdtempSync(join(tmpdir(), "cli-home-"));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const help = (bin: string) => execFileSync(process.execPath, [fileURLToPath(new URL(`../bin/${bin}.js`, import.meta.url)), "help"], { encoding: "utf8", env });
  assert.equal(help("coreline"), USAGE + "\n");
  assert.equal(help("cuetrack"), USAGE + "\n");
});

test("durations for time logs (ADR-0059)", () => {
  assert.deepEqual(["5400", "1h30m", "90m", "1.5h", "45s", "1h 2m 3s"].map(parseDuration), [5400, 5400, 5400, 5400, 45, 3723]);
  for (const bad of ["", "h", "1d", "-5", "abc", "0", "0m", "0.3"]) assert.throws(() => parseDuration(bad));
});

describe("coreline CLI end to end", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let server = "";
  let dir = "";

  /** Runs the CLI in-process as a given person (separate config files = separate terminals). */
  const cli = async (who: string, args: string[], opts: { stdin?: string; env?: Record<string, string>; interrupted?: Promise<void>; onOut?: (line: string) => void } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(args, {
      out: (t) => {
        out.push(t);
        opts.onOut?.(t);
      },
      err: (t) => err.push(t),
      readStdin: async () => opts.stdin ?? "",
      env: opts.env ?? {},
      configPath: join(dir, `${who}.json`),
      ...(opts.interrupted ? { interrupted: opts.interrupted } : {}),
    });
    const parse = (lines: string[]) => (lines.length === 1 ? JSON.parse(lines[0]!) : lines.map((l) => JSON.parse(l)));
    return { code, json: out.length ? parse(out) : null, error: err.length ? JSON.parse(err[0]!).error : null };
  };
  const ok = async (who: string, args: string[], opts?: Parameters<typeof cli>[2]) => {
    const r = await cli(who, args, opts);
    assert.equal(r.code, 0, `${args.join(" ")}: ${JSON.stringify(r.error)}`);
    return r.json;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "cli-files-")))]), "cli-test-secret-long", null);
    const decks = new DeckRouter();
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files, localSignIn: "admin", decks, sessionSecret: "cli-test-secret", webhookNet: { resolve: localResolve } } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    server = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms, decks });
    await hub.start(app.server);
    dir = await mkdtemp(join(tmpdir(), "cli-"));
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("help and usage errors", async () => {
    const help: string[] = [];
    await run(["help"], { out: (t) => help.push(t), err: () => {}, readStdin: async () => "", env: {}, configPath: join(dir, "x.json") });
    assert.equal(help[0], USAGE);
    assert.equal((await cli("nobody", ["frobnicate"])).code, EXIT.usage);
    assert.equal((await cli("nobody", ["whoami"])).code, EXIT.auth);
    assert.equal((await cli("nobody", ["login", "--server", server, "--login", "admin", "--password-stdin"], { stdin: "wrong" })).code, EXIT.auth);
    // Local sign-in (ADR-0029): the test server runs on this machine and allows it for "admin".
    assert.equal((await ok("local", ["login", "--server", server, "--local"])).user.login, "admin");
    assert.equal((await ok("local", ["whoami"])).user.login, "admin");
  });

  test("an administrator builds a schema, users, and roles; an artist reads only what the role allows", async () => {
    const me = await ok("admin", ["login", "--server", server, "--login", "admin", "--password-stdin"], { stdin: "admin-password\n" });
    assert.equal(me.user.login, "admin");
    assert.equal((await ok("admin", ["whoami"])).user.isAdmin, true);

    await ok("admin", ["schema", "add-status-list", "task_status", "--label", "Task status", "--statuses", "wtg:Waiting,ip:In progress,fin:Final"]);
    await ok("admin", ["schema", "add-type", "person", "--label", "Person", "--global"]);
    await ok("admin", ["schema", "add-field", "person", "name", "--label", "Name", "--type", "text"]);
    await ok("admin", ["schema", "add-type", "task", "--label", "Task", "--plural", "Tasks"]);
    await ok("admin", ["schema", "add-field", "task", "name", "--label", "Name", "--type", "text", "--required"]);
    const versions = (await ok("admin", ["schema", "versions"])) as { metaVersion: number; typeVersions: Record<string, number> };
    assert.equal(versions.typeVersions.task, versions.metaVersion, "the last change touched task");
    await ok("admin", ["schema", "add-field", "task", "status", "--label", "Status", "--type", "status", "--filterable", "--settings", '{"statusList":"task_status"}']);
    await ok("admin", ["schema", "add-field", "task", "assignees", "--label", "Assignees", "--type", "multi_entity", "--settings", '{"targets":["person"]}']);
    await ok("admin", ["schema", "add-field", "task", "cost", "--label", "Cost", "--type", "number"]);
    const job = await ok("admin", ["schema", "filterable", "task", "assignees", "on", "--wait"]);
    assert.equal(job.state, "done");
    const jobs = await ok("admin", ["schema", "jobs", "task"]);
    assert.deepEqual(jobs.jobs.map((j: { id: number; field: string }) => [j.id, j.field]), [[job.id, "assignees"]]);

    const batchFile = join(dir, "seed.json");
    await writeFile(
      batchFile,
      JSON.stringify({
        ops: [
          { op: "create", type: "project", ref: "p", fields: { name: "Moon" } },
          { op: "create", type: "person", ref: "ann", fields: { name: "Ann" } },
          { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "anim", status: "ip", assignees: [{ type: "person", ref: "ann" }], cost: 7 } },
          { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "comp", status: "wtg", cost: 9 } },
        ],
      }),
    );
    const seeded = await ok("admin", ["batch", batchFile]);
    const annPerson = seeded.records[1].id;

    const user = await ok("admin", ["users", "add", "ann", "--name", "Ann", "--person", `person:${annPerson}`, "--password-stdin"], { stdin: "ann-password-1" });
    await ok("admin", ["roles", "set", "artist", "--name", "Artist", "--rules", JSON.stringify([
      { entityType: "task", ops: ["view", "edit"], where: { field: "assignees", op: "contains", value: { me: true } }, fields: { view: ["name", "status"], edit: ["status"] } },
    ])]);
    await ok("admin", ["groups", "add", "artists", "--name", "Artists"]);
    await ok("admin", ["groups", "member", "artists", String(user.user.id)]);
    assert.deepEqual((await ok("admin", ["groups", "list"])).groups, [{ key: "artists", name: "Artists", members: [user.user.id] }]);
    await ok("admin", ["roles", "assign", "artist", "--group", "artists"]);
    assert.equal((await ok("admin", ["roles", "list"])).assignments.find((a: { role: string }) => a.role === "artist").group, "artists");
    // The starter roles file (ADR-0044) imports as is; importing it again just saves the same roles.
    // Imported under other keys, so the test's own "artist" role stays as set above.
    const starter = JSON.parse(await readFile(new URL("../../../templates/roles.json", import.meta.url), "utf8"));
    starter.roles = Object.fromEntries(Object.entries(starter.roles).map(([key, role]) => [`starter_${key}`, role]));
    assert.deepEqual((await ok("admin", ["roles", "import", "-"], { stdin: JSON.stringify(starter) })).saved, ["starter_producer", "starter_lead", "starter_artist", "starter_finance"]);
    assert.equal((await cli("admin", ["roles", "import", "-"], { stdin: JSON.stringify({ roles: {} }) })).code, EXIT.usage);
    const access = await ok("admin", ["users", "access", "Ann"]);
    assert.equal(access.user.login, "ann");
    assert.deepEqual(access.types.map((t: { key: string }) => t.key), ["task"]);
    assert.deepEqual(access.types[0].ops, { view: "filtered", create: "none", edit: "filtered", delete: "none" });
    assert.deepEqual(access.types[0].fields.edit, ["status"]);
    assert.equal((await ok("admin", ["users", "access", String(user.user.id), "--project", "1"])).project, 1);
    assert.equal((await cli("admin", ["users", "access", "nobody"])).code, EXIT.notFound);

    // Ann works from her own terminal.
    await ok("ann", ["login", "--server", server, "--login", "ann", "--password-stdin"], { stdin: "ann-password-1" });
    const mine = await ok("ann", ["query", "task", "--sort", "name"]);
    assert.deepEqual(mine.records.map((r: { fields: { name: string } }) => r.fields.name), ["anim"]);
    assert.equal("cost" in mine.records[0].fields, false);
    const task = mine.records[0];
    const updated = await ok("ann", ["update", "task", String(task.id), "--version", String(task.version), "--set", "status=fin"]);
    assert.equal(updated.records[0].fields.status, "fin");
    assert.equal((await cli("ann", ["update", "task", String(task.id), "--version", String(task.version), "--set", "status=ip"])).code, EXIT.conflict);
    assert.equal((await cli("ann", ["update", "task", String(task.id), "--version", String(task.version + 1), "--set", "name=x"])).code, EXIT.auth);
    assert.equal((await cli("ann", ["schema", "add-type", "asset", "--label", "Asset"])).code, EXIT.auth);
    assert.equal((await cli("ann", ["get", "task", "999999"])).code, EXIT.notFound);
    assert.deepEqual((await ok("ann", ["count", "task"])).count, 1);
    const history = await ok("ann", ["history", "task", String(task.id)]);
    assert.deepEqual(history.entries[0].changes, { status: ["ip", "fin"] });

    // Scripts and agents use an API key through the environment.
    const key = await ok("ann", ["keys", "create", "blender"]);
    const env = { CORELINE_SERVER: server, CORELINE_TOKEN: key.token };
    assert.equal((await ok("script", ["whoami"], { env })).via, "api_key");
    // The names from before the rename still work while the new ones are unset (ADR-0035).
    assert.equal((await ok("script", ["whoami"], { env: { CUETRACK_SERVER: server, CUETRACK_TOKEN: key.token } })).via, "api_key");
    assert.equal((await cli("script", ["whoami"], { env: { CORELINE_SERVER: server, CORELINE_TOKEN: "ctk_wrong", CUETRACK_TOKEN: key.token } })).code, EXIT.auth, "the new name wins");

    // Admin sees everything, including the field hidden from Ann, and paging with --all.
    const all = await ok("admin", ["query", "task", "--all", "--filter", '{"field":"cost","op":"gt","value":0}']);
    assert.equal(all.records.length, 2);
    // Counts per value (ADR-0048): buckets, and the panel's sections, each ignoring its own selection.
    assert.deepEqual((await ok("admin", ["group", "task", "cost", "--bucket", "5"])).groups, [{ value: 5, count: 2 }]);
    const sections = await ok("admin", ["group", "task", "--section", '{"field":"status","selection":{"field":"status","op":"in","value":["fin"]}}', "--section", '{"field":"assignees"}']);
    assert.deepEqual(sections.sections.status.groups.map((g: { value: string }) => g.value), ["fin", "wtg"]);
    assert.deepEqual(sections.sections.assignees, { groups: [{ value: { type: "person", id: 1 }, count: 1 }], total: 1, truncated: false });
    assert.equal((await cli("admin", ["group", "task", "cost", "--bucket", "fortnight"])).code, EXIT.usage);
    // A Filters panel tree with counts (ADR-0094): the project's phase, then the project, each node with its count.
    await ok("admin", ["schema", "add-field", "project", "phase", "--label", "Phase", "--type", "status", "--settings", '{"statusList":"task_status"}']);
    const tree = await ok("admin", ["tree", "task", "project>phase"]);
    assert.deepEqual(tree.levels, ["project.phase", "project"]);
    assert.equal(tree.nodes.length, 1);
    assert.deepEqual(tree.nodes[0].children.map((n: { value: { type: string }; count: number }) => [n.value.type, n.count]), [["project", tree.nodes[0].count]]);
    assert.equal((await ok("admin", ["tree", "task", "project>phase", "--depth", "1"])).nodes[0].children, undefined);
    assert.equal((await cli("admin", ["tree", "task", "status"])).code, EXIT.usage);
    // Summaries (ADR-0048): --agg FIELD:OP[:VALUES], --group PATH[:BUCKET].
    const summary = await ok("admin", ["aggregate", "task", "--agg", "count", "--agg", "cost:sum", "--agg", "status:percent:fin", "--group", "cost:5"]);
    assert.deepEqual(summary.values, { count: 2, "cost:sum": 16, "status:percent": 50 });
    assert.deepEqual(summary.groups, [{ by: [5], count: 2, values: { count: 2, "cost:sum": 16, "status:percent": 50 } }]);
    assert.equal((await cli("admin", ["aggregate", "task"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["aggregate", "task", "--agg", "cost"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["aggregate", "task", "--agg", "name:sum"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["aggregate", "task", "--agg", "cost:sum:5"])).code, EXIT.invalid, "values go with percent only");
    // Task templates (ADR-0058): off until tasks.model names them; the server's tests cover applying.
    assert.equal((await cli("admin", ["tasks"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "apply-template", "task"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "templates"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["tasks", "apply-template", "task", "--ids", "1"])).code, EXIT.invalid);
    // Inbox filters (ADR-0062).
    assert.equal((await cli("admin", ["notifications", "--reason", "mention"])).code, 0);
    assert.equal((await cli("admin", ["notifications", "--reason", "everything"])).code, EXIT.invalid, "the server refuses it");
    assert.equal((await cli("admin", ["notifications", "--reason", ""])).code, EXIT.usage);
    // Time logs (ADR-0059): off without the model.
    assert.equal((await cli("admin", ["tasks", "log", "1", "1h"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["tasks", "time", "1"])).code, EXIT.invalid);
    // Scheduling (ADR-0059): off without the model; the server's tests cover moving.
    assert.equal((await cli("admin", ["tasks", "schedule", "1"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "schedule", "1", "--end", "2027-01-01"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["tasks", "schedule", "1", "--end", "2027-01-01", "--version", "1"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["tasks", "schedule", "1", "--pauses", "[oops"])).code, EXIT.usage);
    // Split tasks (ADR-0071): usage checked locally, off without the model.
    assert.equal((await cli("admin", ["tasks", "split", "1"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "join", "1"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "join", "1", "--at", "2027-01-01", "--all"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "split", "1", "--at", "2027-01-05"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["tasks", "move", "1,2"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "move", "1,1", "--days", "2"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "move", "1", "--days", "0"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "move", "1", "--days", "1.5"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["tasks", "move", "1", "--days", "2"])).code, EXIT.invalid);
    // Workload (ADR-0064): off without the model; usage checked locally; the server's tests cover the grid.
    assert.equal((await cli("admin", ["workload", "--weeks", "4"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["workload", "--from", "next week"])).code, EXIT.usage);
    // A cell's tasks (ADR-0064 amendment of 2026-12-22): one person's week; off without the model like the grid.
    assert.equal((await cli("admin", ["workload", "--cell", "1"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["workload", "--cell", "1", "--weeks", "4"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["workload", "--cell", "x"])).code, EXIT.usage);
    // Board (ADR-0073): usage checked locally; the load needs the workload model.
    assert.equal((await cli("admin", ["board", "task"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["board", "task", "--by", "status", "--lanes", "status"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["board", "task", "--by", "status", "--load"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["board", "task", "--by", "nope"])).code, EXIT.invalid, "the server refuses an unknown field");
    assert.deepEqual((await ok("admin", ["board", "task", "--by", "status"])).columns.map((c: { count: number }) => c.count).reduce((a: number, b: number) => a + b, 0), 2);
    // Sorting through a link path (ADR-0048).
    assert.deepEqual((await ok("admin", ["query", "task", "--sort=-project.name,name"])).records.map((r: { fields: { name: string } }) => r.fields.name), ["anim", "comp"]);
    // A path with a type hint: the operation is the last known op name.
    assert.deepEqual((await ok("admin", ["aggregate", "task", "--agg", "project:project.name:max"])).values, { "project:project.name:max": "Moon" });
    assert.equal((await cli("admin", ["group", "task", "--section", '{"field":"cost"}', "--bucket", "day"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["group", "task", "cost", "--bucket", "week"])).code, EXIT.invalid, "the server refuses a date bucket on a number");
    const exported = await ok("admin", ["schema", "export"]);
    assert.equal(exported.format, "cuetrack-schema");
    assert.deepEqual((await ok("admin", ["schema", "import", "-", "--dry-run"], { stdin: JSON.stringify(exported) })).plan.conflicts, []);
  });

  test("query fields: add, read, filter, sort, redefine (ADR-0070)", async () => {
    await ok("admin", ["schema", "add-field", "person", "n_tasks", "--label", "Tasks", "--query", '{"type":"task","via":"assignees","op":"count"}']);
    const busy = await ok("admin", ["query", "person", "--filter", '{"field":"n_tasks","op":"gt","value":0}', "--sort=-n_tasks"]);
    assert.ok(busy.records.length >= 1);
    assert.ok(busy.records.every((r: { fields: { n_tasks: number } }) => r.fields.n_tasks > 0));
    await ok("admin", ["schema", "update-field", "person", "n_tasks", "--label", "Open tasks", "--query", '{"type":"task","via":"assignees","op":"count","filter":{"field":"status","op":"in","value":["wtg","ip"]}}']);
    const shown = await ok("admin", ["schema", "show"]);
    const field = shown.entityTypes.find((t: { key: string }) => t.key === "person").fields.find((f: { key: string }) => f.key === "n_tasks");
    assert.deepEqual([field.label, field.computed, field.type, field.settings.query.filter.field], ["Open tasks", true, "number", "status"]);
    // The records behind a value (ADR-0104): as many as it counts.
    const person = busy.records[0] as { id: number };
    const drill = await ok("admin", ["query-field", "records", "person", String(person.id), "n_tasks"]);
    const value = (await ok("admin", ["get", "person", String(person.id)])).fields.n_tasks;
    assert.equal(drill.type, "task");
    assert.deepEqual([drill.count, drill.records.length], [value, value]);
    assert.equal((await cli("admin", ["query-field", "records", "person", String(person.id), "name"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["query-field", "records", "person", String(person.id), "nope"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["query-field", "list", "person"])).code, EXIT.usage);
    // A definition alone, and one that changes the derived type.
    await ok("admin", ["schema", "update-field", "person", "n_tasks", "--query", '{"type":"task","via":"assignees","op":"latest","field":"status"}']);
    const again = (await ok("admin", ["schema", "show"])).entityTypes.find((t: { key: string }) => t.key === "person").fields.find((f: { key: string }) => f.key === "n_tasks");
    assert.deepEqual([again.type, again.settings.query.op, again.settings.statusList], ["status", "latest", "task_status"]);
    assert.equal((await cli("admin", ["schema", "add-field", "person", "bad", "--label", "Bad", "--query", '{"type":"task","via":"cost","op":"count"}'])).code !== 0, true);
    assert.equal((await cli("admin", ["schema", "add-field", "person", "bad", "--label", "Bad"])).code, EXIT.usage);
    // Kept: a retired field would show in later tests' list of retired fields.
  });

  test("formula fields: check, add, read, filter, sort, redefine (ADR-0093)", async () => {
    const checked = await ok("admin", ["formula", "check", "task", "cost * 2 +"]);
    assert.equal(checked.ok, false);
    assert.equal(checked.errors[0].code, "formula.error.unexpectedEnd");
    assert.equal(checked.errors[0].pointer, "cost * 2 +\n          ^");
    const good = await ok("admin", ["formula", "check", "task", "cost * 2"]);
    assert.deepEqual([good.ok, good.resultType, good.allowedTypes[0]], [true, "number", "number"]);
    assert.ok(good.values.length >= 1);
    await ok("admin", ["schema", "add-field", "task", "double_cost", "--label", "Double", "--formula", "cost * 2", "--decimals", "1"]);
    const rows = await ok("admin", ["query", "task", "--filter", '{"field":"double_cost","op":"gte","value":0}', "--sort=-double_cost"]);
    assert.ok(rows.records.every((r: { fields: { cost: number | null; double_cost: number | null } }) => r.fields.double_cost === r.fields.cost! * 2));
    await ok("admin", ["schema", "update-field", "task", "double_cost", "--formula", "cost * 3", "--type", "duration"]);
    const field = (await ok("admin", ["schema", "show"])).entityTypes.find((t: { key: string }) => t.key === "task").fields.find((f: { key: string }) => f.key === "double_cost");
    assert.deepEqual([field.type, field.computed, field.formula, field.settings.formula], ["duration", true, "local", "cost * 3"]);
    const bad = await cli("admin", ["schema", "add-field", "task", "bad", "--label", "Bad", "--formula", "cost +"]);
    assert.notEqual(bad.code, 0);
    // Kept: a retired field would show in later tests' list of retired fields.
  });

    test("upload sends a file in chunks and attaches it to a record", async () => {
    await ok("admin", ["schema", "add-field", "task", "movie", "--label", "Movie", "--type", "file"]);
    const bytes = randomBytes(UPLOAD_CHUNK * 2 + 12345);
    const path = join(dir, "plate.mov");
    await writeFile(path, bytes);
    const target = (await ok("admin", ["query", "task", "--limit", "1"])).records[0];
    const file = await ok("admin", ["upload", path, "--attach", `task:${target.id}:movie`, "--version", String(target.version)]);
    assert.equal(file.size, bytes.length);
    assert.equal(file.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(file.mime, "video/quicktime");
    assert.equal((await ok("admin", ["files", "show", String(file.id)])).name, "plate.mov");
    assert.equal((await ok("admin", ["get", "task", String(target.id)])).fields.movie.id, file.id);
    assert.equal((await cli("admin", ["files", "members", String(file.id)])).code, EXIT.invalid, "not an archive");
    // A model archive's members (ADR-0040).
    const zipPath = join(dir, "car.zip");
    await writeFile(zipPath, makeZip([{ name: "car/car.gltf", data: "{}" }, { name: "car/tex.png", data: "png", deflate: true }]));
    const zip = await ok("admin", ["upload", zipPath]);
    assert.deepEqual((await ok("admin", ["files", "members", String(zip.id)])).members, [{ path: "car/car.gltf", size: 2 }, { path: "car/tex.png", size: 3 }]);
    // Previews made again (ADR-0072 amendment): counted first; this server has no worker, so queueing is refused.
    await db.pool.query("UPDATE files SET kind = 'video', processed_at = '2026-01-01' WHERE id = $1", [file.id]);
    assert.deepEqual(await ok("admin", ["files", "regenerate", String(file.id), "--dry-run"]), {
      job: null,
      queued: 1,
      skipped: { processing: 0, noOriginal: 0, notMedia: 0, notAllowed: 0 },
      dryRun: true,
    });
    assert.equal((await ok("admin", ["files", "regenerate", "--before", "2026-02-01", "--dry-run"])).queued, 1);
    assert.equal((await ok("admin", ["files", "regenerate", "--before", "2025-12-01", "--dry-run"])).queued, 0);
    assert.equal((await cli("admin", ["files", "regenerate", String(file.id)])).code, EXIT.server, "no media worker");
    assert.equal((await cli("admin", ["files", "regenerate"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["files", "regenerate", String(file.id), "--project", "1"])).code, EXIT.usage);
    assert.deepEqual(await ok("admin", ["files", "jobs"]), { jobs: [] });
    assert.equal((await cli("admin", ["files", "jobs", "5"])).code, EXIT.notFound);
    // Cancelling (ADR-0072 amendment "cancel"; the flow itself is tested on the server with the real queue).
    assert.equal((await cli("admin", ["files", "jobs", "cancel", "5"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["files", "jobs", "cancel"])).code, EXIT.usage);
    // Colour management (ADR-0106): the file's own colour space at upload and later.
    const exrPath = join(dir, "plate.exr");
    await writeFile(exrPath, randomBytes(100));
    const exr = await ok("admin", ["upload", exrPath, "--color-space", "acescg", "--project", "1"]);
    assert.equal(exr.colorSpace, "acescg");
    assert.equal((await cli("admin", ["upload", exrPath, "--color-space", "p3"])).code, EXIT.invalid);
    assert.equal((await ok("admin", ["files", "color-space", String(file.id), "logc3"])).changed, true);
    assert.equal((await ok("admin", ["files", "show", String(file.id)])).colorSpace, "logc3");
    assert.equal((await ok("admin", ["files", "color-space", String(file.id), "logc3"])).changed, false, "no change, no event");
    assert.deepEqual(await ok("admin", ["files", "color-space", String(file.id), "--clear"]), { id: file.id, colorSpace: null, changed: true, regenerate: null });
    assert.equal((await cli("admin", ["files", "color-space", String(file.id), "nope"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["files", "color-space", String(file.id)])).code, EXIT.usage);
    const events = (await ok("admin", ["journal", "--type", "_file", "--id", String(file.id)])).events;
    assert.deepEqual(events.map((e: { changes: unknown }) => e.changes), [{ colorSpace: ["logc3", null] }, { colorSpace: [null, "logc3"] }]);
  });

  test("review get, export and import (ADR-0037)", async () => {
    const [a, b] = (await ok("admin", ["query", "task", "--limit", "2"])).records;
    const note = { id: "a1b2c3d4e5f60718", kind: "note", created_at: 1, updated_at: 1, data: { text: "Too dark", author: "Ann", created: 1, status: "open", ctx: null, shots: [] } };
    const pkg = { format: "sight-review", version: 1, app: "Sight", author: "Ann", asset: { id: "x", name: "a.png" }, annotations: [note], deleted: [] };
    const file = join(dir, "in.srev");
    await writeFile(file, "\ufeff" + JSON.stringify(pkg));
    const imp = await ok("admin", ["review", "import", "task", String(a.id), "movie", file]);
    assert.deepEqual(imp.stats, { added: 1, updated: 0, deleted: 0, unchanged: 0 });
    assert.equal((await ok("admin", ["review", "get", "task", String(a.id), "movie"])).rows[0].data.text, "Too dark");
    const out = join(dir, "out.srev");
    assert.deepEqual(await ok("admin", ["review", "export", "task", String(a.id), "movie", "--out", out]), { written: out, rows: 1, deleted: 0, shots: 0 });
    assert.equal((await ok("admin", ["review", "import", "task", String(b.id), "movie", "-"], { stdin: await text(createReadStream(out)) })).stats.added, 1);
    const written = JSON.parse(await text(createReadStream(out)));
    const api = await ok("admin", ["review", "export", "task", String(a.id), "movie"]);
    assert.deepEqual({ ...written, exported_at: 0 }, { ...api, exported_at: 0 });
    assert.equal((await ok("admin", ["review", "import", "task", String(b.id), "movie", "-"], { stdin: "\ufeff" + JSON.stringify(pkg) })).stats.unchanged, 1);
    assert.equal((await cli("admin", ["review", "get", "task", String(a.id), "name"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["review", "get", "task", "0x1F", "movie"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["review", "get", "task", String(a.id), "movie", "--out", out])).code, EXIT.usage);
    assert.equal((await cli("nobody", ["review", "frob", "task", "1", "movie"])).code, EXIT.usage, "usage before signing in");
    assert.equal((await cli("admin", ["review", "import", "task", String(a.id), "movie", join(dir, "missing.srev")])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["review", "export", "task", String(a.id)])).code, EXIT.usage);
    assert.equal((await cli("admin", ["review", "import", "task", String(a.id), "movie", "-"], { stdin: "not json" })).code, EXIT.invalid);
    // The note mirror (ADR-0042): this schema has no note type, so it does not run.
    const mirror = await ok("admin", ["review", "mirror-config"]);
    assert.equal(mirror.active, false);
    assert.match(mirror.problem, /no entity type "note"/);
    // Its note frame roles (ADR-0123) are off without the note type.
    assert.deepEqual(mirror.frames, { type: "note", frame: null, frameEnd: null, startFrame: {} });
    assert.equal((await cli("admin", ["review", "mirror", "task", String(a.id), "movie"])).code, EXIT.conflict);
    assert.equal((await cli("admin", ["review", "note", "task", String(a.id)])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["review", "note", "task"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["review", "mirror-config", "x"])).code, EXIT.usage);
  });

  test("client site branding (ADR-0101)", async () => {
    assert.deepEqual((await ok("admin", ["branding", "show"])).branding, { name: null, color: null, colorText: null, logo: null });
    const set = await ok("admin", ["branding", "set", "--name", "Acme Studio", "--color", "#E4572E"]);
    assert.deepEqual([set.branding.name, set.branding.color, set.branding.colorText], ["Acme Studio", "#e4572e", "#000000"]);
    assert.equal((await cli("admin", ["branding", "set", "--color", "orange"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["branding", "set"])).code, EXIT.usage);
    const svg = join(dir, "logo.svg");
    await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#e4572e"/></svg>');
    const logo = await ok("admin", ["branding", "logo", svg]);
    assert.match(logo.branding.logo, /^\/api\/client\/branding\/logo\/logo-[0-9a-f]{32}\.svg$/);
    const evil = join(dir, "evil.svg");
    await writeFile(evil, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.equal((await cli("admin", ["branding", "logo", evil])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["branding", "logo", join(dir, "missing.png")])).code, EXIT.usage);
    assert.equal((await cli("ann", ["branding", "set", "--name", "Hacked"])).code, EXIT.auth);
    assert.equal((await ok("admin", ["branding", "clear", "--logo"])).branding.logo, null);
    assert.equal((await ok("admin", ["branding", "show"])).branding.name, "Acme Studio");
    assert.deepEqual((await ok("admin", ["branding", "clear"])).branding, { name: null, color: null, colorText: null, logo: null });
  });

  test("settings and upload limits", async () => {
    const set = await ok("admin", ["settings", "set", "media.originals=delete", "uploads.maxActivePerUser=5"]);
    assert.equal(set.settings["media.originals"], "delete");
    assert.equal((await ok("admin", ["settings", "show"])).settings["uploads.maxActivePerUser"], 5);
    assert.equal((await cli("admin", ["settings", "set", "media.originals=burn"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["settings", "set"])).code, EXIT.usage);
    // The task model (ADR-0058), checked against this schema: tasks here have a name and a status, nothing else of it.
    assert.deepEqual((await ok("admin", ["settings", "set", 'tasks.model={"type":"task","name":"name","status":"status"}'])).settings["tasks.model"], { type: "task", name: "name", status: "status" });
    assert.equal((await cli("admin", ["settings", "set", 'tasks.model={"type":"task","link":"status"}'])).code, EXIT.invalid);
    assert.equal((await cli("ann", ["settings", "show"])).code, EXIT.auth);
    // The project bar (ADR-0045): anyone signed in reads it; only types that reader can see are listed.
    await ok("admin", ["settings", "set", 'ui.projectNav={"tabs":["task","no_such_type"]}']);
    assert.deepEqual((await ok("ann", ["settings", "ui"])).settings["ui.projectNav"], { tabs: ["task"] });
    await ok("admin", ["settings", "reset", "ui.projectNav"]);
    assert.equal((await ok("admin", ["settings", "reset", "media.originals", "uploads.maxActivePerUser"])).settings["media.originals"], "keep");
    assert.equal((await ok("ann", ["files", "limits"])).maxActive, 20);
  });

  test("studio holidays", async () => {
    // ADR-0071 amendment "holidays": anyone signed in lists them, administrators add and remove; each change is journaled.
    assert.deepEqual((await ok("ann", ["calendar", "holidays", "list"])).holidays, []);
    const added = await ok("admin", ["calendar", "holidays", "add", "2027-12-25", "Christmas", "Day", "--yearly"]);
    assert.deepEqual(added, { holidays: [{ date: "2027-12-25", name: "Christmas Day", yearly: true }], replaced: false });
    await ok("admin", ["calendar", "holidays", "add", "2027-01-06", "Studio day"]);
    const renamed = await ok("admin", ["calendar", "holidays", "add", "2027-01-06", "Studio party"]);
    assert.equal(renamed.replaced, true);
    assert.deepEqual(renamed.holidays.map((h: { date: string }) => h.date), ["2027-01-06", "2027-12-25"]);
    assert.deepEqual((await ok("ann", ["settings", "ui"])).settings["calendar.holidays"][0], { date: "2027-01-06", name: "Studio party" });
    assert.equal((await cli("ann", ["calendar", "holidays", "add", "2027-02-01", "Mine"])).code, EXIT.auth);
    assert.equal((await cli("admin", ["calendar", "holidays", "add", "2027-02-30", "Nope"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["calendar", "holidays", "add", "2027-02-01"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["calendar", "holidays", "remove", "2027-03-01"])).code, EXIT.notFound);
    const journal = await ok("admin", ["journal", "--type", "_settings"]);
    assert.ok(journal.events.some((e: { changes: Record<string, unknown> }) => "calendar.holidays" in e.changes));
    assert.deepEqual((await ok("admin", ["calendar", "holidays", "remove", "2027-01-06"])).holidays.map((h: { date: string }) => h.date), ["2027-12-25"]);
    await ok("admin", ["settings", "reset", "calendar.holidays"]);
    assert.equal((await cli("admin", ["calendar", "nope"])).code, EXIT.usage);
  });

  test("pipeline configuration and paths", async () => {
    const doc = { config: { roots: { work: { linux: "/p" } }, keys: { version: { type: "int", pad: 2 } }, templates: { task_dir: { root: "work", kind: "folder", path: "{project.name}/{task.name}" }, task_file: { root: "work", path: "@task_dir/{task.name}_v{version}.txt" } } } };
    const file = join(dir, "pipeline.json");
    await writeFile(file, JSON.stringify(doc));
    const saved = await ok("admin", ["pipeline", "set", file, "--expect-version", "none"]);
    assert.ok(saved.version);
    assert.equal((await cli("admin", ["pipeline", "set", file, "--expect-version", "none"])).code, EXIT.conflict);
    assert.equal((await ok("ann", ["pipeline", "show"])).config.templates.task_dir.path, "{project.name}/{task.name}");
    const anim = (await ok("admin", ["query", "task", "--filter", '{"field":"name","op":"is","value":"anim"}'])).records[0];
    const r = await ok("admin", ["paths", "task", String(anim.id), "--set", "version=4"]);
    const byKey = Object.fromEntries(r.templates.map((t: { key: string; path: string }) => [t.key, t.path]));
    assert.deepEqual(byKey, { task_dir: "Moon/anim", task_file: "Moon/anim/anim_v04.txt" });
    const parsed = await ok("admin", ["paths", "parse", "/p/Moon/anim/anim_v04.txt", "--project", String(r.project), "--find", "task"]);
    assert.equal(parsed.matches[0].values.version, 4);
    assert.deepEqual(parsed.matches[0].records.task, { id: anim.id });
    assert.equal((await cli("admin", ["paths", "parse", "/p/x"])).code, EXIT.usage);
    assert.equal((await ok("admin", ["pipeline", "history"])).versions.length, 1);
    const pinned = await ok("admin", ["pipeline", "pin", "--project", String(r.project)]);
    assert.equal(pinned.override.base, saved.version);
    assert.equal((await ok("admin", ["pipeline", "show", "--project", String(r.project), "--effective"])).pinned, true);
    assert.equal("base" in (await ok("admin", ["pipeline", "pin", "--project", String(r.project), "--version", "latest"])).override, false);
    assert.equal((await cli("admin", ["pipeline", "pin"])).code, EXIT.usage);
    assert.equal((await ok("ann", ["pipeline", "show", "--version", String(saved.version)])).version, saved.version);

    // Plugins per program (ADR-0051): the studio default, a project's own list, back to the default.
    const studioDoc = await ok("admin", ["pipeline", "show"]);
    await writeFile(file, JSON.stringify({ config: { ...studioDoc.config, software: { blender: { versions: ["4.2"] }, nuke: {} } } }));
    await ok("admin", ["pipeline", "set", file]);
    assert.deepEqual(await ok("ann", ["pipeline", "plugins", "blender"]), { software: "blender", project: null, plugins: ["coreline"], default: true, available: ["coreline"] });
    assert.deepEqual((await ok("ann", ["pipeline", "plugins", "nuke"])).plugins, []);
    const p = String(r.project);
    const none = await ok("admin", ["pipeline", "plugins", "blender", "--project", p, "--none"]);
    assert.deepEqual([none.plugins, none.default], [[], false]);
    const own = await ok("admin", ["pipeline", "show", "--project", p]);
    assert.deepEqual(own.override.software.blender, { versions: ["4.2"], plugins: [] }, "the studio entry is copied with the change");
    assert.deepEqual((await ok("admin", ["pipeline", "plugins", "blender", "--project", p, "--set", "coreline"])).plugins, ["coreline"]);
    assert.equal((await ok("admin", ["pipeline", "plugins", "blender", "--project", p, "--default"])).default, true);
    assert.equal((await cli("admin", ["pipeline", "plugins", "nuke", "--set", "coreline"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["pipeline", "plugins", "maya"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["pipeline", "plugins", "blender", "--none", "--default"])).code, EXIT.usage);
    assert.equal((await cli("ann", ["pipeline", "plugins", "blender", "--none"])).code, EXIT.auth);
  });

  test("bulk edits and undo", async () => {
    const tasks = (await ok("admin", ["query", "task", "--all"])).records as Array<{ id: number; fields: { cost?: number } }>;
    const ids = tasks.map((t) => t.id).join(",");
    const r = await ok("admin", ["bulk", "task", "--ids", ids, "--add", "cost=5", "--set", "status=ip", "--expect", String(tasks.length)]);
    assert.equal(r.matched, tasks.length);
    const costs = (await ok("admin", ["query", "task", "--all", "--filter", '{"field":"cost","op":"gt","value":0}'])).records;
    assert.ok(costs.every((t: { fields: { status: string } }) => t.fields.status === "ip"));
    assert.equal((await cli("admin", ["bulk", "task", "--ids", ids, "--add", "cost=x"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["bulk", "task", "--ids", ids, "--set", "status=ip", "--expect", "999"])).code, EXIT.conflict);
    // A dry run (ADR-0085) writes nothing and lists every refused record.
    const dry = await ok("admin", ["bulk", "task", "--ids", `${ids},999999`, "--add", "cost=1", "--dry-run"]);
    assert.deepEqual([dry.dryRun, dry.tx, dry.refusedTotal, dry.refused[0].id, dry.refused[0].code], [true, null, 1, 999999, "not_found"]);
    const undone = await ok("admin", ["undo", String(r.tx)]);
    assert.equal(undone.undone, r.changed);
  });

  test("automation rules: create, list, test, disable, runs (ADR-0087)", async () => {
    const tasks = (await ok("admin", ["query", "task", "--all"])).records as Array<{ id: number; version: number; fields: Record<string, unknown> }>;
    const ruleFile = join(dir, "rule.json");
    await writeFile(
      ruleFile,
      JSON.stringify({
        key: "final_costs_zero",
        name: "A Final task costs nothing more",
        type: "task",
        definition: { triggers: [{ on: "update", fields: ["status"] }], condition: { field: "status", op: "is", value: "fin" }, actions: [{ target: "self", set: { cost: 0 } }] },
      }),
    );
    const created = await ok("admin", ["automation", "create", "--file", ruleFile]);
    assert.equal(created.rule.key, "final_costs_zero");
    assert.deepEqual((await ok("admin", ["automation", "list"])).rules.map((r: { key: string }) => r.key), ["final_costs_zero"]);
    assert.equal((await ok("admin", ["automation", "show", "final_costs_zero"])).rule.enabled, true);
    const t = tasks.find((x) => x.fields.status !== "fin")!;
    const dry = await ok("admin", ["automation", "test", "final_costs_zero", "--id", String(t.id)]);
    assert.equal(dry.found, true);
    const v = (await ok("admin", ["get", "task", String(t.id)])).version as number;
    await ok("admin", ["update", "task", String(t.id), "--version", String(v), "--set", "status=fin", "--set", "cost=5"]);
    assert.equal((await ok("admin", ["get", "task", String(t.id)])).fields.cost, 0);
    const runs = await ok("admin", ["automation", "runs", "final_costs_zero"]);
    assert.equal(runs.runs[0].outcome, "changed");
    assert.equal((await ok("admin", ["automation", "disable", "final_costs_zero"])).rule.enabled, false);
    assert.equal((await cli("admin", ["automation", "create"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["automation", "show", "nope"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["automation", "frobnicate"])).code, EXIT.usage);
    // A formula value (ADR-0093, step 5): a refused formula comes back with a caret under the error's place.
    const badFile = join(dir, "bad-rule.json");
    await writeFile(badFile, JSON.stringify({ key: "bad_formula", name: "Bad", type: "task", definition: { triggers: [{ on: "update" }], actions: [{ target: "self", set: { cost: { formula: "cost + nope" } } }] } }));
    const bad = await cli("admin", ["automation", "create", "--file", badFile]);
    assert.equal(bad.code, EXIT.invalid);
    const [problem] = bad.error.details.details.errors;
    assert.equal(problem.at, "/actions/0/set/cost/formula");
    assert.equal(problem.pointer, "cost + nope\n       ^^^^");
    await ok("admin", ["automation", "delete", "final_costs_zero"]);
  });

  test("webhooks: create with the secret printed once, list, update, disable, rotate, delete (ADR-0091)", async () => {
    const hookFile = join(dir, "hook.json");
    const definition = { types: ["task"], ops: ["create", "update"], fields: ["status"] };
    await writeFile(hookFile, JSON.stringify({ key: "tasks_out", name: "Tasks out", url: "https://hooks.example.com/in", run_as: 1, definition }));
    const created = await ok("admin", ["webhooks", "create", "--file", hookFile]);
    assert.match(created.secret, /^whsec_/);
    assert.equal(created.webhook.state, "active");
    const listed = await ok("admin", ["webhooks", "list"]);
    assert.deepEqual(listed.webhooks.map((h: { key: string }) => h.key), ["tasks_out"]);
    assert.equal(JSON.stringify(listed).includes(created.secret), false);
    await writeFile(hookFile, JSON.stringify({ key: "tasks_out", name: "Tasks to the farm", url: "https://farm.example.com/in", run_as: 1, definition }));
    const updated = await ok("admin", ["webhooks", "update", "tasks_out", "--file", hookFile]);
    assert.deepEqual([updated.webhook.name, updated.webhook.url], ["Tasks to the farm", "https://farm.example.com/in"]);
    assert.equal((await ok("admin", ["webhooks", "disable", "tasks_out"])).webhook.state, "disabled");
    assert.equal((await ok("admin", ["webhooks", "enable", "tasks_out"])).webhook.state, "active");
    const rotated = await ok("admin", ["webhooks", "rotate-secret", "tasks_out"]);
    assert.notEqual(rotated.secret, created.secret);
    assert.ok(rotated.webhook.rotation.until);
    // A test send to a name that resolves to this machine is refused at connect time, logged as a ping delivery.
    const tested = await ok("admin", ["webhooks", "test", "tasks_out"]);
    assert.equal(tested.result.error, "refused_address");
    const log = await ok("admin", ["webhooks", "deliveries", "tasks_out", "--state", "failed"]);
    assert.deepEqual(log.deliveries.map((d: { id: string; op: string }) => [d.id, d.op]), [[tested.delivery, "ping"]]);
    assert.equal((await ok("admin", ["webhooks", "delivery", tested.delivery])).delivery.log[0].error, "refused_address");
    assert.equal((await cli("admin", ["webhooks", "redeliver", tested.delivery])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["webhooks", "delivery", "00000000-0000-4000-8000-000000000000"])).code, EXIT.notFound);
    await writeFile(hookFile, JSON.stringify({ key: "bad_url", name: "Bad", url: "http://hooks.example.com/", run_as: 1, definition }));
    assert.equal((await cli("admin", ["webhooks", "create", "--file", hookFile])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["webhooks", "create"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["webhooks", "show", "nope"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["webhooks", "frobnicate"])).code, EXIT.usage);
    await ok("admin", ["webhooks", "delete", "tasks_out"]);
    assert.equal((await cli("admin", ["webhooks", "show", "tasks_out"])).code, EXIT.notFound);
  });

  test("automation from-rollup: a status rollup as rules, its auto switched off (ADR-0087)", async () => {
    // A person's load from the tasks assigned to them (a multi link).
    await ok("admin", ["schema", "add-field", "person", "load", "--label", "Load", "--type", "status", "--settings", '{"statusList":"task_status"}']);
    const rollup = { type: "task", via: "assignees", field: "status", rules: [{ any: ["ip"], then: "ip" }], else: "wtg", auto: true };
    await ok("admin", ["schema", "update-field", "person", "load", "--settings", JSON.stringify({ rollup })]);
    const dry = await ok("admin", ["automation", "from-rollup", "person", "load", "--dry-run"]);
    assert.deepEqual(dry.rules.map((r: { key: string }) => r.key), ["person_load_rollup_1", "person_load_rollup_else"]);
    assert.equal(dry.dryRun, true);
    assert.deepEqual((await ok("admin", ["automation", "list"])).rules, [], "a dry run makes nothing");
    const made = await ok("admin", ["automation", "from-rollup", "person", "load"]);
    assert.deepEqual(made.rules.map((r: { key: string; enabled: boolean }) => [r.key, r.enabled]), [["person_load_rollup_1", true], ["person_load_rollup_else", true]]);
    assert.equal(made.wasAuto, true);
    const fields = (await ok("admin", ["schema", "show"])).entityTypes.find((t: { key: string }) => t.key === "person").fields;
    assert.equal(fields.find((f: { key: string }) => f.key === "load").settings.rollup.auto, false);
    assert.equal((await cli("admin", ["automation", "from-rollup", "person", "load"])).code, EXIT.conflict);
    assert.equal((await cli("admin", ["automation", "from-rollup", "person"])).code, EXIT.usage);
    for (const key of ["person_load_rollup_1", "person_load_rollup_else"]) await ok("admin", ["automation", "delete", key]);
  });

  test("automation import: a rule set, skipping what is taken or does not fit (ADR-0096)", async () => {
    // The starter set needs versions, which this schema does not have: every rule is skipped with its reason.
    const template = fileURLToPath(new URL("../../../templates/automation-rules.json", import.meta.url));
    const starter = await ok("admin", ["automation", "import", template, "--dry-run"]);
    assert.deepEqual(starter.created, []);
    assert.ok(starter.skipped.length > 0 && starter.skipped.every((s: { reason: string }) => /does not fit the schema/.test(s.reason)), JSON.stringify(starter.skipped));
    const setFile = join(dir, "rules.json");
    const rule = { key: "task_renamed_ip", name: "Renamed tasks start", type: "task", definition: { triggers: [{ on: "update", fields: ["name"] }], actions: [{ target: "self", set: { status: "ip" } }] } };
    await writeFile(setFile, JSON.stringify({ format: "coreline-automation", rules: [rule] }));
    const made = await ok("admin", ["automation", "import", setFile, "--disabled"]);
    assert.deepEqual(made.created.map((r: { key: string; enabled: boolean }) => [r.key, r.enabled]), [["task_renamed_ip", false]]);
    await writeFile(setFile, JSON.stringify([rule]));
    assert.deepEqual((await ok("admin", ["automation", "import", setFile])).skipped, [{ key: "task_renamed_ip", reason: "a rule with this key exists" }]);
    await writeFile(setFile, JSON.stringify({ rules: [rule] }));
    assert.equal((await cli("admin", ["automation", "import", setFile])).code, EXIT.usage);
    assert.equal((await cli("admin", ["automation", "import"])).code, EXIT.usage);
    await ok("admin", ["automation", "delete", "task_renamed_ip"]);
  });

  test("trash put, list and restore (ADR-0076)", async () => {
    const tasks = (await ok("admin", ["query", "task", "--all"])).records as Array<{ id: number }>;
    const two = tasks.slice(0, 2).map((t) => t.id);
    const put = await ok("admin", ["trash", "put", "task", "--ids", two.join(","), "--expect", "2"]);
    assert.equal(put.matched, 2);
    assert.ok(put.tx);
    const list = await ok("admin", ["trash", "list", "--type", "task", "--limit", "1"]);
    assert.equal(list.entries.length, 1);
    assert.ok(list.nextCursor, "a second page");
    const all = await ok("admin", ["trash", "list", "--type", "task", "--limit", "1", "--all"]);
    assert.deepEqual((Array.isArray(all) ? all : [all]).map((e: { id: number }) => e.id).sort((a: number, b: number) => a - b), [...two].sort((a, b) => a - b));
    assert.equal((await cli("admin", ["trash", "put", "task", "--ids", String(two[0])])).code, EXIT.invalid, "already in the Trash");
    const back = await ok("admin", ["trash", "restore", "task", "--ids", two.join(",")]);
    assert.equal(back.changed, 2);
    assert.equal((await ok("admin", ["trash", "list", "--type", "task"])).entries.length, 0);
    assert.equal((await cli("admin", ["trash", "put", "task"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["trash", "empty"])).code, EXIT.usage);
    // Permanent delete (ADR-0081): needs --yes, then the records are gone and the journal says so.
    const doomed = (await ok("admin", ["create", "task", "--set", 'project={"type":"project","id":1}', "--set", "name=Doomed"])).records[0].id as number;
    await ok("admin", ["trash", "put", "task", "--ids", String(doomed)]);
    assert.equal((await cli("admin", ["trash", "purge", "task", "--ids", String(doomed)])).code, EXIT.usage, "--yes is required");
    const purged = await ok("admin", ["trash", "purge", "task", "--ids", String(doomed), "--yes"]);
    assert.equal(purged.purged, 1);
    assert.equal((await cli("admin", ["undo", String(purged.tx)])).code, EXIT.invalid, "a purge cannot be undone");
    assert.equal((await ok("admin", ["trash", "list", "--type", "task"])).entries.length, 0);
  });

  test("feed rules and the ruled feed (ADR-0079)", async () => {
    const set = await ok("admin", ["feeds", "set", "task", "--rule", '{"statuses":true}']);
    assert.deepEqual(set.rule, { statuses: true });
    assert.deepEqual(await ok("admin", ["feeds", "show", "--type", "task"]), { task: { from: "studio", rule: { statuses: true } } });
    assert.equal((await ok("admin", ["feeds", "show", "--type", "shot"])).shot.from, "default");
    const ruled = await ok("admin", ["activity", "--type", "task", "--feed", "--show", "statuses", "--limit", "5"]);
    assert.equal(ruled.notes, false, "notes are not asked for");
    assert.ok(ruled.events.every((e: { op: string; changes: object }) => e.op === "update" && Object.keys(e.changes).join() === "status"));
    assert.equal((await cli("admin", ["activity", "--show", "notes"])).code, EXIT.usage, "--show needs --feed");
    assert.equal((await cli("admin", ["feeds", "set", "task", "--rule", '{"fields":["updated_at"]}'])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["feeds", "set", "task"])).code, EXIT.usage);
    assert.equal((await ok("admin", ["feeds", "reset", "task"])).rule, null);
    assert.ok("defaultRule" in (await ok("admin", ["feeds", "show"])));
  });

  test("duplicate (stage p27)", async () => {
    const tasks = (await ok("admin", ["query", "task", "--all"])).records as Array<{ id: number }>;
    const two = tasks.slice(0, 2).map((t) => t.id);
    const r = await ok("admin", ["duplicate", "task", "--ids", two.join(","), "--expect", "2", "--suffix", " (2)"]);
    assert.equal(r.ids.length, 2);
    assert.ok(r.tx);
    assert.equal((await cli("admin", ["duplicate", "task", "--ids", two.join(","), "--expect", "3"])).code, EXIT.conflict);
    assert.equal((await cli("admin", ["duplicate", "task"])).code, EXIT.usage);
    assert.equal((await ok("admin", ["undo", String(r.tx)])).undone, 2);

    // With the records linked under it (ADR-0086): the one link of "cjob" to "cshot" is found without naming it.
    await ok("admin", ["schema", "add-type", "cshot", "--label", "Shot", "--global"]);
    await ok("admin", ["schema", "add-field", "cshot", "code", "--label", "Code", "--type", "text"]);
    await ok("admin", ["schema", "add-type", "cjob", "--label", "Job", "--global"]);
    await ok("admin", ["schema", "add-field", "cjob", "name", "--label", "Name", "--type", "text"]);
    await ok("admin", ["schema", "add-field", "cjob", "shot", "--label", "Shot", "--type", "entity", "--filterable", "--settings", '{"targets":["cshot"]}']);
    await ok("admin", ["schema", "add-field", "cjob", "after", "--label", "After", "--type", "multi_entity", "--settings", '{"targets":["cjob"]}']);
    const shot = (await ok("admin", ["create", "cshot", "--set", "code=cli_dup"])).records[0].id as number;
    const link = `shot={"type":"cshot","id":${shot}}`;
    const up = (await ok("admin", ["create", "cjob", "--set", "name=up", "--set", link])).records[0].id as number;
    await ok("admin", ["create", "cjob", "--set", "name=down", "--set", link, "--set", `after=[{"type":"cjob","id":${up}}]`]);
    const related = (await ok("admin", ["duplicate", "related", "cshot", "--ids", String(shot)])).related as Array<{ type: string; link: string; count: number }>;
    assert.deepEqual(related, [{ type: "cjob", link: "shot", count: 2 }]);
    const w = await ok("admin", ["duplicate", "cshot", "--ids", String(shot), "--with", "cjob", "--reset", "status,dates"]);
    assert.deepEqual(w.related, { cjob: 2 });
    const copies = (await ok("admin", ["query", "cjob", "--filter", JSON.stringify({ field: "shot", op: "is", value: { type: "cshot", id: w.ids[0] } })])).records as Array<{ id: number; fields: Record<string, any> }>;
    const upCopy = copies.find((t) => t.fields.name === "up")!;
    assert.deepEqual(copies.find((t) => t.fields.name === "down")!.fields.after, [{ type: "cjob", id: upCopy.id }]);
    assert.equal((await ok("admin", ["undo", String(w.tx)])).undone, 3);
    const unlinked = await ok("admin", ["duplicate", "cshot", "--ids", String(shot), "--with", "cjob.shot", "--no-links"]);
    const loose = (await ok("admin", ["query", "cjob", "--filter", JSON.stringify({ field: "shot", op: "is", value: { type: "cshot", id: unlinked.ids[0] } })])).records as Array<{ fields: Record<string, any> }>;
    assert.equal(loose.find((t) => t.fields.name === "down")!.fields.after ?? null, null);
    assert.equal((await cli("admin", ["duplicate", "cshot", "--ids", String(shot), "--with", "cjob.nope"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["duplicate", "cshot", "--ids", String(shot), "--with", "task"])).code, EXIT.invalid, "no link of task to cshot");
    assert.equal((await cli("admin", ["duplicate", "cshot", "--ids", String(shot), "--with", "a.b.c"])).code, EXIT.usage);
  });

  test("CSV and EDL import (ADR-0063)", async () => {
    await ok("admin", ["schema", "add-type", "plate", "--label", "Plate", "--global"]);
    await ok("admin", ["schema", "add-field", "plate", "code", "--label", "Code", "--type", "text"]);
    await ok("admin", ["schema", "add-field", "plate", "cut_in", "--label", "Cut in", "--type", "number"]);
    const csv = 'Code;Cut In;Note\npl010;1001;"x; y"\npl020;1009;\n';
    const dry = await ok("admin", ["import", "plate", "-", "--map", "code=code,cut in=cut_in", "--dry-run"], { stdin: csv });
    assert.deepEqual([dry.creates, dry.errors, dry.tx], [2, [], undefined]);
    assert.equal((await ok("admin", ["query", "plate"])).records.length, 0);
    const done = await ok("admin", ["import", "plate", "-", "--map", "code=code,cut in=cut_in"], { stdin: csv });
    assert.equal(done.creates, 2);
    // Without --map the header names the fields; --match updates what is there.
    const again = await ok("admin", ["import", "plate", "-", "--match", "code"], { stdin: "code,cut_in\npl010,995\npl020,1009\n" });
    assert.deepEqual([again.updates, again.unchanged, again.creates], [1, 1, 0]);
    const edl = "TITLE: cut\nFCM: NON-DROP FRAME\n001  A001 V C 01:00:00:00 01:00:02:00 00:00:00:00 00:00:02:00\n* FROM CLIP NAME: pl030\n";
    const cut = await ok("admin", ["import", "plate", "-", "--edl", "--fps", "24", "--map", "name=code,cut_in=cut_in", "--match", "code"], { stdin: edl });
    assert.equal(cut.creates, 1);
    assert.deepEqual(cut.rows[0].changes.cut_in, [null, 1001]);
    await ok("admin", ["undo", String(cut.tx)]);
    // By record id, an empty cell clearing the value (ADR-0083).
    const pl010 = (await ok("admin", ["query", "plate", "--filter", '{"field":"code","op":"is","value":"pl010"}'])).records[0];
    const byId = await ok("admin", ["import", "plate", "-", "--match", "id", "--blanks", "clear"], { stdin: `id,cut_in\n${pl010.id},\n` });
    assert.deepEqual([byId.updates, byId.rows[0].changes.cut_in], [1, [995, null]]);
    assert.equal((await cli("admin", ["import", "plate", "-", "--blanks", "maybe"], { stdin: csv })).code, EXIT.invalid);
    assert.equal((await cli("admin", ["import", "plate", "-", "--edl", "--map", "name=code"], { stdin: edl })).code, EXIT.usage);
    assert.equal((await cli("admin", ["import", "plate", "-", "--map", "nope=code"], { stdin: csv })).code, EXIT.usage);
  });

  test("CSV export of records and of a saved view (ADR-0084)", async () => {
    // The plates the import test left: pl010 with no cut in (cleared by id), pl020 at 1009.
    const file = join(dir, "plates.csv");
    const written = await ok("admin", ["export", "csv", "plate", "--columns", "code,cut_in", "--sort=-cut_in", "--out", file]);
    assert.equal(written.written, file);
    const text = await readFile(file, "utf8");
    assert.ok(text.startsWith("\uFEFF"));
    // Descending puts empty values first, as the grid does.
    assert.deepEqual(parseCsv(text), [["Code", "Cut in"], ["pl010", ""], ["pl020", "1009"]]);
    // To stdout, raw (not JSON), with a filter, a separator for European spreadsheets and no byte order mark.
    let raw = "";
    const code = await run(["export", "csv", "plate", "--columns", "code", "--filter", '{"field":"cut_in","op":"gt","value":1000}', "--separator", ";", "--no-bom"], {
      out: (t) => (raw += t),
      write: (t) => (raw += t),
      err: () => {},
      readStdin: async () => "",
      env: {},
      configPath: join(dir, "admin.json"),
    });
    assert.equal(code, EXIT.ok);
    assert.equal(raw, "Code\r\npl020\r\n");
    const view = await ok("admin", ["views", "create", "plate", "--name", "Plates", "--definition", JSON.stringify({ fields: ["code"], sort: [{ field: "code", dir: "desc" }] })]);
    await ok("admin", ["export", "csv", "plate", "--view", String(view.id), "--out", file]);
    assert.deepEqual(parseCsv(await readFile(file, "utf8")), [["Code"], ["pl020"], ["pl010"]]);
    await ok("admin", ["export", "csv", "--view", String(view.id), "--out", file]);
    assert.equal((await cli("admin", ["export", "csv", "task", "--view", String(view.id)])).code, EXIT.invalid, "the view lists plates");
    assert.equal((await cli("admin", ["export", "csv"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["export", "xlsx", "plate"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["export", "csv", "plate", "--separator", "|"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["export", "csv", "plate", "--view", "1", "--filter", "{}"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["export", "csv", "plate", "--columns", "nope"])).code, EXIT.invalid);
    const unwritable = await cli("admin", ["export", "csv", "plate", "--out", join(dir, "no-such-folder", "x.csv")]);
    assert.deepEqual([unwritable.code, /cannot write/.test(unwritable.error.message)], [EXIT.usage, true]);
  });

  test("ordered lists of links (ADR-0043)", async () => {
    await ok("admin", ["schema", "add-type", "reel", "--label", "Reel", "--global"]);
    await ok("admin", ["schema", "add-field", "reel", "code", "--label", "Code", "--type", "text"]);
    await ok("admin", ["schema", "add-field", "reel", "items", "--label", "Items", "--type", "multi_entity", "--settings", '{"targets":["person"]}']);
    const tasks: Array<{ id: number }> = [];
    for (const name of ["Ivy", "Joe", "Kim"]) tasks.push((await ok("admin", ["create", "person", "--set", `name=${name}`])).records[0]);
    const reel = (await ok("admin", ["create", "reel", "--set", "code=dailies"])).records[0];
    const ids = (r: { items: Array<{ id: number }> }) => r.items.map((x) => x.id);
    const [a, b, c] = tasks.map((t) => t.id);
    assert.deepEqual(ids(await ok("admin", ["links", "reel", String(reel.id), "items", "--add", `${a},${c}`])), [a, c]);
    assert.deepEqual(ids(await ok("admin", ["links", "reel", String(reel.id), "items", "--add", `person:${b}`, "--before", String(c)])), [a, b, c]);
    const moved = await ok("admin", ["links", "reel", String(reel.id), "items", "--move", String(c), "--before", String(a)]);
    assert.deepEqual(ids(moved), [c, a, b]);
    assert.deepEqual(ids(await ok("admin", ["links", "reel", String(reel.id), "items", "--remove", String(a)])), [c, b]);
    assert.deepEqual(ids(await ok("admin", ["links", "reel", String(reel.id), "items"])), [c, b]);
    const filtered = await ok("admin", ["links", "reel", String(reel.id), "items", "--add-filter", JSON.stringify({ field: "id", op: "in", value: [a] }), "--before", String(c)]);
    assert.deepEqual(ids(filtered), [a, c, b]);
    await ok("admin", ["undo", String(filtered.tx)]);
    assert.deepEqual(ids(await ok("admin", ["links", "reel", String(reel.id), "items"])), [c, b]);
    assert.equal((await cli("admin", ["links", "reel", String(reel.id), "code"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["links", "reel", String(reel.id), "items", "--add", "1", "--remove", "2"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["bulk", "reel", "--ids", String(reel.id), "--before", `items={"type":"person","id":${a}}`])).code, EXIT.usage);
    assert.equal((await cli("admin", ["bulk", "reel", "--ids", String(reel.id), "--append", `items={"type":"person","id":${a}}`, "--move", `items={"type":"person","id":${a}}`])).code, EXIT.usage);
  });

  test("folders, work files, and publishes on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "cli-root-"));
    await ok("admin", ["schema", "add-type", "publish", "--label", "Publish"]);
    const publishFields: Array<[string, string]> = [["path", "text"], ["template", "text"], ["version_number", "number"], ["sha256", "text"], ["frame_range", "text"], ["size", "number"]];
    for (const [key, type] of publishFields)
      await ok("admin", ["schema", "add-field", "publish", key, "--label", key, "--type", type, "--filterable"]);
    await ok("admin", ["schema", "add-field", "publish", "task", "--label", "Task", "--type", "entity", "--settings", '{"targets":["task"]}']);
    const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
    const doc = {
      publish: { entityType: "publish" },
      roots: { work: { [os]: root } },
      keys: { version: { type: "int", pad: 3 }, ext: { type: "str" }, frame: { type: "frame", pad: 4 } },
      templates: {
        task_dir: { root: "work", kind: "folder", path: "{project.name}/{task.name}" },
        task_work: { root: "work", path: "@task_dir/work/{task.name}_v{version}.{ext}" },
        task_pub: { root: "work", path: "@task_dir/pub/{task.name}_v{version}.{ext}", publishType: "scene" },
        task_render: { root: "work", path: "@task_dir/render/v{version}/{task.name}.{frame}.{ext}", publishType: "render" },
      },
    };
    const file = join(dir, "pipeline2.json");
    await writeFile(file, JSON.stringify(doc));
    await ok("admin", ["pipeline", "set", file]);
    const anim = (await ok("admin", ["query", "task", "--filter", '{"field":"name","op":"is","value":"anim"}'])).records[0];

    const folders = (await ok("admin", ["folders", "task", String(anim.id)])).folders;
    assert.deepEqual(folders, [join(root, "Moon", "anim")]);

    const w1 = await ok("admin", ["workfile", "task", String(anim.id), "--template", "task_work", "--set", "ext=blend"]);
    assert.equal(w1.path, join(root, "Moon", "anim", "work", "anim_v001.blend"));
    await writeFile(w1.path, "scene v1");
    assert.equal((await ok("admin", ["workfile", "task", String(anim.id), "--template", "task_work", "--set", "ext=blend"])).version, 2);

    const p1 = await ok("admin", ["publish", w1.path, "--record", `task:${anim.id}`, "--template", "task_pub", "--description", "first"]);
    assert.equal(p1.plan.version, 1);
    assert.deepEqual(p1.files, [join(root, "Moon", "anim", "pub", "anim_v001.blend")]);
    assert.equal(p1.record.fields.version_number, 1);
    assert.equal(p1.record.fields.size, "scene v1".length);
    assert.deepEqual(p1.record.fields.task, { type: "task", id: anim.id });
    assert.equal((await ok("admin", ["publish", w1.path, "--record", `task:${anim.id}`, "--template", "task_pub"])).plan.version, 2);

    // An image sequence goes to its own version folder, frame by frame.
    const frames = await mkdtemp(join(tmpdir(), "frames-"));
    for (const f of [1, 2, 3]) await writeFile(join(frames, `out.${String(f).padStart(4, "0")}.exr`), `f${f}`);
    const seq = await ok("admin", ["publish", join(frames, "out.####.exr"), "--record", `task:${anim.id}`, "--template", "task_render"]);
    assert.equal(seq.record.fields.frame_range, "1-3");
    assert.equal(seq.files.length, 3);
    assert.equal(seq.files[0], join(root, "Moon", "anim", "render", "v001", "anim.0001.exr"));
    // A sequence into a template without frames is refused before anything is copied.
    const wrong = await cli("admin", ["publish", join(frames, "out.####.exr"), "--record", `task:${anim.id}`, "--template", "task_pub"]);
    assert.equal(wrong.code, EXIT.invalid, JSON.stringify(wrong.error));
    assert.equal((await cli("admin", ["publish", w1.path, "--template", "task_pub"])).code, EXIT.usage);
  });

  test("schema management commands", async () => {
    await ok("admin", ["schema", "add-type", "episode", "--label", "Episode"]);
    await ok("admin", ["schema", "add-field", "episode", "code", "--label", "Code", "--type", "text"]);
    await ok("admin", ["schema", "update-type", "episode", "--project-default", "false", "--display", "code", "--searchable", "false"]);
    const ep = (await ok("admin", ["schema", "show", "--project", "1"])).entityTypes.find((t: { key: string }) => t.key === "episode");
    assert.deepEqual([ep.enabled, ep.displayField, ep.searchable], [false, "code", false]);
    // Thumbnail sources (ADR-0028): new types have a thumbnail field; sources are set and reset.
    await ok("admin", ["schema", "add-type", "season", "--label", "Season", "--no-thumbnail"]);
    await ok("admin", ["schema", "update-type", "episode", "--thumbnail", '[{"field":"thumbnail"}]']);
    let types = (await ok("admin", ["schema", "show"])).entityTypes;
    assert.deepEqual(types.find((t: { key: string }) => t.key === "episode").thumbnail, [{ field: "thumbnail" }]);
    assert.equal(types.find((t: { key: string }) => t.key === "season").fields.some((f: { key: string }) => f.key === "thumbnail"), false);
    assert.equal((await cli("admin", ["schema", "update-type", "episode", "--thumbnail", '[{"field":"code"}]'])).code, EXIT.invalid);
    await ok("admin", ["schema", "update-type", "episode", "--thumbnail", "default"]);
    types = (await ok("admin", ["schema", "show"])).entityTypes;
    assert.equal(types.find((t: { key: string }) => t.key === "episode").thumbnail, null);
    await ok("admin", ["schema", "project-types", "1", "--set", "episode=true"]);
    // Field switches per project (ADR-0031).
    await ok("admin", ["schema", "add-field", "episode", "stereo", "--label", "Stereo", "--type", "text", "--project-default", "false"]);
    const stereo = async (args: string[] = []) => (await ok("admin", ["schema", "project-fields", "1", ...args])).fields.find((f: { field: string }) => f.field === "episode.stereo");
    assert.deepEqual(await stereo(), { field: "episode.stereo", enabled: false, switch: "default" });
    assert.deepEqual(await stereo(["--set", "episode.stereo=on"]), { field: "episode.stereo", enabled: true, switch: "on" });
    await ok("admin", ["schema", "update-field", "episode", "stereo", "--project-default", "true"]);
    assert.deepEqual(await stereo(["--set", "episode.stereo=default"]), { field: "episode.stereo", enabled: true, switch: "default" });
    assert.deepEqual(await stereo(["--set", "episode.stereo=off"]), { field: "episode.stereo", enabled: false, switch: "off" });
    assert.equal((await cli("admin", ["create", "episode", "--set", 'project={"type":"project","id":1}', "--set", "code=ep00", "--set", "stereo=left"])).code, EXIT.invalid);
    assert.equal((await cli("admin", ["schema", "project-fields", "1", "--set", "episode.code=off"])).code, EXIT.invalid, "the display field is always used");
    assert.equal((await cli("admin", ["schema", "project-fields", "1", "--set", "episode.stereo=maybe"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["schema", "project-fields", "1", "--set", "stereo=on"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["schema", "update-field", "episode", "stereo", "--project-default", "maybe"])).code, EXIT.usage);
    await ok("admin", ["schema", "project-fields", "1", "--set", "episode.stereo=default"]);
    await ok("admin", ["schema", "update-field", "episode", "code", "--label", "Episode code", "--unique", "true"]);
    await ok("admin", ["create", "episode", "--set", 'project={"type":"project","id":1}', "--set", "code=ep01"]);
    assert.equal((await cli("admin", ["create", "episode", "--set", 'project={"type":"project","id":1}', "--set", "code=ep01"])).code, EXIT.invalid);
    await ok("admin", ["schema", "retire-field", "episode", "code"]);
    assert.deepEqual((await ok("admin", ["schema", "retired"])).fields.map((f: { key: string }) => f.key), ["code"]);
    await ok("admin", ["schema", "restore-field", "episode", "code"]);
    await ok("admin", ["schema", "update-status-list", "task_status", "--statuses", '[{"key":"wtg","label":"Waiting"},{"key":"ip","label":"In progress"},{"key":"fin","label":"Final"},{"key":"omt","label":"Omitted","hidden":true}]']);
    await ok("admin", ["schema", "order-fields", "task", "status,name"]);
    // Default values (ADR-0030): plain text or JSON; null removes; invalid ones are refused.
    await ok("admin", ["schema", "update-field", "task", "status", "--default", "wtg"]);
    await ok("admin", ["schema", "add-field", "task", "due", "--label", "Due", "--type", "date", "--default", '{"today":true}']);
    assert.equal((await cli("admin", ["schema", "update-field", "task", "status", "--default", "omt"])).code, EXIT.invalid, "hidden status");
    const created = (await ok("admin", ["create", "task", "--set", 'project={"type":"project","id":1}', "--set", "name=layout", "--tz", "UTC"])).records[0];
    assert.deepEqual([created.fields.status, created.fields.due], ["wtg", new Date().toISOString().slice(0, 10)]);
    await ok("admin", ["schema", "update-field", "task", "status", "--default", "null"]);
    const status = (await ok("admin", ["schema", "show"])).entityTypes.find((t: { key: string }) => t.key === "task").fields.find((f: { key: string }) => f.key === "status");
    assert.equal(status.settings.default, undefined);
    await ok("admin", ["schema", "retire-type", "episode"]);
    await ok("admin", ["schema", "restore-type", "episode"]);
    assert.equal((await cli("admin", ["schema", "retire-type", "project"])).code, EXIT.invalid);
  });

  test("query with linked columns and relative dates", async () => {
    const r = await ok("admin", ["query", "task", "--limit", "5", "--tz", "Europe/Berlin", "--filter", '{"field":"created_at","op":"in_last","value":{"n":1,"unit":"day"}}', "--columns", '[{"path":"project.name"}]']);
    assert.ok(r.records.length > 0);
    assert.equal(r.records[0].columns["project.name"], "Moon");
    assert.equal((await cli("admin", ["query", "task", "--columns", '[{"path":"nope.x"}]'])).code, EXIT.invalid);
  });

  test("a project banner field and its picture column (ADR-0078)", async () => {
    await ok("admin", ["schema", "add-field", "project", "banner", "--label", "Banner", "--type", "image"]);
    const r = await ok("admin", ["query", "project", "--columns", '[{"picture":{"field":"banner","large":true}}]']);
    assert.ok(r.records.length > 0);
    assert.equal(r.records[0].columns["@picture:banner"], null, "no banner uploaded yet");
    assert.equal((await cli("admin", ["query", "project", "--columns", '[{"picture":{"field":"name"}}]'])).code, EXIT.invalid);
  });

  test("views, search, and activity", async () => {
    const v = await ok("admin", ["views", "create", "task", "--name", "Mine", "--shared", "true", "--definition", '{"filter":{"search":"anim"},"fields":["name","status"]}']);
    assert.equal((await ok("ann", ["views", "list", "task"])).views[0].name, "Mine");
    assert.equal((await ok("admin", ["views", "update", String(v.id), "--name", "Animation", "--version", String(v.version)])).name, "Animation");
    assert.equal((await cli("admin", ["views", "create", "task", "--name", "bad", "--definition", '{"fields":["nope"]}'])).code, EXIT.invalid);
    // A dashboard grid widget's read (ADR-0074): the view's columns and a page of rows.
    const rows = await ok("ann", ["views", "rows", String(v.id), "--limit", "5"]);
    assert.deepEqual([rows.view.id, rows.columns.map((c: { key: string }) => c.key)], [v.id, ["name", "status"]]);
    assert.ok(Array.isArray(rows.records));
    // Default views per project and role (ADR-0065).
    assert.deepEqual((await ok("admin", ["views", "default", "set", "task", "--view", String(v.id), "--role", "artist"])).slot, { entityType: "task", project: null, role: "artist" });
    assert.equal((await ok("admin", ["views", "default", "list", "task"])).defaults[0].view.id, v.id);
    const annId = (await ok("admin", ["users", "access", "Ann"])).user.id;
    assert.equal((await ok("admin", ["views", "default", "check", "task", "--user", String(annId)])).default.view, v.id);
    assert.equal((await ok("admin", ["views", "default", "clear", "task", "--role", "artist"])).view, null);
    assert.equal((await cli("admin", ["views", "default", "set", "task"])).code, EXIT.usage);
    assert.equal((await cli("ann", ["views", "default", "list", "task"])).code, EXIT.auth);
    // Record page and create form layouts per project and role (ADR-0069).
    const set = await ok("admin", ["layouts", "set", "task", "--kind", "page", "--role", "artist", "--layout", '{"headerFields":["status"],"sections":[{"title":"Main","fields":["name"]}]}']);
    assert.deepEqual(set.slot, { entityType: "task", kind: "page", project: null, role: "artist" });
    assert.equal((await ok("ann", ["layouts", "get", "task"])).page.layout.sections[0].title, "Main");
    assert.equal((await ok("admin", ["layouts", "list", "task"])).layouts[0].role.key, "artist");
    assert.deepEqual((await ok("admin", ["layouts", "check", "task", "--user", String(annId)])).page.hidden, []);
    assert.equal((await ok("admin", ["layouts", "clear", "task", "--kind", "page", "--role", "artist"])).layout, null);
    assert.equal((await ok("ann", ["layouts", "get", "task"])).page, null);
    assert.equal((await cli("admin", ["layouts", "set", "task", "--kind", "page"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["layouts", "clear", "task"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["layouts", "set", "task", "--kind", "form", "--layout", '{"sections":[{"fields":["nope"]}]}'])).code, EXIT.invalid);
    assert.equal((await cli("ann", ["layouts", "list", "task"])).code, EXIT.auth);
    assert.equal((await ok("admin", ["views", "delete", String(v.id)])).deleted, v.id);
    const found = await ok("admin", ["search", "anim"]);
    assert.ok(found.results.some((g: { type: string }) => g.type === "task"));
    const feed = await ok("admin", ["activity", "--limit", "3"]);
    assert.equal(feed.events.length, 3);
    // The journal as a reader sees it (ADR-0068): one kind of change, a time window, a field's history.
    const creates = await ok("ann", ["activity", "--op", "create", "--from", "2000-01-01", "--limit", "5"]);
    assert.ok(creates.events.every((e: { op: string }) => e.op === "create"));
    const task = creates.events.find((e: { type: string }) => e.type === "task");
    if (task) assert.ok((await ok("ann", ["activity", "--type", "task", "--id", String(task.id), "--field", "status"])).events.every((e: { changes: object }) => Object.keys(e.changes).join() === "status"));
    assert.equal((await cli("ann", ["activity", "--from", "yesterday"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["search"])).code, EXIT.usage);
  });

  test("journal: the admin audit view with filters and paging", async () => {
    const byAnn = await ok("admin", ["journal", "--actor", "ann", "--type", "task", "--op", "update"]);
    assert.ok(byAnn.events.length > 0);
    assert.ok(byAnn.events.every((e: { actor: { login: string }; entityType: string; op: string }) => e.actor.login === "ann" && e.entityType === "task" && e.op === "update"));
    const first = byAnn.events.at(-1);
    const sameById = await ok("admin", ["journal", "--actor", String(first.actor.id), "--type", "task", "--id", String(first.entityId), "--to", new Date(Date.now() + 60_000).toISOString()]);
    assert.ok(sameById.events.some((e: { seq: number }) => e.seq === first.seq));
    const page = await ok("admin", ["journal", "--type", "_settings", "--limit", "1"]);
    assert.equal(page.events.length, 1);
    assert.equal(typeof page.next, "string");
    assert.ok((await ok("admin", ["journal", "--type", "_settings", "--before", page.next])).events.every((e: { seq: number }) => e.seq < page.events[0].seq));
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const timed = await ok("admin", ["journal", "--type", "_settings", "--from", since, "--limit", "1"]);
    assert.match(timed.next, /\|\d+$/);
    assert.ok((await ok("admin", ["journal", "--type", "_settings", "--from", since, "--before", timed.next])).events.every((e: { seq: number }) => e.seq < timed.events[0].seq));
    // A login made of digits is a login first; digits that match no login are a user id.
    const digits = await ok("admin", ["users", "add", "1001", "--name", "Digits", "--admin", "--password-stdin"], { stdin: "digits-password-1" });
    await ok("digits", ["login", "--server", server, "--login", "1001", "--password-stdin"], { stdin: "digits-password-1" });
    await ok("digits", ["settings", "set", "uploads.maxActivePerUser=7"]);
    await ok("digits", ["settings", "reset", "uploads.maxActivePerUser"]);
    const byDigits = await ok("admin", ["journal", "--actor", "1001"]);
    assert.equal(byDigits.events.length, 2);
    assert.ok(byDigits.events.every((e: { actor: { id: number } }) => e.actor.id === digits.user.id));
    assert.deepEqual((await ok("admin", ["journal", "--actor", String(digits.user.id)])).events, byDigits.events);
    assert.equal((await cli("admin", ["journal", "--actor", "nobody"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["journal", "--id", "1"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["journal", "--op", "frob"])).code, EXIT.invalid);
    assert.equal((await cli("ann", ["journal"])).code, EXIT.auth);
  });

  test("notifications: rules, follows, read state", async () => {
    const rules = {
      rules: {
        task_assigned: { label: "Assigned", kind: "link_added", entityType: "task", field: "assignees" },
        task_status: { label: "Status", kind: "watch_field", entityType: "task", field: "status", notify: ["assignees"] },
      },
    };
    assert.deepEqual((await ok("admin", ["notifications", "import-rules", "-"], { stdin: JSON.stringify(rules) })).saved, ["task_assigned", "task_status"]);
    assert.equal((await ok("admin", ["notifications", "rules"])).rules.length, 2);
    assert.equal((await cli("admin", ["notifications", "rule-set", "bad", "--json", '{"label":"x","kind":"mention","entityType":"task","field":"status"}'])).code, EXIT.invalid);
    assert.deepEqual((await ok("ann", ["follow", "task", "1"])).following, { type: "task", id: 1 });
    assert.equal((await ok("ann", ["follows"])).follows.length, 1);
    assert.deepEqual((await ok("ann", ["notifications", "mute", "follow"])).muted, ["follow"]);
    assert.deepEqual((await ok("ann", ["notifications", "mute", "none"])).muted, []);
    assert.equal((await ok("ann", ["notifications", "--unread"])).unread, 0);
    assert.equal((await ok("ann", ["notifications", "read", "--all"])).unread, 0);
    assert.equal((await ok("ann", ["notifications", "unread"])).unread, 0);
    assert.deepEqual((await ok("ann", ["follow", "task", "1", "--remove"])).unfollowed, { type: "task", id: 1 });
    assert.ok(Array.isArray((await ok("admin", ["notifications", "rule-recipients", "task_status", "1"])).recipients));
    assert.equal((await cli("admin", ["notifications", "rule-recipients", "task_status", "999999"])).code, EXIT.notFound);
    assert.equal((await ok("admin", ["notifications", "rule-delete", "task_status"])).deleted, "task_status");
  });

  test("favourites and recents (ADR-0090)", async () => {
    assert.deepEqual((await ok("ann", ["favourite", "task", "1"])).starred, { type: "task", id: 1 });
    assert.deepEqual((await ok("ann", ["favourites"])).favourites.map((f: { type: string; id: number }) => `${f.type}:${f.id}`), ["task:1"]);
    assert.deepEqual((await ok("ann", ["favourite", "task", "1", "--remove"])).unstarred, { type: "task", id: 1 });
    assert.deepEqual((await ok("ann", ["favourites"])).favourites, []);
    assert.ok(Date.parse((await ok("ann", ["recent", "task", "1"])).at));
    assert.deepEqual((await ok("ann", ["recents", "--limit", "5"])).recents.map((f: { type: string; id: number }) => `${f.type}:${f.id}`), ["task:1"]);
    assert.equal((await cli("ann", ["favourite", "task", "999999"])).code, EXIT.notFound);
    assert.equal((await cli("ann", ["recent", "task"])).code, EXIT.usage);
  });

  test("storage: status, check, move, and the Google Drive sign-in helper", async () => {
    const status = await ok("admin", ["storage", "status"]);
    assert.equal(status.default, "disk");
    assert.equal((await ok("admin", ["storage", "check", "disk"])).ok, true);
    assert.equal((await cli("admin", ["storage", "check", "s3"])).code, EXIT.notFound);
    assert.deepEqual(await ok("admin", ["storage", "move", "--to", "disk"]), { queued: 0, moved: 0 });
    assert.equal((await cli("admin", ["storage", "move"])).code, EXIT.usage);

    // Google: a fake token endpoint; the "browser" follows the printed link's redirect with a code.
    const google = createServer(async (req, res) => {
      if (req.url?.startsWith("/drive/v3/files")) {
        const meta = JSON.parse(await text(req)) as { mimeType?: string };
        const authorized = req.headers.authorization === "Bearer access-1" && meta.mimeType === "application/vnd.google-apps.folder";
        return void res.writeHead(authorized ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify({ id: "folder-1" }));
      }
      const form = new URLSearchParams(await text(req));
      const good = form.get("code") === "the-code" && form.get("grant_type") === "authorization_code" && form.get("client_secret") === "cs";
      res.writeHead(good ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify(good ? { refresh_token: "1//refresh", access_token: "access-1" } : { error: "invalid_grant" }));
    });
    await new Promise<void>((r) => google.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
    try {
      const out: string[] = [];
      const code = await run(["storage", "gdrive-auth", "--client-id", "cid", "--client-secret", "cs", "--token-url", `${base}/token`, "--api-base", base], {
        out: (t) => out.push(t),
        err: (t) => {
          const link = new URL(t.split("\n")[1]!);
          assert.equal(link.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file");
          void fetch(`${link.searchParams.get("redirect_uri")}/?code=the-code`);
        },
        readStdin: async () => "",
        env: {},
        configPath: join(dir, "google.json"),
      });
      assert.equal(code, EXIT.ok);
      assert.deepEqual([JSON.parse(out[0]!).refreshToken, JSON.parse(out[0]!).folderId], ["1//refresh", "folder-1"]);
    } finally {
      google.close();
    }
  });

  test("projects: members and copied settings", async () => {
    const added = await ok("admin", ["projects", "add-member", "1", "1"]);
    assert.equal(added.members[0].user.login, "admin");
    assert.deepEqual((await ok("admin", ["projects", "mine"])).projects.map((p: { id: number }) => p.id), [1]);
    assert.equal((await ok("admin", ["projects", "members", "1"])).members.length, 1);
    const mars = (await ok("admin", ["create", "project", "--set", "name=Mars"])).records[0].id;
    assert.equal((await ok("admin", ["projects", "copy-settings", String(mars), "--from", "1", "--members"])).members, 1);
    assert.equal((await cli("admin", ["projects", "add-member", "1", "1", "--roles", "nope"])).code, EXIT.invalid);
    assert.deepEqual((await ok("admin", ["projects", "remove-member", "1", "1"])).removed, { project: 1, user: 1 });
    assert.equal((await cli("admin", ["projects", "copy-settings", "1"])).code, EXIT.usage);
    // A new project from a template (ADR-0063): created and copied in one transaction, undone as one.
    const phobos = await ok("admin", ["projects", "new", "--from", "1", "--set", "name=Phobos", "--members", "--views"]);
    assert.equal(phobos.project.fields.name, "Phobos");
    assert.equal(phobos.copied.views, 0);
    assert.ok(phobos.tx);
    await ok("admin", ["undo", String(phobos.tx)]);
    assert.equal((await cli("admin", ["projects", "new", "--set", "name=X"])).code, EXIT.usage);
  });

  test("accounts: passwords, the forced change, and sessions (ADR-0054)", async () => {
    const carol = await ok("admin", ["users", "add", "carol", "--name", "Carol", "--email", "carol@example.com", "--password-stdin"], { stdin: "carol-password-1\n" });
    await ok("carol", ["login", "--server", server, "--login", "carol", "--password-stdin"], { stdin: "carol-password-1" });
    assert.equal((await ok("admin", ["users", "sessions", "carol"])).sessions.length, 1);

    // A reset prints the one-time password; the old session ends and the new one may only change the password.
    const reset = await ok("admin", ["users", "reset-password", "carol"]);
    assert.match(reset.temporaryPassword, /^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    assert.equal((await cli("carol", ["whoami"])).code, EXIT.auth);
    const signedIn = await ok("carol", ["login", "--server", server, "--login", "carol", "--password-stdin"], { stdin: reset.temporaryPassword });
    assert.equal(signedIn.user.mustChangePassword, true);
    assert.equal((await cli("carol", ["schema", "show"])).code, EXIT.auth);
    assert.equal((await cli("carol", ["me", "password"], { stdin: `wrong-password\ncarol-password-2\n` })).code, EXIT.invalid);
    assert.deepEqual(await ok("carol", ["me", "password"], { stdin: `${reset.temporaryPassword}\ncarol-password-2\n` }), { ok: true, sessionsRevoked: 0 });
    assert.equal((await ok("carol", ["me"])).account.password.mustChange, false);
    await ok("carol", ["schema", "show"]);

    await ok("admin", ["users", "set-password", "carol", "--must-change", "--keep-sessions"], { stdin: "carol-password-3\n" });
    assert.equal((await ok("admin", ["users", "account", "carol"])).account.password.mustChange, true);
    await ok("admin", ["users", "require-password-change", "carol", "--off"]);
    assert.equal((await ok("admin", ["users", "account", String(carol.user.id)])).account.password.mustChange, false);
    await ok("carol", ["schema", "show"]);

    await ok("carol2", ["login", "--server", server, "--login", "carol", "--password-stdin"], { stdin: "carol-password-3" });
    assert.equal((await ok("carol", ["me", "sessions"])).sessions.length, 2);
    assert.deepEqual(await ok("carol", ["me", "language"]), { language: null });
    assert.equal((await ok("carol", ["me", "language", "ru"])).user.language, "ru");
    assert.deepEqual(await ok("carol", ["me", "language"]), { language: "ru" });
    assert.equal((await ok("carol", ["me", "language", "auto"])).user.language, null);
    assert.equal((await cli("carol", ["me", "language", "xx"])).code, EXIT.usage);
    assert.equal((await ok("carol", ["me", "revoke-sessions"])).revoked, 1);
    assert.equal((await cli("carol2", ["whoami"])).code, EXIT.auth);
    assert.equal((await ok("admin", ["users", "revoke-sessions", "carol"])).revoked, 1);
    assert.equal((await cli("carol", ["whoami"])).code, EXIT.auth);
    assert.equal((await ok("admin", ["users", "update", String(carol.user.id), "--login", "caroline", "--email", "none"])).user.login, "caroline");
    assert.equal((await cli("admin", ["users", "reset-password", "nobody"])).code, EXIT.notFound);
    assert.equal((await cli("admin", ["users", "set-password", "caroline"], { stdin: "short\n" })).code, EXIT.invalid);
  });

  test("decks and commands to a Coreline Deck (ADR-0050)", async () => {
    const task = (await ok("admin", ["query", "task", "--limit", "1"])).records[0].id;
    assert.deepEqual((await ok("admin", ["decks"])).decks, []);
    const offline = await cli("admin", ["deck", "launch", "task", String(task), "--program", "blender"]);
    assert.equal(offline.code, EXIT.conflict);
    assert.equal(offline.error.details.code, "deck_offline");
    assert.equal((await cli("admin", ["deck", "context", "task", String(task), "--program", "x"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["deck", "open", "task", "1"])).code, EXIT.usage);

    // A stand-in Deck: the admin's agent on the realtime socket, answering every command.
    const key = (await ok("admin", ["keys", "create", "deck"])).token as string;
    const ws = new WebSocket(server.replace(/^http/, "ws") + "/api/ws", { headers: { authorization: `Bearer ${key}` } });
    const received: Array<Record<string, unknown>> = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as Record<string, unknown>;
      if (m.t === "hello") ws.send(JSON.stringify({ t: "deck", protocol: 1, device: "cli-test-device", name: "Workstation", version: "0.1.0", commands: ["launch", "set_context"], features: ["launch_entity"] }));
      if (m.t !== "command") return;
      received.push(m);
      ws.send(JSON.stringify({ t: "command_result", id: m.id, ok: true, result: { kind: m.kind } }));
    });
    try {
      for (let i = 0; (await ok("admin", ["decks"])).decks.length === 0; i++) {
        assert.ok(i < 50, "the stand-in Deck did not come online");
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal((await ok("admin", ["decks"])).decks[0].name, "Workstation");
      assert.deepEqual((await ok("admin", ["deck", "launch", "task", String(task), "--program", "blender", "--device", "cli-test-device"])).result, { kind: "launch" });
      assert.deepEqual((await ok("admin", ["deck", "context", "task", String(task)])).result, { kind: "set_context" });
      assert.deepEqual((await ok("admin", ["deck", "launch", "task", String(task), "--entity", "--program", "maya"])).result, { kind: "launch" });
      assert.equal((await cli("admin", ["deck", "context", "task", String(task), "--entity"])).code, EXIT.usage);
      assert.deepEqual(received.map((m) => [m.kind, m.args]), [
        ["launch", { task: { type: "task", id: task }, program: "blender" }],
        ["set_context", { task: { type: "task", id: task } }],
        ["launch", { entity: { type: "task", id: task }, program: "maya" }],
      ]);
      assert.equal((await cli("admin", ["deck", "context", "task", "999999"])).code, EXIT.notFound);
    } finally {
      ws.close();
    }
  });

  test("deck release publish, list and rollback (ADR-0053)", async () => {
    const build = await mkdtemp(join(tmpdir(), "deck-build-"));
    const write = async (version: string) => {
      const folder = join(build, version, "deck-windows");
      await mkdir(folder, { recursive: true });
      const exe = `coreline-deck-${version}-win-x64.exe`;
      await writeFile(join(folder, "latest.yml"), `version: ${version}
files:
  - url: ${exe}
    sha512: x
    size: 1
path: ${exe}
`);
      await writeFile(join(folder, exe), `installer ${version}`);
      await writeFile(join(folder, `${exe}.blockmap`), "blockmap");
      // Other build output is left out.
      await writeFile(join(folder, "builder-debug.yml"), "x");
      return join(build, version);
    };
    const first = await ok("admin", ["deck", "release", "publish", await write("0.5.0"), "--notes", "From CI"]);
    assert.equal(first.release.version, "0.5.0");
    assert.equal(first.published, "stable");
    assert.deepEqual(first.release.files.map((f: { name: string }) => f.name).sort(), ["coreline-deck-0.5.0-win-x64.exe", "coreline-deck-0.5.0-win-x64.exe.blockmap", "latest.yml"]);
    const second = await ok("admin", ["deck", "release", "publish", await write("0.6.0"), "--no-publish"]);
    assert.equal(second.published, null);
    assert.equal((await cli("admin", ["deck", "release", "publish", join(build, "0.6.0")])).code, EXIT.conflict, "0.6.0 exists already");
    assert.equal((await cli("admin", ["deck", "release", "publish", join(build, "0.6.0", "deck-windows", "builder-debug.yml")])).code, EXIT.usage);
    assert.equal((await cli("admin", ["deck", "release", "publish", build, "--no-publish", "--channel", "beta"])).code, EXIT.usage);

    assert.deepEqual((await ok("admin", ["deck", "release", "rollback", "0.6.0", "--channel", "beta"])), { channel: "beta", version: "0.6.0", previous: null, requiredVersion: null, pruned: [] });
    assert.equal((await cli("admin", ["deck", "release", "rollback", "0.0.1"])).code, EXIT.notFound);
    const list = await ok("admin", ["deck", "release", "list"]);
    assert.deepEqual(list.channels.map((c: { name: string; version: string }) => [c.name, c.version]), [["beta", "0.6.0"], ["stable", "0.5.0"]]);
    assert.equal((await cli("ann", ["deck", "release", "list"])).code, EXIT.auth);
    assert.equal((await cli("admin", ["deck", "release", "frob"])).code, EXIT.usage);

    // ADR-0056: promotion from beta, mandatory releases, channels per person and workstation.
    assert.equal((await cli("admin", ["deck", "release", "promote", "0.5.0"])).code, EXIT.invalid, "0.5.0 is not on beta");
    assert.equal((await cli("admin", ["deck", "release", "promote", "0.0.1"])).code, EXIT.notFound);
    const promoted = await ok("admin", ["deck", "release", "promote", "0.6.0", "--mandatory"]);
    assert.deepEqual([promoted.channel, promoted.version, promoted.previous, promoted.requiredVersion], ["stable", "0.6.0", "0.5.0", "0.6.0"]);
    assert.deepEqual(await ok("admin", ["deck", "channel", "set", "beta", "--user", "ann"]), { user: (await ok("admin", ["users", "list"])).users.find((u: { login: string }) => u.login === "ann").id, channel: "beta", previous: null });
    assert.deepEqual(await ok("admin", ["deck", "channel", "set", "beta", "--device", "workstation-01"]), { device: "workstation-01", channel: "beta", previous: null });
    assert.deepEqual(await ok("admin", ["deck", "channel", "clear", "--device", "workstation-01"]), { device: "workstation-01", channel: null, previous: "beta" });
    assert.equal((await cli("admin", ["deck", "channel", "set", "beta"])).code, EXIT.usage);
    assert.equal((await cli("admin", ["deck", "channel", "set", "beta", "--user", "nobody-here"])).code, EXIT.notFound);
    const channels = await ok("admin", ["deck", "channels"]);
    assert.deepEqual(channels.users.map((u: { user: { login: string }; channel: string }) => [u.user.login, u.channel]), [["ann", "beta"]]);
  });

  test("watch streams live changes as JSON lines, and re-subscribes when the server asks", async () => {
    let stop!: () => void;
    const interrupted = new Promise<void>((r) => (stop = r));
    const lines: Array<{ t: string; ids?: number[]; changes?: Array<{ op: string; id: number; record?: { fields: { name: string } } }> }> = [];
    let created = 0;
    let gotView!: () => void;
    const viewSeen = new Promise<void>((r) => (gotView = r));
    let gotNew!: () => void;
    const newSeen = new Promise<void>((r) => (gotNew = r));
    // The new record arrives as a delta, or in a fresh view when a permission change from an earlier test makes the
    // server ask for a new subscription first ("reload").
    const check = () => {
      if (created && lines.some((l) => (l.t === "delta" && l.changes!.some((c) => c.id === created)) || (l.t === "view" && l.ids!.includes(created)))) gotNew();
    };
    const watching = cli("admin", ["watch", "task", "--filter", '{"field":"status","op":"is","value":"wtg"}', "--aggregates", '{"paths":["project.name"]}'], {
      interrupted,
      onOut: (line) => {
        const m = JSON.parse(line);
        lines.push(m);
        if (m.t === "view") gotView();
        check();
      },
    });
    await viewSeen;
    created = (await ok("admin", ["create", "task", "--set", 'project={"type":"project","id":1}', "--set", "name=live", "--set", "status=wtg"])).records[0].id;
    check();
    await newSeen;
    stop();
    assert.equal((await watching).code, 0);
    const delta = lines.find((l) => l.t === "delta");
    if (delta) assert.equal(delta.changes!.find((c) => c.id === created)!.record!.fields.name, "live");
    else assert.ok(lines.some((l) => l.t === "reload"), "a fresh view only after a reload");
  });

  test("auth: second factor, API key sign-in, providers and the sign-in policy (ADR-0114)", async () => {
    await ok("admin", ["login", "--server", server, "--login", "admin", "--password-stdin"], { stdin: "admin-password\n" });
    await ok("admin", ["users", "add", "zed", "--name", "Zed"], { stdin: "zed-password-1\n" });
    await ok("admin", ["users", "set-password", "zed"], { stdin: "zed-password-1\n" });
    await ok("zed", ["login", "--server", server, "--login", "zed", "--password-stdin"], { stdin: "zed-password-1\n" });
    assert.equal((await ok("zed", ["me", "2fa"])).twoFactor.enabled, false);
    const setup = await ok("zed", ["me", "2fa", "setup"], { stdin: "zed-password-1\n" });
    const code = (offset: number) => hotp(base32Decode(setup.secret)!, totpStep() + offset);
    const enabled = await ok("zed", ["me", "2fa", "enable", code(-1)]);
    assert.equal(enabled.recoveryCodes.length, 10);
    const noCode = await cli("zed", ["login", "--server", server, "--login", "zed", "--password-stdin"], { stdin: "zed-password-1\n" });
    assert.equal(noCode.code, EXIT.auth);
    assert.match(noCode.error.message, /--code/);
    assert.equal((await ok("zed", ["login", "--server", server, "--login", "zed", "--password-stdin"], { stdin: `zed-password-1\n${code(0)}\n` })).user.login, "zed");
    assert.equal((await ok("zed", ["login", "--server", server, "--login", "zed", "--password-stdin", "--recovery-code", enabled.recoveryCodes[0]], { stdin: "zed-password-1\n" })).user.login, "zed");
    // An API key instead of a sign-in.
    const key = await ok("zed", ["keys", "create", "laptop"]);
    assert.equal((await ok("zed-key", ["login", "--server", server, "--token-stdin"], { stdin: `${key.token}\n` })).via, "api_key");
    assert.equal((await ok("zed-key", ["whoami"])).user.login, "zed");
    assert.equal((await ok("admin", ["users", "2fa-reset", "zed"])).ok, true);
    assert.equal((await ok("zed-key", ["me", "2fa"])).twoFactor.enabled, false, "API keys survive the reset");

    const added = await ok("admin", ["auth", "providers", "add", "corp", "--name", "Corp", "--issuer", "http://127.0.0.1:9", "--client-id", "cid", "--client-secret-stdin", "--groups", "none", "--domains", "corp.test"], { stdin: "very-secret-value\n" });
    assert.equal(added.provider.hasSecret, true);
    const listed = await ok("admin", ["auth", "providers", "list"]);
    assert.ok(listed.redirectUri.endsWith("/api/auth/oidc/callback"));
    assert.ok(!JSON.stringify(listed).includes("very-secret-value"));
    assert.equal((await ok("admin", ["auth", "providers", "update", "corp", "--jit", "true", "--claim-login", "upn"])).provider.claims.login, "upn");
    assert.equal((await ok("admin", ["auth", "providers", "check", "corp"])).ok, false, "nothing listens there");
    assert.equal((await ok("admin", ["users", "link", "zed", "--provider", "corp", "--subject", "zed-sub"])).ok, true);
    const identity = (await ok("admin", ["users", "account", "zed"])).account.identities[0];
    assert.equal(identity.subject, "zed-sub");
    assert.equal((await ok("admin", ["users", "unlink", "zed", String(identity.id)])).ok, true);
    assert.equal((await ok("admin", ["auth", "policy", "set", "--two-factor", "admins", "--session-days", "14"])).policy.twoFactor, "admins");
    const refused = await cli("admin", ["auth", "policy", "set", "--sso-required", "true", "--break-glass", "zed"]);
    assert.notEqual(refused.code, 0, "zed is no administrator: no break-glass");
    assert.deepEqual((await ok("admin", ["auth", "policy"])).policy, { ssoRequired: false, breakGlass: [], twoFactor: "admins", sessionDays: 14 });
    await ok("admin", ["auth", "policy", "set", "--two-factor", "optional", "--session-days", "30"]);
    assert.equal((await ok("admin", ["auth", "providers", "remove", "corp"])).ok, true);
  });
});

describe("coreline tasks on the starter setup (ADR-0059)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let dir = "";
  const ids: Record<string, number> = {};
  const cli = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(args, { out: (t) => out.push(t), err: (t) => err.push(t), readStdin: async () => "admin-password\n", env: {}, configPath: join(dir, "admin.json") });
    assert.equal(code, 0, `${args.join(" ")}: ${err.join("")}`);
    return JSON.parse(out[0]!);
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const perms = new PermissionService(db.pool);
    await ensureStarterSetup(db.pool, meta, perms);
    const schema = await meta.load();
    const p = { type: "project", ref: "p" };
    const seeded = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "person", fields: { name: "Admin" } },
      { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
      { op: "create", type: "task", ref: "a", fields: { project: p, name: "a", start: "2027-01-04", due: "2027-01-08" } },
      { op: "create", type: "task", fields: { project: p, name: "b", start: "2027-01-11", due: "2027-01-15", upstream_tasks: [{ type: "task", ref: "a" }] } },
    ]);
    for (const [i, k] of ["person", "project", "a", "b"].entries()) ids[k] = seeded.records[i]!.id;
    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true, person: { type: "person", id: ids.person! } });
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "cli-files-")))]), "cli-test-secret-long", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    dir = await mkdtemp(join(tmpdir(), "cli-tasks-"));
    await cli(["login", "--server", `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, "--login", "admin", "--password-stdin"]);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("schema names per language: show, set, remove, and the starter's Russian names (ADR-0119)", async () => {
    assert.deepEqual(await cli(["schema", "names", "shot"]), { label: "Shot", names: { ru: "Шот" } });
    assert.deepEqual(await cli(["schema", "names", "shot", "--plural"]), { label: "Shots", names: { ru: "Шоты" } });
    assert.deepEqual(await cli(["schema", "names", "task.priority.urgent"]), { label: "Urgent", names: { ru: "Срочный" } });
    assert.deepEqual(await cli(["schema", "names", "status-list:task_status.rtk"]), { label: "Retake", names: { ru: "Ретейк" } });
    assert.deepEqual(await cli(["schema", "names", "shot.code", "ru=Шифр", "en=Shot code"]), { label: "Code", names: { ru: "Шифр", en: "Shot code" } });
    assert.deepEqual(await cli(["schema", "names", "shot.code", "en="]), { label: "Code", names: { ru: "Шифр" } });
    assert.deepEqual(await cli(["schema", "names", "task.priority.urgent", "ru=Горит"]), { label: "Urgent", names: { ru: "Горит" } });
    assert.deepEqual(await cli(["schema", "names", "status-list:task_status.rtk", "ru=Переделка"]), { label: "Retake", names: { ru: "Переделка" } });
    assert.deepEqual(await cli(["schema", "names", "status-list:task_status", "ru=Статус"]), { label: "Task status", names: { ru: "Статус" } });
    await cli(["schema", "update-type", "shot", "--name", "ru=Кадр", "--plural-name", "ru=Кадры"]);
    await cli(["schema", "add-field", "shot", "lens", "--label", "Lens", "--type", "text", "--name", "ru=Объектив"]);
    const ru = await cli(["schema", "show", "--language", "ru"]);
    assert.equal(ru.language, "ru");
    const shot = ru.entityTypes.find((t: { key: string }) => t.key === "shot");
    assert.deepEqual([shot.label, shot.labelPlural], ["Кадр", "Кадры"]);
    assert.deepEqual(shot.fields.filter((f: { key: string }) => ["code", "lens"].includes(f.key)).map((f: { label: string }) => f.label), ["Шифр", "Объектив"]);
    const task = ru.entityTypes.find((t: { key: string }) => t.key === "task");
    assert.equal(task.fields.find((f: { key: string }) => f.key === "priority").settings.values.find((v: { key: string }) => v.key === "urgent").label, "Горит");
    assert.equal(ru.statusLists.task_status.statuses.find((x: { key: string }) => x.key === "rtk").label, "Переделка");
    const primary = await cli(["schema", "show", "--language", "primary"]);
    assert.equal(primary.entityTypes.find((t: { key: string }) => t.key === "shot").label, "Shot");
    // The admin keeps English: no account language, no header.
    assert.equal((await cli(["schema", "show"])).entityTypes.find((t: { key: string }) => t.key === "shot").label, "Shot");
  });

  test("system columns have names in every language and take a label and names only (ADR-0122)", async () => {
    assert.deepEqual(await cli(["schema", "names", "shot.created_at"]), { label: "Created", names: { ru: "Создано" } });
    assert.deepEqual(await cli(["schema", "names", "project.name"]), { label: "Name", names: { ru: "Название" } });
    await cli(["schema", "update-field", "shot", "updated_at", "--label", "Last change", "--name", "ru=Изменено"]);
    const ru = await cli(["schema", "show", "--language", "ru"]);
    const shot = ru.entityTypes.find((t: { key: string }) => t.key === "shot");
    assert.equal(shot.fields.find((f: { key: string }) => f.key === "updated_at").label, "Изменено");
    assert.equal(shot.fields.find((f: { key: string }) => f.key === "created_at").label, "Создано");
    await assert.rejects(cli(["schema", "update-field", "shot", "created_at", "--description", "x"]), /only its label and names/);
  });

  test("client accounts, client groups and the client site flag (ADR-0098)", async () => {
    const schema = await new MetaService(db.pool).load();
    const p = { type: "project", id: ids.project! };
    const w = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "version", ref: "v", fields: { project: p, code: "v001" } },
      { op: "create", type: "playlist", fields: { project: p, code: "For the client", versions: [{ type: "version", ref: "v" }] } },
    ]);
    const playlist = w.records[1]!.id;
    const sharing = await cli(["clients", "sharing"]);
    assert.deepEqual(sharing.containers.map((c: { type: string; flag: string }) => [c.type, c.flag]), [["playlist", "client_review"]]);
    const created = await cli(["clients", "create", "acme", "--name", "Acme", "--email", "a@acme.example"]);
    assert.equal(created.user.kind, "client");
    assert.match(created.invite.link, /^http:\/\/127\.0\.0\.1:\d+\/client\/invite#cli_/);
    const again = await cli(["clients", "invite", "acme"]);
    assert.notEqual(again.invite.token, created.invite.token);
    const group = (await cli(["client-groups", "create", String(ids.project), "--name", "Acme on Moon"])).group;
    await cli(["client-groups", "add", String(group.id), "acme"]);
    // The per-group share commands are gone; they point to the flag.
    const err: string[] = [];
    const gone = await run(["client-groups", "share", String(group.id), "playlist", String(playlist)], { out: () => {}, err: (t) => err.push(t), readStdin: async () => "", env: {}, configPath: join(dir, "admin.json") });
    assert.equal(gone, EXIT.usage);
    assert.match(err.join(""), /clients site TYPE ID/);
    const ticked = await cli(["clients", "site", "playlist", String(playlist)]);
    assert.equal(ticked.records[0].fields.client_review, true);
    assert.deepEqual((await cli(["clients", "site", "--project", String(ids.project)])).containers.map((c: { id: number }) => c.id), [playlist]);
    assert.deepEqual((await cli(["client-groups", "show", String(group.id)])).group.members.map((m: { login: string }) => m.login), ["acme"]);
    assert.equal((await cli(["client-groups", "rename", String(group.id), "--name", "Acme"])).group.name, "Acme");
    // Client feedback (ADR-0099): a client-visible note for the group, then the container's summary.
    const version = w.records[0]!.id;
    const replied = await cli(["client-feedback", "reply", "version", String(version), "--text", "Here is v001", "--group", String(group.id)]);
    assert.deepEqual(replied.notes.map((n: { text: string; group: { id: number } }) => [n.text, n.group.id]), [["Here is v001", group.id]]);
    assert.deepEqual((await cli(["client-feedback", "show", "version", String(version)])).sharedWith, [{ id: group.id, name: "Acme" }]);
    // A reply with a picture (slice 4b): the file goes up first, then rides along as the note's attachment.
    const png = join(await mkdtemp(join(tmpdir(), "cli-pic-")), "markup.png");
    await writeFile(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    const withPic = await cli(["client-feedback", "reply", "version", String(version), "--text", "Marked up", "--reply-to", String(replied.notes[0].id), "--attach", png]);
    assert.equal(withPic.notes.at(-1).attachment.name, "markup.png");
    const listed = await cli(["client-feedback", "list", "playlist", String(playlist)]);
    assert.deepEqual(listed.items.map((i: { id: number; notes: unknown[]; decision: { current: unknown } }) => [i.id, i.notes.length, i.decision.current]), [[version, 2, null]]);
    assert.deepEqual((await cli(["client-groups", "list", "--project", String(ids.project)])).groups.map((g: { id: number }) => g.id), [group.id]);
    // A client note on a 3D version carries the view it was written at (ADR-0102); `show` gives it to the studio.
    const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const accepted = await fetch(`${origin}/api/client/invite/accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: again.invite.token, password: "acme-password-1", returnToken: true }) });
    const clientToken = ((await accepted.json()) as { token: string }).token;
    const view = { cam: { p: [0, 1, 4], t: [0, 0, 0], fov: 40, turns: 0 }, hidden: [2] };
    const posted = await fetch(`${origin}/api/client/items/version/${version}/notes`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${clientToken}` }, body: JSON.stringify({ text: "From this side", frame: { field: "media", view } }) });
    assert.equal(posted.status, 201);
    const shown = await cli(["client-feedback", "show", "version", String(version)]);
    assert.deepEqual(shown.notes.find((n: { text: string }) => n.text === "From this side").frame, { field: "media", view });
    assert.equal((await cli(["clients", "site", "playlist", String(playlist), "--off"])).records[0].fields.client_review, false);
    assert.deepEqual((await cli(["client-feedback", "show", "version", String(version)])).sharedWith, []);
    assert.deepEqual((await cli(["client-groups", "remove", String(group.id), "acme"])).group.members, []);
    assert.deepEqual((await cli(["clients", "list"])).clients.map((c: { user: { login: string } }) => c.user.login), ["acme"]);
    assert.equal((await cli(["clients", "revoke", "acme"])).sessionsRevoked, 1, "the session the client signed in with above");
    assert.equal((await cli(["clients", "list"])).clients[0].user.active, false);
    assert.equal((await cli(["client-groups", "delete", String(group.id)])).ok, true);
  });

  test("log time on tasks and read the totals", async () => {
    const logged = await cli(["tasks", "log", String(ids.a), "1h30m", "--note", "blocking", "--date", "2027-01-05"]);
    assert.deepEqual(
      { person: logged.records[0].fields.person, duration: logged.records[0].fields.duration, date: logged.records[0].fields.date, note: logged.records[0].fields.description, project: logged.records[0].projectId },
      { person: { type: "person", id: ids.person }, duration: 5400, date: "2027-01-05", note: "blocking", project: ids.project },
    );
    await cli(["tasks", "log", String(ids.a), "30m"]);
    assert.deepEqual((await cli(["tasks", "time", String(ids.a), String(ids.b)])).tasks, [
      { id: ids.a, duration: 7200 },
      { id: ids.b, duration: 0 },
    ]);
  });

  test("a project's overview and several reads in one request (ADR-0062)", async () => {
    const o = await cli(["overview", String(ids.project)]);
    assert.ok(o.widgets.length >= 5);
    for (const w of o.widgets) assert.equal(w.status, 200, `${w.key}: ${JSON.stringify(w.data)}`);
    assert.deepEqual(o.widgets.find((w: { key: string }) => w.key === "steps").data.groups.length, 1);
    const file = join(dir, "reads.json");
    await writeFile(file, JSON.stringify({ requests: [{ key: "n", read: "count", body: { type: "task" } }] }));
    assert.deepEqual((await cli(["read-many", file])).results, { n: { status: 200, body: { count: 2 } } });
    // A project's own list (ADR-0063): a chart, then back to the studio's list.
    const chart = { key: "by_status", display: "pie", read: "aggregate", type: "task", body: { type: "task", groupBy: ["status"], aggregates: [{ key: "m", op: "count" }] } };
    const own = join(dir, "overview.json");
    await writeFile(own, JSON.stringify([chart]));
    await cli(["overview", String(ids.project), "--set", own]);
    const charted = await cli(["overview", String(ids.project)]);
    assert.deepEqual(charted.widgets.map((w: { key: string; status: number }) => [w.key, w.status]), [["by_status", 200]]);
    await cli(["overview", String(ids.project), "--reset"]);
    assert.ok((await cli(["overview", String(ids.project)])).widgets.length >= 5);
  });

  test("dashboards: create, list, show with data, update, delete (ADR-0074)", async () => {
    const chart = { key: "by_status", display: "bar", read: "aggregate", type: "task", body: { type: "task", groupBy: ["status"], aggregates: [{ op: "count" }] }, grid: { x: 0, y: 0, w: 6, h: 3 } };
    const file = join(dir, "dashboard.json");
    const note = { key: "note", display: "note", read: "none", body: {}, options: { text: "# Hello" } };
    await writeFile(file, JSON.stringify({ widgets: [chart, note] }));
    const d = await cli(["dashboards", "create", "--name", "Delivery", "--all-projects", "--shared", file]);
    assert.equal(d.visibility, "shared");
    assert.equal(d.project, null);
    assert.deepEqual((await cli(["dashboards", "list", "--project", String(ids.project)])).dashboards.map((x: { name: string }) => x.name), ["Delivery"]);
    const shown = await cli(["dashboards", "show", String(d.id), "--project", String(ids.project), "--data"]);
    assert.equal(shown.data.by_status.status, 200);
    assert.equal(shown.data.by_status.body.count, 2);
    assert.equal(shown.data.note, undefined);
    // A follower (ADR-0103): waits for its source's selection, then counts the segment chosen.
    const follower = { key: "picked", display: "kpi", read: "aggregate", type: "task", body: { type: "task", aggregates: [{ op: "count" }] }, follow: { source: "by_status", path: "" } };
    await writeFile(file, JSON.stringify({ widgets: [chart, follower] }));
    const linked = await cli(["dashboards", "create", "--name", "Linked", "--project", String(ids.project), file]);
    const waits = await cli(["dashboards", "show", String(linked.id), "--data"]);
    assert.deepEqual(waits.data.picked, { waiting: "selection", source: "by_status" });
    const statuses = (shown.data.by_status.body.groups as Array<{ by: unknown[]; count: number }>).map((g) => [g.by[0], g.count] as const);
    const [value, count] = statuses[0]!;
    const picked = await cli(["dashboards", "show", String(linked.id), "--data", "--sel", `by_status:${JSON.stringify(value)}`]);
    assert.equal(picked.data.picked.status, 200, JSON.stringify(picked.data.picked));
    assert.equal(picked.data.picked.body.count, count);
    assert.equal((await cli(["dashboards", "delete", String(linked.id)])).deleted, linked.id);
    // A grid set up in place (ADR-0103 slice 2), paged one row at a time with --widget and --cursor.
    const grid = { key: "tasks", display: "grid", read: "query", type: "task", body: { type: "task", columns: ["name", "status"], sort: [{ field: "name" }], limit: 1 } };
    await writeFile(file, JSON.stringify({ widgets: [grid] }));
    const inPlace = await cli(["dashboards", "create", "--name", "Grid", "--project", String(ids.project), file]);
    const one = await cli(["dashboards", "show", String(inPlace.id), "--data", "--widget", "tasks"]);
    assert.equal(one.data.tasks.status, 200, JSON.stringify(one.data.tasks));
    assert.equal(one.data.tasks.body.records.length, 1);
    const next = await cli(["dashboards", "show", String(inPlace.id), "--data", "--widget", "tasks", "--cursor", one.data.tasks.body.nextCursor]);
    assert.equal(next.data.tasks.body.records.length, 1);
    assert.notEqual(next.data.tasks.body.records[0].id, one.data.tasks.body.records[0].id);
    assert.equal((await cli(["dashboards", "delete", String(inPlace.id)])).deleted, inPlace.id);
    const u = await cli(["dashboards", "update", String(d.id), "--name", "Delivery 2", "--private", "--version", String(d.version)]);
    assert.deepEqual([u.name, u.visibility], ["Delivery 2", "private"]);
    assert.equal((await cli(["dashboards", "delete", String(d.id)])).deleted, d.id);
    assert.deepEqual((await cli(["dashboards", "list", "--studio"])).dashboards, []);
  });

  test("dashboards: web pages, the allow-list, activity and a record's fields (ADR-0103 slice 4)", async () => {
    assert.deepEqual(await cli(["dashboards", "embed-hosts"]), { hosts: [] });
    assert.deepEqual(await cli(["dashboards", "embed-hosts", "add", "https://Wiki.example.com/x"]), { hosts: ["wiki.example.com"], added: true });
    const grid = { key: "tasks", display: "grid", read: "query", type: "task", body: { type: "task", columns: ["name"], sort: [{ field: "name" }] } };
    const web = { key: "wiki", display: "web", read: "none", body: {}, options: { url: "https://wiki.example.com/p/{project.id}/t/{selection.name}" }, follow: { source: "tasks", path: "" } };
    const other = { key: "other", display: "web", read: "none", body: {}, options: { url: "https://elsewhere.example.com/" } };
    const feed = { key: "feed", display: "activity", read: "activity", body: { types: ["task"], limit: 5 }, follow: { source: "tasks", path: "" } };
    const info = { key: "info", display: "fields", read: "query", type: "task", body: { type: "task", limit: 1 }, options: { fields: ["name", "status"] }, follow: { source: "tasks", path: "" } };
    const file = join(dir, "web.json");
    await writeFile(file, JSON.stringify({ widgets: [grid, web, other, feed, info] }));
    const d = await cli(["dashboards", "create", "--name", "Web", "--project", String(ids.project), file]);
    const waits = await cli(["dashboards", "show", String(d.id), "--data"]);
    assert.deepEqual([waits.data.wiki, waits.data.feed, waits.data.info], [{ waiting: "selection", source: "tasks" }, { waiting: "selection", source: "tasks" }, { waiting: "selection", source: "tasks" }]);
    assert.deepEqual(waits.data.other, { url: "https://elsewhere.example.com/", allowed: false });
    const task = waits.data.tasks.body.records[0] as { id: number; fields: { name: string } };
    const picked = await cli(["dashboards", "show", String(d.id), "--data", "--sel", `tasks:${task.id}`]);
    assert.deepEqual(picked.data.wiki, { url: `https://wiki.example.com/p/${ids.project}/t/${encodeURIComponent(task.fields.name)}`, allowed: true });
    assert.equal(picked.data.feed.status, 200, JSON.stringify(picked.data.feed));
    assert.ok(picked.data.feed.body.events.every((e: { type: string; id: number }) => e.type === "task" && e.id === task.id));
    assert.deepEqual(picked.data.info.body.records.map((r: { id: number }) => r.id), [task.id]);
    assert.deepEqual(await cli(["dashboards", "embed-hosts", "remove", "wiki.example.com"]), { hosts: [] });
    await assert.rejects(cli(["dashboards", "embed-hosts", "remove", "wiki.example.com"]), /not on the list/);
    assert.equal((await cli(["dashboards", "delete", String(d.id)])).deleted, d.id);
  });

  test("dashboards: tabs, pins and default dashboards (ADR-0103 slice 3)", async () => {
    const chart = { key: "by_status", display: "bar", read: "aggregate", type: "task", body: { type: "task", groupBy: ["status"], aggregates: [{ op: "count" }] } };
    const kpi = { key: "count", display: "kpi", read: "aggregate", type: "task", body: { type: "task", aggregates: [{ op: "count" }] } };
    const file = join(dir, "tabs.json");
    await writeFile(file, JSON.stringify({ widgets: [chart, kpi] }));
    const d = await cli(["dashboards", "create", "--name", "Tabs", "--project", String(ids.project), "--shared", file]);
    const added = await cli(["dashboards", "tab", "add", String(d.id), "--title", "Numbers"]);
    assert.equal(added.added, "numbers");
    assert.deepEqual(added.tabs.map((t: { key: string; widgets: string[] }) => [t.key, t.widgets]), [["main", ["by_status", "count"]], ["numbers", []]]);
    const moved = await cli(["dashboards", "tab", "widget", String(d.id), "count", "--to", "numbers"]);
    assert.deepEqual(moved.tabs.map((t: { widgets: string[] }) => t.widgets), [["by_status"], ["count"]]);
    await cli(["dashboards", "tab", "rename", String(d.id), "main", "--title", "Charts"]);
    await cli(["dashboards", "tab", "move", String(d.id), "numbers", "--left"]);
    assert.deepEqual((await cli(["dashboards", "tabs", String(d.id)])).tabs.map((t: { title: string }) => t.title), ["Numbers", "Charts"]);
    // --data reads the open tab only: the first, or the one asked for.
    assert.deepEqual(Object.keys((await cli(["dashboards", "show", String(d.id), "--data"])).data), ["count"]);
    const charts = await cli(["dashboards", "show", String(d.id), "--tab", "main", "--data"]);
    assert.deepEqual([charts.tab, Object.keys(charts.data)], ["main", ["by_status"]]);
    await assert.rejects(cli(["dashboards", "show", String(d.id), "--tab", "nope"]), /no tab \\"nope\\"/);
    await assert.rejects(cli(["dashboards", "tab", "widget", String(d.id), "count", "--to", "nope"]), /no tab \\"nope\\"/);
    // Pins and the landing dashboard.
    assert.equal((await cli(["dashboards", "pin", String(d.id), "--project", String(ids.project)])).position, 0);
    assert.deepEqual((await cli(["dashboards", "nav", "--project", String(ids.project)])).pins.map((p: { name: string }) => p.name), ["Tabs"]);
    assert.equal((await cli(["dashboards", "slots", "--project", String(ids.project)])).pins[0].dashboard.id, d.id);
    assert.deepEqual(await cli(["dashboards", "unpin", String(d.id), "--project", String(ids.project)]), { unpinned: d.id, project: ids.project });
    await cli(["dashboards", "default", "set", String(d.id), "--project", String(ids.project)]);
    assert.equal((await cli(["dashboards", "nav", "--project", String(ids.project)])).landing.dashboard, d.id);
    await cli(["dashboards", "default", "clear", "--project", String(ids.project)]);
    assert.equal((await cli(["dashboards", "nav", "--project", String(ids.project)])).landing, null);
    await cli(["dashboards", "tab", "remove", String(d.id), "numbers"]);
    assert.deepEqual((await cli(["dashboards", "tabs", String(d.id)])).tabs.map((t: { key: string }) => t.key), ["main"]);
    await cli(["dashboards", "delete", String(d.id)]);
  });

  test("records related to a task, and its rolled-up activity (ADR-0062)", async () => {
    // Its time logs; task b waits for it, but a dependency is not a part of the task.
    assert.deepEqual((await cli(["related", "task", String(ids.a)])).records.map((r: { type: string }) => r.type), ["time_log", "time_log"]);
    assert.deepEqual((await cli(["related", "task", String(ids.a), "--types", "task"])).records, []);
    const feed = await cli(["activity", "--type", "task", "--id", String(ids.a), "--related"]);
    assert.ok(feed.events.some((e: { type: string }) => e.type === "time_log"));
  });

  test("move a task with the one that waits for it", async () => {
    const r = await cli(["tasks", "schedule", String(ids.a), "--end", "2027-01-10", "--shift"]);
    assert.equal(r.shifted, 1);
    const b = await cli(["query", "task", "--filter", JSON.stringify({ field: "id", op: "is", value: ids.b })]);
    assert.deepEqual([b.records[0].fields.start, b.records[0].fields.due], ["2027-01-13", "2027-01-17"]);
  });

  test("split a task and join it back (ADR-0071)", async () => {
    const read = async (id: number) => (await cli(["get", "task", String(id)])).fields;
    // a is 2027-01-04 to 2027-01-10 after the move above; b waits for it.
    const split = await cli(["tasks", "split", String(ids.a), "--at", "2027-01-06", "--days", "2", "--shift"]);
    assert.equal(split.shifted, 1);
    const a = await read(ids.a!);
    assert.deepEqual([a.start, a.due, a.pauses], ["2027-01-04", "2027-01-12", [{ from: "2027-01-06", to: "2027-01-07" }]]);
    assert.equal((await read(ids.b!)).start, "2027-01-15");
    const joined = await cli(["tasks", "join", String(ids.a), "--at", "2027-01-07"]);
    assert.deepEqual([joined.record.fields.due, joined.record.fields.pauses ?? null], ["2027-01-10", null]);
  });

  test("a board's columns, lanes and people's load (ADR-0073)", async () => {
    const person = { type: "person", id: ids.person };
    const file = join(dir, "board.json");
    await writeFile(file, JSON.stringify({ ops: [
      { op: "update", type: "task", id: ids.a, version: (await cli(["get", "task", String(ids.a)])).version, fields: { assignees: [person], bid: 2, status: "ip" } },
      { op: "update", type: "task", id: ids.b, version: (await cli(["get", "task", String(ids.b)])).version, fields: { assignees: [person], bid: 3, status: "fin" } },
    ] }));
    await cli(["batch", file]);
    const byPerson = await cli(["board", "task", "--by", "assignees", "--project", String(ids.project), "--load", "--lanes", "status"]);
    assert.equal(byPerson.total, 2);
    assert.deepEqual(byPerson.columns.map((c: { count: number; load: unknown }) => [c.count, c.load]), [[2, { open: 1, bid: 2 }]], "a finished task is no load");
    assert.match(byPerson.weekOf, /^\d{4}-\d{2}-\d{2}$/, "--load adds the current week");
    assert.equal(typeof byPerson.columns[0].week.capacity, "number");
    // This week's capacity (ADR-0073 amendment): task a, open, 2 days spread over 2027-01-04..10, all in that week.
    const week = await cli(["board", "task", "--by", "assignees", "--load", "--week", "2027-01-06", "--tz", "UTC"]);
    assert.equal(week.weekOf, "2027-01-04");
    assert.deepEqual(week.columns.map((c: { week: unknown }) => c.week), [{ used: 2, capacity: 5, tasks: 2, booked: 0, leave: 0, level: "normal" }]);
    assert.deepEqual(byPerson.lanes.map((l: { value: string; count: number; columns: unknown[] }) => [l.value, l.count, l.columns.length]).sort(), [["fin", 1, 1], ["ip", 1, 1]]);
    const byStatus = await cli(["board", "task", "--by", "status"]);
    assert.deepEqual(byStatus.columns.map((c: { value: string; count: number }) => [c.value, c.count]).sort(), [["fin", 1], ["ip", 1]]);
    assert.equal(byStatus.lanes, undefined);
  });

  test("move several tasks together as one change (ADR-0071)", async () => {
    const read = async (id: number) => (await cli(["get", "task", String(id)])).fields;
    const before = [await read(ids.a!), await read(ids.b!)].map((f) => [f.start, f.due] as [string, string]);
    // b waits for a, and is moved itself: it keeps its own move.
    const r = await cli(["tasks", "move", `${ids.a},${ids.b}`, "--days", "2", "--shift"]);
    assert.equal(r.shifted, 0);
    assert.deepEqual(r.records.map((x: { id: number }) => x.id), [ids.a, ids.b]);
    const after = [await read(ids.a!), await read(ids.b!)].map((f) => [f.start, f.due]);
    assert.deepEqual(after, before.map(([s, e]) => [addDays(s, 2), addDays(e, 2)]));
  });

  test("move by working days, with the tasks that wait (ADR-0071)", async () => {
    const read = async (id: number) => (await cli(["get", "task", String(id)])).fields;
    assert.deepEqual([(await read(ids.a!)).start, (await read(ids.a!)).due, (await read(ids.b!)).start, (await read(ids.b!)).due], ["2027-01-06", "2027-01-12", "2027-01-17", "2027-01-21"]);
    // a (Wed–Tue, five working days) three working days later: Mon–Fri. Its end passed three working days, so b (Sun–Thu,
    // four working days) moves three working days from its own start: Wed to the next Mon.
    const r = await cli(["tasks", "move", String(ids.a), "--days", "3", "--working-days", "--shift"]);
    assert.equal(r.shifted, 1);
    assert.deepEqual([(await read(ids.a!)).start, (await read(ids.a!)).due, (await read(ids.b!)).start, (await read(ids.b!)).due], ["2027-01-11", "2027-01-15", "2027-01-20", "2027-01-25"]);
    // tasks schedule passes the mode on: a's end one working day earlier (Fri to Thu) pulls b back one working day.
    const back = await cli(["tasks", "schedule", String(ids.a), "--end", "2027-01-14", "--shift", "--working-days"]);
    assert.equal(back.shifted, 1);
    assert.deepEqual([(await read(ids.b!)).start, (await read(ids.b!)).due], ["2027-01-19", "2027-01-22"]);
    // Studio holidays are skipped too (ADR-0071 amendment "holidays"): with Tuesday the 12th off, a (Mon–Thu, three
    // working days) one working day later starts on Wednesday and keeps three working days.
    await cli(["calendar", "holidays", "add", "2027-01-12", "Studio day"]);
    try {
      await cli(["tasks", "move", String(ids.a), "--days", "1", "--working-days"]);
      assert.deepEqual([(await read(ids.a!)).start, (await read(ids.a!)).due], ["2027-01-13", "2027-01-15"]);
    } finally {
      await cli(["calendar", "holidays", "remove", "2027-01-12"]);
    }
  });

  test("dependency types and lag, and the push (ADR-0075)", async () => {
    const read = async (id: number) => (await cli(["get", "task", String(id)])).fields;
    // The starter setup already names the terms field.
    assert.deepEqual(await cli(["deps", "setup"]), { field: "dependency_terms", added: false });
    assert.deepEqual((await cli(["deps", "list", String(ids.b)])).waitsFor, [{ id: ids.a, kind: "fs", lag: 0 }]);
    await cli(["deps", "set", String(ids.b), "--on", String(ids.a), "--type", "ss", "--lag", "1"]);
    assert.deepEqual((await cli(["deps", "list", String(ids.b)])).waitsFor, [{ id: ids.a, kind: "ss", lag: 1 }]);
    // a starts Wednesday the 20th: b (Tue 19, four working days) must start on or after Thursday the 21st.
    const r = await cli(["tasks", "schedule", String(ids.a), "--start", "2027-01-20", "--end", "2027-01-22", "--push", "--working-days"]);
    assert.equal(r.shifted, 1);
    assert.deepEqual([(await read(ids.b!)).start, (await read(ids.b!)).due], ["2027-01-21", "2027-01-26"]);
    // Removing the link removes its terms in the same update; adding it back with a lag stores the lag.
    await cli(["deps", "remove", String(ids.b), "--on", String(ids.a)]);
    assert.equal((await read(ids.b!)).dependency_terms ?? null, null);
    await cli(["deps", "add", String(ids.b), "--on", String(ids.a), "--lag=-2"]);
    assert.deepEqual((await cli(["deps", "list", String(ids.b)])).waitsFor, [{ id: ids.a, kind: "fs", lag: -2 }]);
  });

  test("milestones: set, listed with the tasks that miss them, unset (ADR-0075)", async () => {
    const read = async (id: number) => (await cli(["get", "task", String(id)])).fields;
    assert.deepEqual(await cli(["milestones", "setup"]), { field: "milestone", added: false });
    await cli(["deps", "set", String(ids.b), "--on", String(ids.a), "--lag", "0"]);
    await cli(["tasks", "schedule", String(ids.a), "--start", "2027-02-01", "--end", "2027-02-05"]);
    const due = (await read(ids.b!)).due;
    // The box alone: the server puts the start on the end.
    await cli(["milestones", "set", String(ids.b)]);
    assert.deepEqual([(await read(ids.b!)).start, (await read(ids.b!)).due, (await read(ids.b!)).milestone], [due, due, true]);
    assert.deepEqual(await cli(["milestones", "set", String(ids.b)]), { id: ids.b, unchanged: true });
    // Moved onto Thursday the 4th, before a ends: a misses it.
    await cli(["tasks", "schedule", String(ids.b), "--end", "2027-02-04"]);
    assert.deepEqual([(await read(ids.b!)).start, (await read(ids.b!)).due], ["2027-02-04", "2027-02-04"]);
    const listed = (await cli(["milestones", "list"])).milestones.find((m: { id: number }) => m.id === ids.b);
    assert.equal(listed.date, "2027-02-04");
    assert.deepEqual(listed.missedBy.map((x: { id: number; side: string }) => [x.id, x.side]), [[ids.a, "awaited"]]);
    // On the Monday after, a makes it.
    await cli(["tasks", "schedule", String(ids.b), "--end", "2027-02-08"]);
    assert.deepEqual((await cli(["milestones", "list"])).milestones.find((m: { id: number }) => m.id === ids.b).missedBy, []);
    await cli(["milestones", "set", String(ids.b), "--off"]);
    assert.deepEqual([(await read(ids.b!)).start, (await read(ids.b!)).due, (await read(ids.b!)).milestone], ["2027-02-08", "2027-02-08", false]);
  });

  test("gantt critical-path: the chain to the plan's finish (ADR-0075)", async () => {
    // After the milestone test: a runs Mon 1 to Fri 5 February, b waits for it on Monday the 8th, the last day of the plan.
    const cp = await cli(["gantt", "critical-path", "--project", String(ids.project)]);
    assert.equal(cp.finish, "2027-02-08");
    assert.deepEqual(cp.tasks, [ids.a, ids.b]);
    assert.deepEqual(cp.links, [{ from: ids.a, to: ids.b }]);
    assert.deepEqual(cp.slack, [0, 0]);
  });

  test("baseline create|list|show|delete: a saved copy of the plan's dates (ADR-0082)", async () => {
    const made = await cli(["baseline", "create", "--project", String(ids.project), "--name", "Bid"]);
    assert.equal(made.name, "Bid");
    assert.ok(made.tasks >= 2);
    const listed = await cli(["baseline", "list", "--project", String(ids.project)]);
    assert.deepEqual(listed.baselines.map((b: { id: number }) => b.id), [made.id]);
    const shown = await cli(["baseline", "show", String(made.id), "--tasks", "--limit", "1"]);
    assert.equal(shown.entries.length, 1);
    const all = await cli(["baseline", "show", String(made.id), "--tasks"]);
    assert.equal(all.entries.length, made.tasks);
    const a = all.entries.find((e: { id: number }) => e.id === ids.a);
    assert.equal(a.start, (await cli(["get", "task", String(ids.a)])).fields.start);
    assert.deepEqual(await cli(["baseline", "delete", String(made.id)]), { id: made.id, deleted: true });
    assert.deepEqual((await cli(["baseline", "list", "--project", String(ids.project)])).baselines, []);
  });

  test("rates set|list|delete|status: rates with history (ADR-0088)", async () => {
    const subject = `person:${ids.person}`;
    const set = await cli(["rates", "set", subject, "62.5", "--from", "2026-01-01", "--bill", "120", "--note", "Senior"]);
    assert.deepEqual([set.rate.cost, set.rate.bill, set.rate.unit, set.rate.effectiveFrom], ["62.5000", "120.0000", "hour", "2026-01-01"]);
    await cli(["rates", "set", subject, "500", "--from", "2026-07-01", "--unit", "day"]);
    const history = await cli(["rates", "list", "--subject", subject]);
    assert.deepEqual(history.rates.map((r: { effectiveFrom: string }) => r.effectiveFrom), ["2026-07-01", "2026-01-01"]);
    const current = await cli(["rates", "list", "--current", "--on", "2026-03-01"]);
    assert.deepEqual(current.rates.map((r: { cost: string }) => r.cost), ["62.5000"]);
    await cli(["rates", "delete", String(history.rates[0].id)]);
    assert.equal((await cli(["rates", "list"])).rates.length, 1);
    const status = await cli(["rates", "status"]);
    assert.equal(status.on, true, "the starter setup has a money model");
  });

  test("budget PROJECT: the project's budget report (ADR-0088)", async () => {
    const r = await cli(["budget", String(ids.project), "--type", "shot"]);
    assert.deepEqual([r.project.id, r.configured, r.currency], [ids.project, true, "USD"]);
    // No cost follower runs here: the logged time is not costed yet, and says so.
    assert.equal(r.total.logs, r.unrated.logs);
    assert.ok(r.total.logs > 0);
    assert.deepEqual([r.total.budget, r.total.spent, r.total.burn], [null, 0, null]);
    assert.deepEqual(r.types.map((t: { type: string }) => t.type), ["shot"]);
  });
});

describe("coreline login --sso (ADR-0117)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let fake: FakeOidcProvider;
  let server = "";
  let dir = "";

  /** Plays the browser: follows redirects (keeping the sign-in cookie) until the server's result page. */
  const browse = async (url: string, start = ""): Promise<URL> => {
    let cookie = start;
    let next = url;
    for (let i = 0; i < 10; i++) {
      const res = await fetch(next, { redirect: "manual", headers: cookie ? { cookie } : {} });
      const set = /coreline_oidc=([^;]+)/.exec(res.headers.get("set-cookie") ?? "");
      if (set) cookie = [cookie, `coreline_oidc=${set[1]}`].filter(Boolean).join("; ");
      const location = res.headers.get("location");
      if (!location) throw new Error(`stopped at ${next} with ${res.status}`);
      const to = new URL(location, next);
      if (to.pathname === "/app-signed-in") return to;
      next = to.toString();
    }
    throw new Error("too many redirects");
  };
  const login = async (args: string[], options: { openUrl?: (url: string) => void; onErr?: (text: string) => void } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(["login", "--server", server, "--sso", ...args], {
      out: (t) => out.push(t),
      err: (t) => {
        err.push(t);
        options.onErr?.(t);
      },
      readStdin: async () => "",
      env: {},
      configPath: join(dir, "sso.json"),
      hostName: "render-07",
      ...(options.openUrl ? { openUrl: options.openUrl } : {}),
    });
    return { code, out, err };
  };

  before(async () => {
    db = await createTestDb();
    fake = await new FakeOidcProvider().start();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", email: "ann@studio.test" });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, sessionSecret: "cli-sso-test-secret" } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    server = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    dir = await mkdtemp(join(tmpdir(), "cli-sso-"));
    const admin = (await (await fetch(`${server}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login: "admin", password: "admin-password", returnToken: true }) })).json()) as { token: string };
    const created = await fetch(`${server}/api/admin/auth/providers`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${admin.token}` },
      body: JSON.stringify({ key: "studio", name: "Studio SSO", issuer: fake.issuer, clientId: fake.clientId, clientSecret: fake.clientSecret }),
    });
    assert.equal(created.status, 201);
  });
  after(async () => {
    await app.close();
    await fake.stop();
    await db.drop();
  });

  test("loopback: the browser signs in at the provider and the CLI stores an SSO session", async () => {
    let landed: URL | null = null;
    const r = await login([], { openUrl: (url) => void browse(url).then((u) => (landed = u)) });
    assert.equal(r.code, 0, r.err.join("\n"));
    const result = JSON.parse(r.out[0]!);
    assert.equal(result.user.login, "ann");
    assert.equal(result.via, "sso");
    assert.equal((landed as URL | null)?.searchParams.get("app"), "cli");
    assert.equal((landed as URL | null)?.searchParams.get("error"), null);
    const config = JSON.parse(await readFile(join(dir, "sso.json"), "utf8"));
    assert.match(config.token, /^cts_/);
    assert.ok(!r.err.join("").includes(config.token), "the token is never printed");
    const whoami: string[] = [];
    await run(["whoami"], { out: (t) => whoami.push(t), err: () => {}, readStdin: async () => "", env: {}, configPath: join(dir, "sso.json") });
    const me = JSON.parse(whoami[0]!);
    assert.equal(me.user.login, "ann");
    // The link printed for a browser on another screen is the same request, with no secret in it.
    assert.match(r.err.join(""), /\/api\/auth\/handoff\/authorize\?provider=studio&client=cli&name=render-07&redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fcallback/);
  });

  test("loopback: a refused sign-in ends the wait with the provider's reason", async () => {
    const saved = fake.person;
    fake.person = { sub: "nobody-1", email: "nobody@elsewhere.test", email_verified: true };
    try {
      const r = await login(["--provider", "studio"], { openUrl: (url) => void browse(url) });
      assert.equal(r.code, EXIT.auth);
      assert.match(r.err.at(-1)!, /no_account/);
      assert.equal((await login(["--provider", "missing"])).code, EXIT.notFound);
    } finally {
      fake.person = saved;
    }
  });

  test("device: the CLI prints a code, the person enters it on another device, the CLI polls until signed in", async () => {
    const r = await login(["--device"], {
      onErr: (text) => {
        const code = /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1];
        if (!code) return;
        // The /device page: the code is looked up (which marks this browser), then the provider button.
        void fetch(`${server}/api/auth/handoff/device/lookup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userCode: code }) }).then((res) => {
          const device = /coreline_device=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1];
          return browse(`${server}/api/auth/handoff/device/start?${new URLSearchParams({ user_code: code, provider: "studio" })}`, `coreline_device=${device}`);
        });
      },
    });
    assert.equal(r.code, 0, r.err.join("\n"));
    assert.equal(JSON.parse(r.out[0]!).user.login, "ann");
    assert.match(r.err[0]!, /\/device and enter the code [A-Z]{4}-[A-Z]{4}/);
  });
});
