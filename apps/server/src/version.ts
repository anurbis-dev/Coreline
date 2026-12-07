// The Coreline release version: the root package.json `version` is the one source of truth. The server reports it
// (GET /health) and Coreline Deck is built with it (apps/deck/scripts/build.mjs), so each server release ships a
// matching Deck (ADR-0053). CORELINE_VERSION overrides it, for example with a build or commit suffix.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT_PACKAGE = fileURLToPath(new URL("../../../package.json", import.meta.url));

/** The version in a package.json, or null when the file is missing or has none. */
export function packageVersion(file: string = ROOT_PACKAGE): string | null {
  try {
    const v = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/** What the server reports as its version: CORELINE_VERSION when set, else the release version, else "dev". */
export function serverVersion(override: string | undefined, file?: string): string {
  return override?.trim() || packageVersion(file) || "dev";
}
