// The API key in the OS credential store (ADR-0047, ADR-0049): Electron's safeStorage encrypts it with a key kept by
// the OS (DPAPI on Windows, the Keychain on macOS, the Secret Service or KWallet on Linux), and only the ciphertext is
// written, to Deck's own folder. The key is never put in argv, the environment, a log, or a file in plain text.
// Linux without a Secret Service falls back to Chromium's "basic text" backend: the file is then only obfuscated, so
// Deck warns in its log and in the window but still works.

import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { readConfig, writeConfig } from "./account.js";

/**
 * The part of Electron's safeStorage that Deck uses; tests pass a stand-in.
 * @typedef {{
 *   isAsyncEncryptionAvailable(): Promise<boolean>,
 *   encryptStringAsync(text: string): Promise<Buffer>,
 *   decryptStringAsync(data: Buffer): Promise<{ result: string, shouldReEncrypt: boolean }>,
 *   getSelectedStorageBackend?: () => string,
 *   setUsePlainTextEncryption?: (use: boolean) => void,
 * }} SafeStorage
 * @typedef {{ backend: string, protected: boolean, persistent: boolean }} KeyProtection
 *   `protected`: an OS key store encrypts the key. `persistent`: the key survives a restart of Deck.
 */

export class KeyStore {
  /**
   * @param {{ file: string, safeStorage: SafeStorage, platform?: NodeJS.Platform, warn?: (message: string) => void }} opts
   */
  constructor(opts) {
    this.file = opts.file;
    this.safe = opts.safeStorage;
    this.platform = opts.platform ?? process.platform;
    this.warn = opts.warn ?? ((message) => console.warn(message));
    /** Only when nothing can encrypt: the key lives for this run of Deck and is not written anywhere. */
    /** @type {string | null} */
    this.memory = null;
    /** Known once `check()` resolved. */
    /** @type {KeyProtection | null} */
    this.protection = null;
    /** @type {Promise<KeyProtection> | null} */
    this.checking = null;
  }

  /**
   * How the key is protected on this computer. Call after Electron's `ready`: safeStorage needs it.
   * @returns {Promise<KeyProtection>}
   */
  check() {
    this.checking ??= (async () => {
      let backend = this.platform === "win32" ? "dpapi" : this.platform === "darwin" ? "keychain" : "unknown";
      if (this.platform === "linux" && this.safe.getSelectedStorageBackend) backend = this.safe.getSelectedStorageBackend();
      /** @type {KeyProtection} */
      let protection;
      if (this.platform === "linux" && backend === "basic_text") {
        // No Secret Service or KWallet: Chromium's fixed-key backend, so the file is only obfuscated.
        this.safe.setUsePlainTextEncryption?.(true);
        this.warn("coreline deck: no system key store (Secret Service or KWallet) on this computer; the API key is stored obfuscated, not encrypted");
        protection = { backend, protected: false, persistent: await this.safe.isAsyncEncryptionAvailable() };
      } else if (!(await this.safe.isAsyncEncryptionAvailable())) {
        this.warn("coreline deck: the system key store is not available; the API key is kept for this session only");
        protection = { backend, protected: false, persistent: false };
      } else {
        protection = { backend, protected: true, persistent: true };
      }
      this.protection = protection;
      return protection;
    })();
    return this.checking;
  }

  /** @returns {Promise<string | null>} */
  async load() {
    if (!(await this.check()).persistent) return this.memory;
    let data;
    try {
      data = await readFile(this.file);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return null;
      throw e;
    }
    try {
      const { result, shouldReEncrypt } = await this.safe.decryptStringAsync(data);
      if (!result) return null;
      // The OS rotated its key: store the key again under the new one.
      if (shouldReEncrypt) await this.save(result).catch(() => {});
      return result;
    } catch {
      // Encrypted for another OS user or machine, or the key store was reset: the person signs in again.
      this.warn("coreline deck: the stored API key cannot be decrypted; sign in again");
      return null;
    }
  }

  /** @param {string} key */
  async save(key) {
    if (!(await this.check()).persistent) {
      this.memory = key;
      return;
    }
    const data = await this.safe.encryptStringAsync(key);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFile(this.file, data, { mode: 0o600 });
    await chmod(this.file, 0o600);
  }

  async clear() {
    this.memory = null;
    await rm(this.file, { force: true });
  }
}

/**
 * Moves an API key found in agent.json (written by the ADR-0033 window or by hand) into the key store and removes it
 * from the file, keeping every other field and the file's mode 600. Returns whether a key was moved.
 * A key in the file wins over a stored one: it is the one written last.
 * @param {string} configPath
 * @param {{ save(key: string): Promise<void> }} store
 */
export async function migrateKey(configPath, store) {
  const cfg = await readConfig(configPath);
  if (!cfg || !("apiKey" in cfg)) return false;
  const { apiKey, ...rest } = cfg;
  if (typeof apiKey === "string" && apiKey) await store.save(apiKey);
  await writeConfig(configPath, rest);
  return typeof apiKey === "string" && apiKey !== "";
}
