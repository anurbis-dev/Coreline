// PostgreSQL pool with type parsers that match the API's value formats:
// ids and numerics as numbers, dates as YYYY-MM-DD, timestamps as ISO 8601 UTC strings.

import { envVar } from "@coreline/shared/node";
import pg from "pg";

let configured = false;
export function configureTypes(): void {
  if (configured) return;
  configured = true;
  const { types } = pg;
  types.setTypeParser(types.builtins.INT8, (v) => Number(v));
  types.setTypeParser(types.builtins.NUMERIC, (v) => Number(v));
  types.setTypeParser(types.builtins.DATE, (v) => v);
  types.setTypeParser(types.builtins.TIMESTAMPTZ, timestampToIso);
}

/**
 * Keeps PostgreSQL's microseconds: "2026-10-27 22:10:01.123456+00" -> "2026-10-27T22:10:01.123456Z".
 * Going through Date would cut them to milliseconds and break keyset pagination on timestamps.
 */
export function timestampToIso(v: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)\+00(?::00)?$/.exec(v);
  return m ? `${m[1]}T${m[2]}Z` : new Date(v).toISOString();
}

/** Sessions run in UTC so timestamps arrive as +00 and keep full precision, and without JIT. */
export function createPool(connectionString: string, max = 10): pg.Pool {
  configureTypes();
  // JIT off: requests are short, and a misestimated plan (set-returning functions are guessed at 100 rows) would pay
  // tens of milliseconds of compilation for nothing (ADR-0045).
  const pool = new pg.Pool({ connectionString, max, options: "-c TimeZone=UTC -c jit=off" });
  // An idle connection can be cut by the database (restart, failover, admin). Without a listener pg rethrows the
  // error and the process dies; with one, the pool drops that connection and opens a new one when needed.
  pool.on("error", (err) => {
    if (!envVar(process.env, "QUIET_POOL_ERRORS")) console.error(`database connection lost: ${err.message}`);
  });
  return pool;
}
