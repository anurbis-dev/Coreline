// Where the agent keeps one identity's data (ADR-0033): the cache and the active task live in a folder per server
// and user, so an agent started for another user never serves the previous user's records.
// apps/desktop/src/account.js has the same function for the window, which removes the folder on sign-out;
// a desktop test checks that both give the same path.

import { createHash } from "node:crypto";
import { join } from "node:path";

/** Identity of a signed-in user on a server. */
export function userIdentity(userId: number): string {
  return `user:${userId}`;
}

/** Identity when the user is unknown (a hand-written config, offline): the API key, hashed. */
export function keyIdentity(apiKey: string): string {
  return `key:${createHash("sha256").update(apiKey).digest("hex")}`;
}

/** `<config folder>/users/<hash of server origin and identity>`. */
export function userDataDir(configDir: string, server: string, identity: string): string {
  const origin = new URL(server).origin;
  const name = createHash("sha256").update(`${origin}\n${identity}`).digest("hex").slice(0, 24);
  return join(configDir, "users", name);
}
