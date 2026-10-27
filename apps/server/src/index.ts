import pg from "pg";
import { buildApp } from "./app.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");
const port = Number(process.env.PORT ?? 3000);

const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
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
