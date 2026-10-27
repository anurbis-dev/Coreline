import { buildApp } from "./app.ts";
import { createPool } from "./db/pool.ts";
import { migrate } from "./db/migrate.ts";
import { MetaService } from "./meta/meta.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");
const port = Number(process.env.PORT ?? 3000);

const pool = createPool(databaseUrl);

// System migrations and built-in metadata before accepting traffic (ADR-0007).
const migrator = await pool.connect();
try {
  const applied = await migrate(migrator);
  if (applied.length > 0) console.log(`applied migrations: ${applied.join(", ")}`);
} finally {
  migrator.release();
}
await new MetaService(pool).ensureBuiltins();

const app = buildApp({
  checkDatabase: async () => {
    await pool.query("SELECT 1");
  },
  version: process.env.CUETRACK_VERSION ?? "dev",
});

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ host: "0.0.0.0", port });
console.log(`server listening on port ${port}`);
