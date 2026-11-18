#!/usr/bin/env node
// Entry for the `coreline` command. The CLI is TypeScript run directly by Node.js 22.18+ (ADR-0004).
try {
  await import("../src/main.ts");
} catch (e) {
  // A checkout updated past the rename (ADR-0035) still has node_modules/@cuetrack/* until `npm install` runs.
  if (e?.code === "ERR_MODULE_NOT_FOUND" && String(e.message).includes("@coreline/")) {
    const message = `${e.message}. Run "npm install" once in the repository after this update, then try again.`;
    process.stderr.write(JSON.stringify({ error: { message } }) + "\n");
    process.exit(1);
  }
  throw e;
}
