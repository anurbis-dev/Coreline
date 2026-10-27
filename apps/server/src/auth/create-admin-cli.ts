// Creates an administrator with a generated password and prints the password once.
// Usage: DATABASE_URL=... node apps/server/src/auth/create-admin-cli.ts [login] [--if-none]
// --if-none: do nothing when any user exists (used by deploy/install.sh on every run).

import { randomBytes } from "node:crypto";
import { createPool } from "../db/pool.ts";
import { migrate } from "../db/migrate.ts";
import { AuthService } from "./auth.ts";

const args = process.argv.slice(2);
const login = args.find((a) => !a.startsWith("--")) ?? "admin";
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const pool = createPool(url, 2);
try {
  const c = await pool.connect();
  try {
    await migrate(c);
  } finally {
    c.release();
  }
  const auth = new AuthService(pool);
  if (args.includes("--if-none") && (await auth.countUsers()) > 0) {
    console.log("users exist; no administrator created");
  } else {
    // 18 random bytes as base64url: 24 characters, about 144 bits.
    const password = randomBytes(18).toString("base64url");
    const user = await auth.createUser({ login, name: "Administrator", password, isAdmin: true });
    console.log(`administrator created: login "${user.login}", password: ${password}`);
    console.log("Store the password now; it is not shown again. Change it after the first sign-in.");
  }
} finally {
  await pool.end();
}
