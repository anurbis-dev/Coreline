import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { packageVersion, serverVersion } from "./version.ts";

const root = JSON.parse(readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8")) as { version: string };

test("the server reports the root package.json version, CORELINE_VERSION overrides it", () => {
  assert.match(root.version, /^\d+\.\d+\.\d+/);
  assert.equal(packageVersion(), root.version);
  assert.equal(serverVersion(undefined), root.version);
  assert.equal(serverVersion("  "), root.version);
  assert.equal(serverVersion("1.2.3-rc.1"), "1.2.3-rc.1");
});

test("without a readable version the server says dev", () => {
  const dir = mkdtempSync(join(tmpdir(), "coreline-version-"));
  try {
    assert.equal(serverVersion(undefined, join(dir, "missing.json")), "dev");
    writeFileSync(join(dir, "package.json"), "{}");
    assert.equal(serverVersion(undefined, join(dir, "package.json")), "dev");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
