// Task dependencies (ADR-0058): the field `tasks.model.dependencies` names (a multi link from the task type to itself)
// must not form a cycle. Checked inside the write transaction, after the batch's own changes, so a batch that adds
// both directions of a pair is refused as a whole.

import type pg from "pg";
import { fieldValueExpr } from "../filter/compile.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import type { WriteOp } from "../data/write.ts";
import type { Access } from "../auth/permissions.ts";
import { canonical } from "../data/records.ts";
import { withTerm } from "@coreline/shared";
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

/**
 * Updates that change a task's dependency list but not its terms (ADR-0075) get the terms of the links they remove
 * dropped, in the same update and journal event, so a link removed in the table and added back later is plain again.
 * Skipped for a writer who may not edit the terms field (they cannot see it either). Cheap when no update writes the
 * dependency field: the setting is read only then.
 */
export async function pruneLinkTerms(c: pg.ClientBase, schema: LoadedSchema, ops: readonly WriteOp[], access?: Access, given?: { model: unknown }): Promise<readonly WriteOp[]> {
  const candidates = ops.filter((op) => op.op === "update" && Object.keys(op.fields).length > 0);
  if (!candidates.length) return ops;
  const model = given ? given.model : (await c.query("SELECT value FROM settings WHERE key = 'tasks.model'")).rows[0]?.value;
  if (!isTasksModel(model) || !model.dependencies || !model.dependencyTerms) return ops;
  const deps = model.dependencies;
  const termsKey = model.dependencyTerms;
  const type = schema.types.get(model.type);
  const def = type?.fields.get(termsKey)?.def;
  if (!type || def?.type !== "link_terms" || (access && !access.canEditField(type.key, termsKey))) return ops;
  const touched = ops.flatMap((op) => (op.op === "update" && op.type === type.key && deps in op.fields && !(termsKey in op.fields) ? [op.id] : []));
  if (!touched.length) return ops;
  const expr = fieldValueExpr(schema.storage, "t", type.key, def).expr;
  const r = await c.query(`SELECT t.id, ${expr} AS v FROM "${type.table}" t WHERE t.id = ANY($1::bigint[])`, [touched]);
  const stored = new Map<number, unknown>(r.rows.map((x) => [Number(x.id), x.v]));
  return ops.map((op) => {
    if (op.op !== "update" || op.type !== type.key || !(deps in op.fields) || termsKey in op.fields) return op;
    const now = stored.get(op.id) ?? null;
    if (now === null) return op;
    const list = Array.isArray(op.fields[deps]) ? (op.fields[deps] as Array<{ id?: unknown }>).map((x) => Number(x?.id)) : [];
    const keep = new Set(list);
    const next = withTerm(now, 0, null, keep);
    return canonical(next) === canonical(now) ? op : { ...op, fields: { ...op.fields, [termsKey]: next } };
  });
}
