// What the dispatcher and the sender share (ADR-0091): a stored hook with its service user's access, and turning a
// hook off on its own (failing, gone, backlog, run_as) with a journal event and a notice to every administrator.

import type pg from "pg";
import { appendEvents, notifyEvents } from "../journal.ts";
import { rowToUser, USER_COLUMNS, type User } from "../auth/auth.ts";
import type { Access, PermissionService } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { announce } from "../notifications/notifications.ts";
import { checkDefinition, HookDefinitionError, type HookDefinition } from "./hooks.ts";
import { WEBHOOK_EVENT, type DisabledReason } from "./service.ts";

/** The notification reason of a hook turned off automatically. */
export const DISABLED_NOTICE = "webhook_disabled";

export interface LiveHookRow {
  id: string;
  key: string;
  name: string;
  url: string;
  run_as: string | null;
  definition: HookDefinition;
  enabled: boolean;
  secret: Buffer;
  previous_secret: Buffer | null;
  previous_until: string | Date | null;
  created_seq: string;
  failing_since: string | Date | null;
  consecutive_failures: number;
}

/** A hook as it can run now, or why it cannot. */
export type HookContext =
  | { ok: true; row: LiveHookRow; user: User; access: Access; definition: HookDefinition }
  | { ok: false; row: LiveHookRow; reason: "run_as" | "broken"; detail: string };

export async function usersById(db: pg.ClientBase | pg.Pool, ids: number[]): Promise<Map<number, User>> {
  if (!ids.length) return new Map();
  const r = await db.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = ANY($1::bigint[])`, [ids]);
  return new Map(r.rows.map((row) => [Number(row.id), rowToUser(row)]));
}

/**
 * The hook's service user's access and its definition checked against the schema that user sees now. A deleted or
 * deactivated service user is `run_as` (the hook is turned off); a definition that no longer fits is `broken` (it
 * waits, ADR-0091: schema edits never wait on hooks).
 */
export async function hookContext(perms: Pick<PermissionService, "accessFor">, schema: LoadedSchema, row: LiveHookRow, user: User | undefined): Promise<HookContext> {
  if (row.run_as === null || !user) return { ok: false, row, reason: "run_as", detail: "the service user was deleted" };
  if (!user.active) return { ok: false, row, reason: "run_as", detail: `the service user "${user.login}" is deactivated` };
  const access = await perms.accessFor(user, schema);
  try {
    return { ok: true, row, user, access, definition: checkDefinition(access, row.definition) };
  } catch (e) {
    if (e instanceof HookDefinitionError) return { ok: false, row, reason: "broken", detail: e.message };
    throw e;
  }
}

/**
 * Turns a hook off on its own, in the caller's transaction: the hook row, a `_webhook` journal event by the server
 * (actor null), and an in-app notification to every active administrator naming the hook and the reason. A hook
 * already off is left as it is. Answers whether this call turned it off.
 */
export async function autoDisable(c: pg.ClientBase, hookId: number, reason: Exclude<DisabledReason, "manual">, detail: string): Promise<boolean> {
  const r = await c.query(
    `UPDATE webhooks SET enabled = false, disabled_reason = $2, version = version + 1, updated_by = NULL, updated_at = now()
     WHERE id = $1 AND enabled AND deleted_at IS NULL RETURNING key, name`,
    [hookId, reason],
  );
  if (!r.rowCount) return false;
  const { key, name } = r.rows[0] as { key: string; name: string };
  const { last } = await appendEvents(c, null, [
    { entityType: WEBHOOK_EVENT, entityId: hookId, op: "update", projectId: null, changes: { key, name, enabled: [true, false], disabled_reason: [null, reason], detail } },
  ]);
  const admins = (await c.query("SELECT id FROM users u WHERE u.active AND user_is_admin(u.id)")).rows.map((x) => Number(x.id));
  if (admins.length) {
    await c.query(
      `INSERT INTO notifications (user_id, seq, reasons, categories, entity_type, entity_id, project_id)
       SELECT u, $2, $3, '{}', $4, $5, NULL FROM unnest($1::bigint[]) AS u ON CONFLICT (user_id, seq) DO NOTHING`,
      [admins, last, [DISABLED_NOTICE], WEBHOOK_EVENT, hookId],
    );
    await announce(c, admins);
  }
  await notifyEvents(c, last);
  return true;
}
