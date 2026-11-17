// Where the agent keeps one identity's data (ADR-0033): the cache and the active task live in a folder per server
// and user, so an agent started for another user never serves the previous user's records.
// apps/desktop/src/account.js has the same functions for the window, which removes the folder on sign-out and
// checks the owner an agent reports before reusing it; a desktop test checks that both agree.

import { createHash } from "node:crypto";
import { join } from "node:path";

/** Identity of a signed-in user on a server. */
export function userIdentity(userId: number): string {
  return `user:${userId}`;
}

/** SHA-256 of an API key, hex. The window stores it next to `user`, so a key changed by hand is noticed. */
export function keyHash(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

/** Identity when the user is unknown (a hand-written config, offline): the API key, hashed. */
export function keyIdentity(apiKey: string): string {
  return `key:${keyHash(apiKey)}`;
}

/** Who the data belongs to: a hash of the server origin and the identity. Also reported by GET /status. */
export function ownerHash(server: string, identity: string): string {
  const origin = new URL(server).origin;
  return createHash("sha256").update(`${origin}\n${identity}`).digest("hex").slice(0, 24);
}

/** `<config folder>/users/<owner hash>`. */
export function userDataDir(configDir: string, server: string, identity: string): string {
  return join(configDir, "users", ownerHash(server, identity));
}
