// What goes to the Trash with a record, and comes back with it (ADR-0076): the tasks of the tasks model follow their
// parent through its link. Planned inside the write transaction, before any operation is applied, so the plan sees
// the rows as they are locked and written.

import type pg from "pg";
import type { EntityRef } from "@coreline/shared";
import type { LoadedSchema } from "../meta/meta.ts";
import { isTasksModel } from "../tasks/model.ts";
import { prepare } from "./query.ts";
import type { WriteOp } from "./write.ts";

/** The record whose trashing took an operation's record along ("type:id"); set only by the planner, never by a client. */
const vias = new WeakMap<WriteOp, string>();

export function cascadeVia(op: WriteOp): string | null {
  return vias.get(op) ?? null;
}

export const viaKey = (ref: EntityRef): string => `${ref.type}:${ref.id}`;

/** The task type and its link to a parent, when the stored task model fits the schema. */
export function taskLinkOf(schema: LoadedSchema, model: unknown): { type: string; link: string; targets: readonly string[] } | null {
  if (!isTasksModel(model) || !model.link) return null;
  const def = schema.types.get(model.type)?.fields.get(model.link)?.def;
  if (!def || def.type !== "entity") return null;
  return { type: model.type, link: model.link, targets: def.targets ?? [] };
}

const CHUNK = 1000;

/**
 * Adds the operations that trash or restore the records going with the batch's deletes and restores. A delete takes
 * the parent's live tasks along (and their own tasks, when tasks link to tasks); a restore brings back the records
 * that went with it. Records the batch already names are not added twice; a delete the batch names for a record that
 * goes with another delete of the batch is marked as going with it (an undo of a restore trashes them again together).
 */
export async function cascadeTrash(c: pg.ClientBase, schema: LoadedSchema, ops: readonly WriteOp[], stored: { model: unknown }): Promise<readonly WriteOp[]> {
  if (!ops.some((op) => op.op === "delete" || op.op === "restore")) return ops;
  const link = taskLinkOf(schema, stored.model);
  if (!link) return ops;
  const task = schema.types.get(link.type)!;
  const out = [...ops];
  for (const kind of ["delete", "restore"] as const) {
    const named = new Map<string, WriteOp>();
    for (const op of out) if (op.op === kind) named.set(`${op.type}:${op.id}`, op);
    let frontier = out.filter((op): op is Extract<WriteOp, { op: typeof kind }> => op.op === kind && (kind === "restore" || link.targets.includes(op.type)));
    while (frontier.length) {
      const next: Extract<WriteOp, { op: typeof kind }>[] = [];
      for (let i = 0; i < frontier.length; i += CHUNK) {
        const parents = frontier.slice(i, i + CHUNK).map((op) => ({ type: op.type, id: op.id }));
        const children: Array<{ id: number; via: string }> = [];
        if (kind === "delete") {
          const p = prepare(schema, { type: task.key, filter: { field: link.link, op: "in", value: parents } });
          const r = await c.query(`SELECT t.id, ${selectLink(schema, task.key, link.link)} AS via FROM "${task.table}" t WHERE ${p.where.join(" AND ")} ORDER BY t.id`, p.params);
          for (const row of r.rows) children.push({ id: Number(row.id), via: row.via as string });
        } else {
          const r = await c.query(`SELECT id, deleted_via AS via FROM "${task.table}" WHERE deleted_via = ANY($1::text[]) AND deleted_at IS NOT NULL ORDER BY id`, [parents.map(viaKey)]);
          for (const row of r.rows) children.push({ id: Number(row.id), via: row.via as string });
        }
        for (const child of children) {
          const key = `${task.key}:${child.id}`;
          const already = named.get(key);
          if (already) {
            if (kind === "delete" && !vias.has(already)) vias.set(already, child.via);
            continue;
          }
          const op = { op: kind, type: task.key, id: child.id } as Extract<WriteOp, { op: typeof kind }>;
          vias.set(op, child.via);
          named.set(key, op);
          out.push(op);
          if (kind === "restore" || link.targets.includes(task.key)) next.push(op);
        }
      }
      frontier = next;
    }
  }
  return out;
}

/** The parent a task links to, as "type:id", read from wherever the link is stored. */
function selectLink(schema: LoadedSchema, typeKey: string, field: string): string {
  const f = schema.types.get(typeKey)!.fields.get(field)!;
  if (f.storage.kind === "column") {
    const type = f.storage.typeColumn ? `t."${f.storage.typeColumn}"` : `'${f.def.targets![0]}'`;
    return `(${type} || ':' || t."${f.storage.column}")`;
  }
  return `(t.data->'${field}'->>'type' || ':' || (t.data->'${field}'->>'id'))`;
}
