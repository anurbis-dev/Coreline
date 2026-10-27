// PostgreSQL pool with type parsers that match the API's value formats:
// ids and numerics as numbers, dates as YYYY-MM-DD, timestamps as ISO 8601 UTC strings.

import pg from "pg";

let configured = false;
export function configureTypes(): void {
  if (configured) return;
  configured = true;
  const { types } = pg;
  types.setTypeParser(types.builtins.INT8, (v) => Number(v));
  types.setTypeParser(types.builtins.NUMERIC, (v) => Number(v));
  types.setTypeParser(types.builtins.DATE, (v) => v);
  types.setTypeParser(types.builtins.TIMESTAMPTZ, (v) => new Date(v).toISOString());
}

export function createPool(connectionString: string, max = 10): pg.Pool {
  configureTypes();
  return new pg.Pool({ connectionString, max });
}
