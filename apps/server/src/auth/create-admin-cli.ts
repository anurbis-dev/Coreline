// Creates an administrator with a generated password and prints the password once.
// Usage: DATABASE_URL=... node apps/server/src/auth/create-admin-cli.ts [login] [--if-none]
// --if-none: do nothing when any user exists (used by deploy/install.sh on every run).
// The administrator holds the built-in Administrator role and is linked to a Person record (ADR-0044); the starter
// setup runs first, so this also works before the server has ever started.

import { randomBytes } from "node:crypto";
import { createPool } from "../db/pool.ts";
import { migrate } from "../db/migrate.ts";
import { MetaService } from "../meta/meta.ts";
import { applyBatch } from "../data/write.ts";
import { ensureStarterSetup } from "../setup/starter.ts";
import { AuthService } from "./auth.ts";
import { PermissionService } from "./permissions.ts";

const args = process.argv.slice(2);
const login = args.find((a) => !a.startsWith("--")) ?? "admin";
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const pool = createPool(url, 4);
try {
  const c = await pool.connect();
  try {
    await migrate(c);
  } finally {
    c.release();
  }
  const meta = new MetaService(pool);
  await meta.ensureBuiltins();
  await ensureStarterSetup(pool, meta, new PermissionService(pool));
  const auth = new AuthService(pool);
  if (args.includes("--if-none") && (await auth.countUsers()) > 0) {
    console.log("users exist; no administrator created");
  } else {
    // The person that "me" stands for in assignments, notes and filters.
    const schema = await meta.load();
    const person = schema.types.has("person")
      ? (await applyBatch(pool, schema, null, [{ op: "create", type: "person", fields: { name: "Administrator" } }])).records[0]
      : undefined;
    // 18 random bytes as base64url: 24 characters, about 144 bits.
    const password = randomBytes(18).toString("base64url");
    const user = await auth.createUser({ login, name: "Administrator", password, isAdmin: true, person: person ? { type: "person", id: person.id } : null });
    console.log(`administrator created: login "${user.login}", password: ${password}`);
    console.log("Store the password now; it is not shown again. Change it after the first sign-in.");
  }
} finally {
  await pool.end();
}
