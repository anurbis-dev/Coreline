// The API key in the OS credential store (ADR-0049), with a stand-in for Electron's safeStorage.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeConfig } from "./account.js";
import { KeyStore, migrateKey } from "./key-store.js";

/**
 * Reversible "encryption" that leaves no plain text: enough to see what reaches the disk.
 * @param {{ available?: boolean, backend?: string }} [opts]
 */
function fakeSafeStorage(opts = {}) {
  const flip = (/** @type {Buffer} */ b) => Buffer.from(b.map((x) => x ^ 0x5a));
  return {
    plainText: false,
    isAsyncEncryptionAvailable: async () => opts.available ?? true,
    encryptStringAsync: async (/** @type {string} */ s) => Buffer.concat([Buffer.from("v10"), flip(Buffer.from(s, "utf8"))]),
    decryptStringAsync: async (/** @type {Buffer} */ b) => {
      if (b.subarray(0, 3).toString() !== "v10") throw new Error("cannot decrypt");
      return { result: flip(b.subarray(3)).toString("utf8"), shouldReEncrypt: false };
    },
    getSelectedStorageBackend: () => opts.backend ?? "gnome_libsecret",
    setUsePlainTextEncryption(/** @type {boolean} */ on) {
      this.plainText = on;
    },
  };
}

const tempDir = () => mkdtemp(join(tmpdir(), "coreline-deck-keys-"));

test("the key is stored encrypted in Deck's folder, read back, and cleared", async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, "deck", "api-key.bin");
    const keys = new KeyStore({ file, safeStorage: fakeSafeStorage(), platform: "linux" });
    assert.deepEqual(await keys.check(), { backend: "gnome_libsecret", protected: true, persistent: true });
    assert.equal(await keys.load(), null);
    await keys.save("ctk_secret_value");
    const raw = await readFile(file);
    assert.equal(raw.includes(Buffer.from("ctk_secret_value")), false, "no plain text on disk");
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    // A new store, as after a restart of Deck.
    assert.equal(await new KeyStore({ file, safeStorage: fakeSafeStorage(), platform: "linux" }).load(), "ctk_secret_value");
    await keys.clear();
    assert.equal(await keys.load(), null);
    // A file that cannot be decrypted (another OS user, a reset key store) means signed out, not a crash.
    await writeFile(file, "garbage");
    const warnings = [];
    assert.equal(await new KeyStore({ file, safeStorage: fakeSafeStorage(), platform: "linux", warn: (m) => warnings.push(m) }).load(), null);
    assert.equal(warnings.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Linux without a Secret Service still works, obfuscated, with a warning", async () => {
  const dir = await tempDir();
  try {
    const safe = fakeSafeStorage({ backend: "basic_text" });
    /** @type {string[]} */
    const warnings = [];
    const keys = new KeyStore({ file: join(dir, "k.bin"), safeStorage: safe, platform: "linux", warn: (m) => warnings.push(m) });
    assert.deepEqual(await keys.check(), { backend: "basic_text", protected: false, persistent: true });
    assert.equal(safe.plainText, true);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0] ?? "", /ctk_/);
    await keys.save("ctk_k");
    assert.equal(await keys.load(), "ctk_k");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("without any encryption the key is kept in memory for this run only", async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, "k.bin");
    const keys = new KeyStore({ file, safeStorage: fakeSafeStorage({ available: false }), platform: "darwin", warn: () => {} });
    assert.deepEqual(await keys.check(), { backend: "keychain", protected: false, persistent: false });
    await keys.save("ctk_mem");
    assert.equal(await keys.load(), "ctk_mem");
    await assert.rejects(() => stat(file), "nothing written");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a key left in agent.json moves into the key store; the other fields and mode 600 stay", async () => {
  const dir = await tempDir();
  try {
    const configPath = join(dir, "agent.json");
    const keys = new KeyStore({ file: join(dir, "deck", "api-key.bin"), safeStorage: fakeSafeStorage(), platform: "win32" });
    const cfg = { server: "http://s", apiKey: "ctk_from_file", apiKeyId: 4, user: { id: 1, login: "a", name: "A" }, keyHash: "h", localToken: "t", port: 7801, views: [], apps: { blender: { path: "/b" } } };
    await writeConfig(configPath, cfg);
    assert.equal(await migrateKey(configPath, keys), true);
    const { apiKey: _gone, ...rest } = cfg;
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), rest);
    assert.equal((await readFile(configPath, "utf8")).includes("ctk_from_file"), false);
    if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    assert.equal(await keys.load(), "ctk_from_file");
    // Nothing more to move: the stored key stays.
    assert.equal(await migrateKey(configPath, keys), false);
    assert.equal(await keys.load(), "ctk_from_file");
    // A key written to the file later (by hand) wins: it is the newer one.
    await writeConfig(configPath, { ...rest, apiKey: "ctk_newer" });
    assert.equal(await migrateKey(configPath, keys), true);
    assert.equal(await keys.load(), "ctk_newer");
    // No config at all is not an error.
    assert.equal(await migrateKey(join(dir, "missing.json"), keys), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
