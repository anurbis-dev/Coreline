// Client accounts, one-time invite links, client groups and shares (ADR-0098). Every change writes its journal event in
// the same transaction: account changes as "_user" events, group, member and share changes as "_client_group" events.
// An invite token leaves the server once and is stored only as a SHA-256 hash; no token ever goes into an event.

import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { passwordProblem } from "@coreline/shared";
import { appendEvents, inTransaction, notifyEvents, type EventOp } from "../journal.ts";
import { AuthError, journalUser, rowToUser, TEMPORARY_PASSWORD_HOURS, USER_COLUMNS, type AuthService, type SessionMeta, type SignedIn, type User } from "../auth/auth.ts";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../auth/password.ts";
import { PROJECT_TYPE, tableFor, type LoadedSchema } from "../meta/meta.ts";
import type { ResolvedSharing } from "./config.ts";

/** Journal type of client group changes; the entity id is the group. */
export const CLIENT_GROUP_EVENT = "_client_group";
/** How long an invite link works: as long as a temporary password (ADR-0054). */
export const INVITE_HOURS = TEMPORARY_PASSWORD_HOURS;

export class ClientError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ClientAccount {
  user: User;
  createdAt: string;
  lastSignInAt: string | null;
  /** Whether an unused invite link is waiting, and until when. */
  invite: { expiresAt: string } | null;
  groups: Array<{ id: number; name: string; project: number }>;
}

export interface ClientGroup {
  id: number;
  project: number;
  name: string;
  createdAt: string;
  members: Array<{ id: number; login: string; name: string; active: boolean }>;
  shares: Array<{ type: string; id: number; sharedAt: string; sharedBy: number | null }>;
}

export interface Invite {
  token: string;
  expiresAt: string;
}

const sha256 = (token: string) => createHash("sha256").update(token).digest();
const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).toISOString());

async function journalGroup(c: pg.ClientBase, actorId: number | null, groupId: number, projectId: number, op: EventOp, changes: Record<string, unknown>): Promise<void> {
  const { last } = await appendEvents(c, actorId, [{ entityType: CLIENT_GROUP_EVENT, entityId: groupId, op, projectId, changes }]);
  await notifyEvents(c, last);
}

export class ClientService {
  private readonly pool: pg.Pool;
  private readonly auth: AuthService;

  constructor(pool: pg.Pool, auth: AuthService) {
    this.pool = pool;
    this.auth = auth;
  }

  // --- Accounts ------------------------------------------------------------------------------

  async listClients(): Promise<ClientAccount[]> {
    const r = await this.pool.query(
      `SELECT ${USER_COLUMNS}, i.expires_at AS invite_expires_at,
         coalesce((SELECT json_agg(json_build_object('id', g.id, 'name', g.name, 'project', g.project_id) ORDER BY g.id)
                   FROM client_group_members m JOIN client_groups g ON g.id = m.group_id WHERE m.user_id = u.id), '[]') AS groups
       FROM users u LEFT JOIN client_invites i ON i.user_id = u.id AND i.expires_at > now()
       WHERE u.kind = 'client' ORDER BY u.login`,
    );
    return r.rows.map((row) => ({
      user: rowToUser(row),
      createdAt: iso(row.created_at)!,
      lastSignInAt: iso(row.last_sign_in_at),
      invite: row.invite_expires_at ? { expiresAt: iso(row.invite_expires_at)! } : null,
      groups: (row.groups as Array<{ id: number; name: string; project: number }>).map((g) => ({ id: Number(g.id), name: g.name, project: Number(g.project) })),
    }));
  }

