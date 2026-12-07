// This workstation's id (ADR-0050), shared with the agent: `device.json` next to the agent config. Deck reads it to
// tell the server which workstation asks for its update channel (ADR-0056), before the agent has started; the first
// of the two to need it creates it, in the agent's format.

import { randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * @param {string} configDir
 * @param {string} [name] the agent config's `deviceName`
 * @returns {Promise<{ id: string, name: string }>}
 */
export async function loadDevice(configDir, name) {
  const path = join(configDir, "device.json");
  /** @type {string | null} */
  let id = null;
  try {
    const data = /** @type {{ id?: unknown } | null} */ (JSON.parse(await readFile(path, "utf8")));
    if (data && typeof data.id === "string" && DEVICE_ID.test(data.id)) id = data.id;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
  }
  if (!id) {
    id = randomBytes(12).toString("base64url");
    await writeFile(path, JSON.stringify({ id }, null, 2), { mode: 0o600 });
    await chmod(path, 0o600);
  }
  const given = name?.trim().slice(0, 100);
  return { id, name: given || hostname() || id };
}
