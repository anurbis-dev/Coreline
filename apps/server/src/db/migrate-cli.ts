// npm run migrate -w @cuetrack/server: applies pending system migrations to DATABASE_URL.
import { createPool } from "./pool.ts";
import { migrate } from "./migrate.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = createPool(url, 1);
const client = await pool.connect();
try {
  const applied = await migrate(client);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "nothing to apply");
} finally {
  client.release();
  await pool.end();
}