  /** A client account by id or login; null when there is none (or it is a studio account). */
  async findClient(idOrLogin: number | string): Promise<User | null> {
    const r = await this.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.kind = 'client' AND ${typeof idOrLogin === "number" ? "u.id = $1" : "u.login = lower($1)"}`, [idOrLogin]);
    return r.rows[0] ? rowToUser(r.rows[0]) : null;
  }

  /** Creates a client account without a password and its first invite link, in one transaction. */
  async createClient(input: { login: string; name: string; email?: string | null }, actorId: number | null): Promise<{ user: User; invite: Invite }> {
    let invite: Invite | null = null;
    const user = await this.auth.createUser({ login: input.login, name: input.name, email: input.email ?? null, kind: "client" }, actorId, async (c, u) => {
      invite = await writeInvite(c, u.id, actorId);
    });
    return { user, invite: invite! };
  }

  /** A new one-time invite link for an active client account; it replaces any earlier one. */
  async invite(userId: number, actorId: number | null): Promise<Invite> {
    return inTransaction(this.pool, async (c) => {
      const u = await c.query("SELECT active FROM users WHERE id = $1 AND kind = 'client' FOR UPDATE", [userId]);
      if (!u.rowCount) throw new ClientError(404, `no client account ${userId}`);
      if (!u.rows[0].active) throw new ClientError(400, "the account is deactivated; activate it first");
      return writeInvite(c, userId, actorId);
    });
  }

  /**
   * Uses up an invite: sets the account's password and signs it in. Null for an unknown, used or expired link (the
   * caller cannot tell which). A password that breaks the rule is refused before the link is used up.
   */
  async acceptInvite(token: string, password: string, meta: SessionMeta = {}): Promise<SignedIn | null> {
    if (!token.startsWith("cli_")) return null;
    const hash = sha256(token);
    const found = await this.pool.query(
      `SELECT u.login FROM client_invites i JOIN users u ON u.id = i.user_id WHERE i.token_hash = $1 AND i.expires_at > now() AND u.active AND u.kind = 'client'`,
      [hash],
    );
    if (!found.rowCount) return null;
    const login = found.rows[0].login as string;
    const problem = passwordProblem(password, login);
    if (problem) throw new AuthError(problem === "too_short" ? `password must have at least ${MIN_PASSWORD_LENGTH} characters` : problem === "same_as_login" ? "password must not be the login" : "password is too long");
    const passwordHash = await hashPassword(password);
    // The link is claimed, the password set and the change journaled in one transaction: of two requests with the same
    // link one wins, and a failure leaves the link usable.
    const claimed = await inTransaction(this.pool, async (c) => {
      const r = await c.query(
        `DELETE FROM client_invites i USING users u
         WHERE i.token_hash = $1 AND i.expires_at > now() AND u.id = i.user_id AND u.active AND u.kind = 'client' RETURNING i.user_id`,
        [hash],
      );
      if (!r.rowCount) return false;
      const userId = Number(r.rows[0].user_id);
      await c.query(
        `UPDATE users SET password_hash = $2, password_changed_at = now(), must_change_password = false, password_expires_at = NULL, updated_at = now() WHERE id = $1`,
        [userId, passwordHash],
      );
      const sessionsRevoked = (await c.query("DELETE FROM sessions WHERE user_id = $1", [userId])).rowCount ?? 0;
      await journalUser(c, userId, userId, "update", { password: "set", invite: "accepted", ...(sessionsRevoked ? { sessionsRevoked } : {}) });
      return true;
    });
    return claimed ? this.auth.login(login, password, meta) : null;
  }

  /** Deactivates a client account, ends its sessions and its invite (the realtime hub closes its sockets). */
  async revoke(userId: number, actorId: number | null): Promise<{ sessionsRevoked: number }> {
    return inTransaction(this.pool, async (c) => {
      const u = await c.query("SELECT active FROM users WHERE id = $1 AND kind = 'client' FOR UPDATE", [userId]);
      if (!u.rowCount) throw new ClientError(404, `no client account ${userId}`);
      await c.query("UPDATE users SET active = false, updated_at = now() WHERE id = $1", [userId]);
      const sessionsRevoked = (await c.query("DELETE FROM sessions WHERE user_id = $1", [userId])).rowCount ?? 0;
      const invites = (await c.query("DELETE FROM client_invites WHERE user_id = $1", [userId])).rowCount ?? 0;
      await journalUser(c, actorId, userId, "update", {
        ...(u.rows[0].active ? { active: [true, false] } : {}),
        ...(sessionsRevoked ? { sessionsRevoked } : {}),
        ...(invites ? { invite: "revoked" } : {}),
      });
      return { sessionsRevoked };
    });
  }

  // --- Groups --------------------------------------------------------------------------------

  async listGroups(projectId?: number): Promise<ClientGroup[]> {
    const r = await this.pool.query(
      `SELECT g.id, g.project_id, g.name, g.created_at,
         coalesce((SELECT json_agg(json_build_object('id', u.id, 'login', u.login, 'name', u.name, 'active', u.active) ORDER BY u.login)
                   FROM client_group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = g.id), '[]') AS members,
         coalesce((SELECT json_agg(json_build_object('type', s.entity_type, 'id', s.entity_id, 'sharedAt', s.shared_at, 'sharedBy', s.shared_by) ORDER BY s.shared_at, s.entity_id)
                   FROM client_shares s WHERE s.group_id = g.id), '[]') AS shares
       FROM client_groups g WHERE ($1::bigint IS NULL OR g.project_id = $1) ORDER BY g.project_id, g.name, g.id`,
      [projectId ?? null],
    );
    return r.rows.map((row) => ({
      id: Number(row.id),
      project: Number(row.project_id),
      name: row.name as string,
      createdAt: iso(row.created_at)!,
      members: (row.members as ClientGroup["members"]).map((m) => ({ ...m, id: Number(m.id) })),
      shares: (row.shares as Array<{ type: string; id: number; sharedAt: string; sharedBy: number | null }>).map((s) => ({
        type: s.type,
        id: Number(s.id),
        sharedAt: iso(s.sharedAt)!,
        sharedBy: s.sharedBy === null ? null : Number(s.sharedBy),
      })),
    }));
  }

  async getGroup(id: number): Promise<ClientGroup> {
    const g = (await this.listGroups()).find((x) => x.id === id);
    if (!g) throw new ClientError(404, `no client group ${id}`);
    return g;
  }

  async createGroup(projectId: number, name: string, actorId: number | null): Promise<ClientGroup> {
    const clean = checkedName(name);
    const id = await inTransaction(this.pool, async (c) => {
      const p = await c.query(`SELECT 1 FROM "${tableFor(PROJECT_TYPE)}" WHERE id = $1 AND deleted_at IS NULL`, [projectId]);
      if (!p.rowCount) throw new ClientError(404, `project ${projectId} does not exist`);
      const r = await c.query("INSERT INTO client_groups (project_id, name, created_by) VALUES ($1, $2, $3) RETURNING id", [projectId, clean, actorId]);
      const gid = Number(r.rows[0].id);
      await journalGroup(c, actorId, gid, projectId, "create", { name: [null, clean], project: [null, projectId] });
      return gid;
    });
    return this.getGroup(id);
  }

  async renameGroup(id: number, name: string, actorId: number | null): Promise<ClientGroup> {
    const clean = checkedName(name);
    await this.inGroup(id, async (c, g) => {
      if (g.name === clean) return;
      await c.query("UPDATE client_groups SET name = $2 WHERE id = $1", [id, clean]);
      await journalGroup(c, actorId, id, g.projectId, "update", { name: [g.name, clean] });
    });
    return this.getGroup(id);
  }

  /** Deletes a group with its members and shares: its clients lose what it shared at their next request. */
  async deleteGroup(id: number, actorId: number | null): Promise<void> {
    await this.inGroup(id, async (c, g) => {
      const members = (await c.query("SELECT user_id FROM client_group_members WHERE group_id = $1 ORDER BY user_id", [id])).rows.map((r) => Number(r.user_id));
      const shares = (await c.query("SELECT entity_type AS type, entity_id AS id FROM client_shares WHERE group_id = $1 ORDER BY entity_type, entity_id", [id])).rows.map((r) => ({ type: r.type, id: Number(r.id) }));
      await c.query("DELETE FROM client_groups WHERE id = $1", [id]);
      await journalGroup(c, actorId, id, g.projectId, "delete", { name: [g.name, null], ...(members.length ? { members } : {}), ...(shares.length ? { shares } : {}) });
    });
  }

  async addMember(id: number, userId: number, actorId: number | null): Promise<ClientGroup> {
    await this.inGroup(id, async (c, g) => {
      const u = await c.query("SELECT kind FROM users WHERE id = $1", [userId]);
      if (!u.rowCount) throw new ClientError(404, `user ${userId} does not exist`);
      if (u.rows[0].kind !== "client") throw new ClientError(400, "only client accounts can join client groups");
      const r = await c.query("INSERT INTO client_group_members (group_id, user_id, added_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [id, userId, actorId]);
      if (r.rowCount) await journalGroup(c, actorId, id, g.projectId, "update", { memberAdded: userId });
    });
    return this.getGroup(id);
  }

  async removeMember(id: number, userId: number, actorId: number | null): Promise<ClientGroup> {
    await this.inGroup(id, async (c, g) => {
      const r = await c.query("DELETE FROM client_group_members WHERE group_id = $1 AND user_id = $2", [id, userId]);
      if (r.rowCount) await journalGroup(c, actorId, id, g.projectId, "update", { memberRemoved: userId });
    });
    return this.getGroup(id);
  }

  /**
   * Shares a container record with a group: a configured container type, a live record, in the group's project. Sharing
   * it again changes nothing.
   */
  async share(id: number, type: string, recordId: number, schema: LoadedSchema, sharing: ResolvedSharing, actorId: number | null): Promise<ClientGroup> {
    if (!sharing.containers.has(type)) {
      const known = [...sharing.containers.keys()];
      throw new ClientError(400, `"${type}" cannot be shared with clients${known.length ? `; shareable types: ${known.join(", ")}` : " (client.sharing lists no container type)"}`);
    }
    const meta = schema.types.get(type)!;
    await this.inGroup(id, async (c, g) => {
      const rec = await c.query(`SELECT project_id FROM "${meta.table}" WHERE id = $1 AND deleted_at IS NULL`, [recordId]);
      if (!rec.rowCount) throw new ClientError(404, `no ${type} ${recordId}`);
      if (Number(rec.rows[0].project_id) !== g.projectId) throw new ClientError(400, `${type} ${recordId} is not in the group's project`);
      const r = await c.query("INSERT INTO client_shares (group_id, entity_type, entity_id, shared_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [id, type, recordId, actorId]);
      if (r.rowCount) await journalGroup(c, actorId, id, g.projectId, "update", { shareAdded: { type, id: recordId } });
    });
    return this.getGroup(id);
  }

  async unshare(id: number, type: string, recordId: number, actorId: number | null): Promise<ClientGroup> {
    await this.inGroup(id, async (c, g) => {
      const r = await c.query("DELETE FROM client_shares WHERE group_id = $1 AND entity_type = $2 AND entity_id = $3", [id, type, recordId]);
      if (r.rowCount) await journalGroup(c, actorId, id, g.projectId, "update", { shareRemoved: { type, id: recordId } });
    });
    return this.getGroup(id);
  }

  /** Runs a change to one group in a transaction, the group's row locked. */
  private async inGroup(id: number, fn: (c: pg.PoolClient, g: { name: string; projectId: number }) => Promise<void>): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      const r = await c.query("SELECT name, project_id FROM client_groups WHERE id = $1 FOR UPDATE", [id]);
      if (!r.rowCount) throw new ClientError(404, `no client group ${id}`);
      await fn(c, { name: r.rows[0].name, projectId: Number(r.rows[0].project_id) });
    });
  }
}

/** Writes (or replaces) an account's invite and its journal event in the caller's transaction. */
async function writeInvite(c: pg.ClientBase, userId: number, actorId: number | null): Promise<Invite> {
  const token = `cli_${randomBytes(32).toString("base64url")}`;
  const r = await c.query(
    `INSERT INTO client_invites (user_id, token_hash, created_by, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4))
     ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, created_by = EXCLUDED.created_by, created_at = now(), expires_at = EXCLUDED.expires_at
     RETURNING expires_at`,
    [userId, sha256(token), actorId, INVITE_HOURS],
  );
  await journalUser(c, actorId, userId, "update", { invite: "created" });
  return { token, expiresAt: iso(r.rows[0].expires_at)! };
}

function checkedName(name: string): string {
  const v = name.trim();
  if (!v || v.length > 200) throw new ClientError(400, "a group name has 1 to 200 characters");
  return v;
}
