// Task dependencies (ADR-0058): the field `tasks.model.dependencies` names (a multi link from the task type to itself)
// must not form a cycle. Checked inside the write transaction, after the batch's own changes, so a batch that adds
// both directions of a pair is refused as a whole.

import type pg from "pg";
import { fieldValueExpr } from "../filter/compile.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import type { WriteOp } from "../data/write.ts";
import { isTasksModel } from "./model.ts";

/**
 * The first operation that closes a dependency cycle, or null. Cheap when nothing can: the setting is read only when an
 * operation writes a multi link from a type to itself.
 */
export async function dependencyCycle(c: pg.ClientBase, schema: LoadedSchema, ops: readonly WriteOp[], ids: readonly number[]): Promise<{ index: number; field: string } | null> {
  const selfLinks = (op: WriteOp): string[] => {
    if (op.op === "delete") return [];
    const type = schema.types.get(op.type);
    if (!type) return [];
    // A restore (undo of a delete included) brings back every link the record had.
    const keys = op.op === "restore" ? [...type.fields.keys()] : [...Object.keys(op.fields), ...Object.keys((op.op === "update" && op.compute) || {})];
    return keys.filter((k) => {
      const f = type.fields.get(k)?.def;
      return f?.type === "multi_entity" && f.targets?.length === 1 && f.targets[0] === op.type;
    });
  };
  if (!ops.some((op) => selfLinks(op).length)) return null;
  const row = (await c.query("SELECT value FROM settings WHERE key = 'tasks.model'")).rows[0];
  const model = row?.value;
  if (!isTasksModel(model) || !model.dependencies) return null;
  const type = schema.types.get(model.type);
  const def = type?.fields.get(model.dependencies)?.def;
  if (!type || !def || def.type !== "multi_entity") return null;
  const list = fieldValueExpr(schema.storage, "t", type.key, def).expr;
  if (!ops.some((op) => op.type === model.type && selfLinks(op).includes(model.dependencies!))) return null;
  // One dependency writer at a time per task type, so two transactions cannot each close half of a cycle unseen; the
  // walk below runs after the lock, so it sees what the previous writer committed.
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`coreline:dependencies:${type.key}`]);
  for (const [index, op] of ops.entries()) {
    if (op.type !== model.type || !selfLinks(op).includes(model.dependencies)) continue;
    const id = ids[index];
    if (id === undefined) continue;
    // Everything upstream of the record, following live records; reaching the record itself is a cycle.
    const r = await c.query(
      `WITH RECURSIVE up(id) AS (
         SELECT (e.x->>'id')::bigint FROM "${type.table}" t, jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) e(x)
           WHERE t.id = $1 AND e.x->>'type' = $2
         UNION
         SELECT (e.x->>'id')::bigint FROM up JOIN "${type.table}" t ON t.id = up.id AND t.deleted_at IS NULL,
           jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) e(x)
           WHERE e.x->>'type' = $2
       ) SELECT 1 FROM up WHERE id = $1 LIMIT 1`,
      [id, type.key],
    );
    if (r.rowCount) return { index, field: model.dependencies };
  }
  return null;
}
