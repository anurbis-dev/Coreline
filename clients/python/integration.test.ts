// The Python client's tests (ADR-0105), run from `npm test`: the unit tests against a fake server, and the
// integration test against a real server on a fresh database (skipped without DATABASE_URL, like the other
// database tests). Both skip when no Python 3 is installed; CI runs the unit tests in a step of their own as well.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/server/src/app.ts";
import { MetaService } from "../../apps/server/src/meta/meta.ts";
import { AuthService } from "../../apps/server/src/auth/auth.ts";
import { PermissionService } from "../../apps/server/src/auth/permissions.ts";
import { DeckRouter } from "../../apps/server/src/realtime/decks.ts";
import { DiskStorage, StorageRegistry } from "../../apps/server/src/files/storage.ts";
import { FileService } from "../../apps/server/src/files/files.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../../apps/server/src/db/testing.ts";
import { ensureStarterSetup } from "../../apps/server/src/setup/starter.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
// Python is `python` on Windows.
const PYTHON = process.platform === "win32" ? "python" : "python3";
const hasPython = spawnSync(PYTHON, ["--version"]).status === 0;
const skipWithoutPython = hasPython ? false : `${PYTHON} not found`;

/** Runs unittest in clients/python and resolves with its exit code and output. */
function unittest(pattern: string, env: Record<string, string> = {}): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, ["-m", "unittest", "discover", "-s", "tests", "-p", pattern, "-v"], { cwd: HERE, env: { ...process.env, ...env } });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr.on("data", (d: Buffer) => (output += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

test("Python client unit tests", { skip: skipWithoutPython }, async () => {
  const { code, output } = await unittest("test_client.py");
  assert.equal(code, 0, output);
});

describe("Python client against a real server", { skip: skipWithoutDb || skipWithoutPython }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let server = "";
  let adminKey = "";
  let artistKey = "";

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await ensureStarterSetup(db.pool, meta, perms);
    const admin = await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    // A user with no role: sees nothing, may change nothing.
    const artist = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    adminKey = (await auth.createApiKey(admin.id, "python")).token;
    artistKey = (await auth.createApiKey(artist.id, "python")).token;
    const files = new FileService(db.pool, new StorageRegistry([new DiskStorage(await mkdtemp(join(tmpdir(), "py-files-")))]), "python-test-secret-long", null);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files, decks: new DeckRouter(), sessionSecret: "python-test-secret" } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    server = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("tests/test_integration.py passes", async () => {
    const { code, output } = await unittest("test_integration.py", {
      CORELINE_TEST_SERVER: server,
      CORELINE_TEST_ADMIN_KEY: adminKey,
      CORELINE_TEST_ARTIST_KEY: artistKey,
      CORELINE_TEST_PASSWORD: "admin-password",
    });
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /skipped/, output);
  });
});
