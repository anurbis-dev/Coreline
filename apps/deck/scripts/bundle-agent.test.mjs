// The one-file agent bundle the packaged Deck runs (ADR-0049) starts offline in child mode as Deck starts it: the key
// over stdin, `ready` on stdout, GET /status with the package version, and a graceful exit once stdin closes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleAgent } from "./bundle-agent.mjs";

test("the agent bundle starts offline in child mode, reports its version and stops when stdin closes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "coreline-agent-bundle-"));
  try {
    const { file, version } = await bundleAgent({ outDir: join(dir, "agent") });
    const source = await readFile(file, "utf8");
    assert.ok(!source.includes("import.meta"), "the CommonJS bundle must not read import.meta");
    assert.equal(JSON.parse(await readFile(join(dir, "agent", "version.json"), "utf8")).version, version);

    const token = "bundle-test-token";
    const config = join(dir, "agent.json");
    // Port 9 (discard) is closed on loopback: the server is unreachable and the agent serves its local API offline.
    // Port 0: the agent takes a free port and reports it in `ready`.
    await writeFile(config, JSON.stringify({ server: "http://127.0.0.1:9", port: 0, views: [], localToken: token }));
    const child = spawn(process.execPath, [file, "--child"], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CORELINE_AGENT_CONFIG: config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.write(`${JSON.stringify({ apiKey: "ctk_test" })}\n`);
    let exited = false;
    try {
      for (let i = 0; i < 300 && !stdout.includes('"event":"ready"') && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
      const ready = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.event === "ready");
      assert.ok(ready, `no ready event:\n${stdout}\n${stderr}`);
      const res = await fetch(`http://127.0.0.1:${ready.port}/status`, { headers: { "x-coreline-agent-token": token } });
      assert.equal(res.status, 200);
      const status = /** @type {{ version?: unknown, connected?: unknown }} */ (await res.json());
      assert.equal(status.version, version);
      assert.equal(status.connected, false);
      assert.doesNotMatch(stdout + stderr, /ExperimentalWarning/);
      assert.doesNotMatch(stdout + stderr, /ctk_test/, "the key is never printed");

      const exit = new Promise((r) => child.once("exit", (code) => r(code)));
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
