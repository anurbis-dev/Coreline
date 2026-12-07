// This workstation as a Coreline Deck (ADR-0050): a stable random id in `device.json` next to the agent config, and a
// name people recognise. The id belongs to the computer, not to a user, so it survives sign-out (which removes the
// user's data folder, ADR-0033) and a browser that remembered this Deck still finds it.

import { randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface Device {
  device: string;
  name: string;
}

/** Reads the workstation's id from `<configDir>/device.json`, creating it (mode 600) on first use. */
export async function loadDevice(configDir: string, name?: string): Promise<Device> {
  const path = join(configDir, "device.json");
  let device: string | null = null;
  try {
    const data = JSON.parse(await readFile(path, "utf8")) as unknown;
    const id = data && typeof data === "object" ? (data as { id?: unknown }).id : undefined;
    if (typeof id === "string" && DEVICE_ID.test(id)) device = id;
  } catch (e) {
    // Missing or damaged: a new id. A damaged file means the browser's remembered choice is lost, nothing more.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
  }
  if (!device) {
    device = randomBytes(12).toString("base64url");
    await writeFile(path, JSON.stringify({ id: device }, null, 2), { mode: 0o600 });
    await chmod(path, 0o600);
  }
  const given = name?.trim().slice(0, 100);
  return { device, name: given || hostname() || device };
}
