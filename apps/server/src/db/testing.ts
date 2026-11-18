// Test helper: a fresh, migrated database per test file, dropped afterwards.
// Tests that need PostgreSQL skip locally without DATABASE_URL and fail in CI.

import pg from "pg";
import { migrate } from "./migrate.ts";
import { createPool } from "./pool.ts";

export const TEST_DATABASE_URL = process.env.DATABASE_URL;
// Dropping a test database ends its connections; that is expected, not worth a log line.
process.env.CORELINE_QUIET_POOL_ERRORS = "1";
if (!TEST_DATABASE_URL && process.env.CI) throw new Error("DATABASE_URL is required in CI");
export const skipWithoutDb = TEST_DATABASE_URL ? false : "DATABASE_URL not set";

export interface TestDb {
  pool: pg.Pool;
  url: string;
  drop(): Promise<void>;
}

export async function createTestDb(options: { migrate?: boolean } = {}): Promise<TestDb> {
  const name = `test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(TEST_DATABASE_URL!);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString(), 8);
  if (options.migrate !== false) {
    const c = await pool.connect();
    try {
      await migrate(c);
    } finally {
      c.release();
    }
  }
  return {
    pool,
    url: url.toString(),
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: TEST_DATABASE_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}
