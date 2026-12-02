// The one-file bundle that becomes Deck's agent executable (ADR-0047, scripts/build-sea.mjs) starts offline and
// answers GET /status with the package version, run as CommonJS by plain Node as the SEA runs it. It runs in child
// mode as Deck starts it: the key over stdin, `ready` on stdout, and a graceful exit once stdin closes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

test("the SEA bundle starts offline in child mode, reports its version and stops when stdin closes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "coreline-sea-"));
  try {
    execFileSync(process.execPath, [join(root, "scripts", "build-sea.mjs"), "--bundle-only", "--out-dir", dir], { stdio: "pipe" });
    const bundle = join(dir, "sea", "agent.cjs");
    const source = await readFile(bundle, "utf8");
    assert.ok(!source.includes("import.meta"), "the CommonJS bundle must not read import.meta");

    const port = await freePort();
    const token = "sea-test-token";
    const config = join(dir, "agent.json");
    // Port 9 (discard) is closed on loopback: the server is unreachable and the agent serves its local API offline.
    await writeFile(config, JSON.stringify({ server: "http://127.0.0.1:9", port, views: [], localToken: token }));
    const child = spawn(process.execPath, [bundle, "--child"], { env: { ...process.env, CORELINE_AGENT_CONFIG: config }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.stdin.write(`${JSON.stringify({ apiKey: "ctk_test" })}
`);
    let exited = false;
    try {
      for (let i = 0; i < 200 && !output.includes('"event":"ready"') && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
      assert.match(output, /\{"event":"ready","port":\d+/, `no ready event:
${output}`);
      type Status = { version?: unknown; connected?: unknown };
      let status: Status | null = null;
      for (let i = 0; i < 200 && status === null && child.exitCode === null; i++) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/status`, { headers: { "x-coreline-agent-token": token } });
          if (res.ok) status = (await res.json()) as Status;
        } catch {
          // Not listening yet.
        }
        if (status === null) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(status, `the bundled agent did not answer:\n${output}`);
      const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
      assert.equal(status.version, pkg.version);
      assert.equal(status.connected, false);
      assert.doesNotMatch(output, /ExperimentalWarning/);

      // Deck quitting, or being killed, closes the pipe.
      const exit = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
      child.stdin.end();
      assert.equal(await exit, 0);
      exited = true;
    } finally {
      if (!exited) child.kill();
      if (!exited && child.exitCode === null) await new Promise((r) => child.once("exit", r));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
