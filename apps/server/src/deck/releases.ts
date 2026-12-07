// Coreline Deck releases (ADR-0053): files uploaded through the resumable upload flow become a release, channels
// point at releases, and the feed serves a channel the way electron-updater's generic provider reads it. Creating,
// publishing and pruning write `_deck` journal events in the same transaction.

import { buffer } from "node:stream/consumers";
import type pg from "pg";
import { appendEvents, inTransaction, notifyEvents, type NewEvent } from "../journal.ts";
import { loadSettings } from "../settings.ts";
import type { FileService } from "../files/files.ts";
import { CHANNEL_RE, checkRelease, compareVersions, effectiveChannel, feedUrl, INSTALLER_KINDS, isMetadata, maxVersion, nextRequired, ReleaseInputError, type FileKind } from "./release-files.ts";

/** The oldest Deck this server code still serves; raised when the server drops an older Deck protocol. */
export const MIN_DECK_VERSION = "0.1.0";
/** Where the web client offers the installers. */
export const DOWNLOAD_PAGE = "/deck";
const MAX_METADATA_BYTES = 1024 * 1024;
const LOCK_ID = 7_053_001;

/** The oldest Deck accepted: the setting, never below the code's own minimum. */
function minimumOf(configured: string | null): string {
  return configured && compareVersions(configured, MIN_DECK_VERSION) > 0 ? configured : MIN_DECK_VERSION;
}

export class DeckReleaseError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ReleaseFileView {
  name: string;
  platform: string;
  arch: string | null;
  kind: FileKind;
  size: number;
  sha256: string;
  fileId: number;
}

export interface ReleaseView {
  id: number;
  version: string;
  notes: string;
  createdAt: string;
  createdBy: { id: number; name: string } | null;
  channels: string[];
  files: ReleaseFileView[];
}

export interface ChannelView {
  name: string;
  version: string;
  /** Decks on this channel below it update at once (ADR-0056); null when no mandatory release applies. */
  requiredVersion: string | null;
  updatedAt: string;
  updatedBy: { id: number; name: string } | null;
}

export interface Located {
  storage: string;
  key: string;
  size: number;
  name: string;
  mime: string;
  /** Metadata changes when a channel moves; every other name always means the same bytes. */
  immutable: boolean;
}

export class DeckReleases {
  private readonly pool: pg.Pool;
  private readonly files: FileService | undefined;

  constructor(pool: pg.Pool, files: FileService | undefined) {
    this.pool = pool;
    this.files = files;
  }

  /**
   * What a Deck needs to know before it checks for updates; public. `requiredVersion` is the version below which a
   * Deck on the studio channel must update at once: the minimum, or a release published there as mandatory.
   */
  async compat(): Promise<{ minimumVersion: string; requiredVersion: string; channel: string; feed: string; downloadPage: string }> {
    const s = await loadSettings(this.pool);
    const minimumVersion = minimumOf(s["deck.minimumVersion"]);
    const channel = s["deck.channel"];
    const r = await this.pool.query("SELECT required_version FROM deck_channels WHERE name = $1", [channel]);
    const requiredVersion = maxVersion(minimumVersion, r.rows[0]?.required_version) ?? minimumVersion;
    return { minimumVersion, requiredVersion, channel, feed: feedUrl(s["deck.updateFeed"], channel), downloadPage: DOWNLOAD_PAGE };
  }

  /**
   * The channel this Deck follows and where its feed is (ADR-0056), for a signed-in Deck. The workstation is
   * remembered (name, user, version, last seen) so an administrator can put it on a channel.
   */
  async channelFor(
    userId: number,
    deck: { device: string; name: string; version: string; platform?: string; arch?: string },
  ): Promise<{ channel: string; assigned: "device" | "user" | null; version: string | null; minimumVersion: string; requiredVersion: string; feed: string; downloadPage: string }> {
    await this.pool.query(
      `INSERT INTO deck_devices (device, name, user_id, version, platform, arch, last_seen) VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (device) DO UPDATE SET name = EXCLUDED.name, user_id = EXCLUDED.user_id, version = EXCLUDED.version,
         platform = EXCLUDED.platform, arch = EXCLUDED.arch, last_seen = now()`,
      [deck.device, deck.name, userId, deck.version, deck.platform ?? null, deck.arch ?? null],
    );
    const s = await loadSettings(this.pool);
    const studio = s["deck.channel"];
    const assignments = (await this.pool.query("SELECT user_id, device, channel FROM deck_channel_assignments WHERE device = $1 OR user_id = $2", [deck.device, userId])).rows as Array<{
      user_id: string | null;
      device: string | null;
      channel: string;
    }>;
    const byDevice = assignments.find((a) => a.device === deck.device)?.channel ?? null;
    const byUser = assignments.find((a) => a.user_id !== null && Number(a.user_id) === userId)?.channel ?? null;
    const channels = (
      await this.pool.query("SELECT ch.name, r.version, ch.required_version FROM deck_channels ch JOIN deck_releases r ON r.id = ch.release_id WHERE ch.name = ANY($1::text[])", [
        [studio, byDevice, byUser].filter((c): c is string => c !== null),
      ])
    ).rows as Array<{ name: string; version: string; required_version: string | null }>;
    const served = new Map(channels.map((c) => [c.name, c.version]));
    const chosen = effectiveChannel({ studio, device: byDevice, user: byUser, served });
    const minimumVersion = minimumOf(s["deck.minimumVersion"]);
    const row = channels.find((c) => c.name === chosen.channel);
    return {
      channel: chosen.channel,
      assigned: chosen.assigned,
      version: row?.version ?? null,
      minimumVersion,
      requiredVersion: maxVersion(minimumVersion, row?.required_version) ?? minimumVersion,
      feed: feedUrl(s["deck.updateFeed"], chosen.channel),
      downloadPage: DOWNLOAD_PAGE,
    };
  }

  /** Channel assignments and the workstations seen, newest first; administrators. */
  async assignments(): Promise<{
    studio: string;
    users: Array<{ user: { id: number; login: string; name: string }; channel: string; updatedAt: string; updatedBy: { id: number; name: string } | null }>;
    devices: Array<{ device: string; name: string; user: { id: number; login: string; name: string } | null; version: string; platform: string | null; arch: string | null; lastSeen: string; channel: string | null }>;
  }> {
    const s = await loadSettings(this.pool);
    const users = (
      await this.pool.query(
        `SELECT a.channel, a.updated_at, u.id, u.login, u.name, b.id AS by_id, b.name AS by_name
           FROM deck_channel_assignments a JOIN users u ON u.id = a.user_id LEFT JOIN users b ON b.id = a.updated_by
          ORDER BY u.name, u.id`,
      )
    ).rows;
    const devices = (
      await this.pool.query(
        `SELECT d.device, d.name, d.version, d.platform, d.arch, d.last_seen, u.id, u.login, u.name AS user_name, a.channel
           FROM deck_devices d LEFT JOIN users u ON u.id = d.user_id LEFT JOIN deck_channel_assignments a ON a.device = d.device
          ORDER BY d.last_seen DESC LIMIT 500`,
      )
    ).rows;
    return {
      studio: s["deck.channel"],
      users: users.map((r) => ({
        user: { id: Number(r.id), login: r.login, name: r.name },
        channel: r.channel,
        updatedAt: new Date(r.updated_at).toISOString(),
        updatedBy: r.by_id ? { id: Number(r.by_id), name: r.by_name } : null,
      })),
      devices: devices.map((r) => ({
        device: r.device,
        name: r.name,
        user: r.id ? { id: Number(r.id), login: r.login, name: r.user_name } : null,
        version: r.version,
        platform: r.platform,
        arch: r.arch,
        lastSeen: new Date(r.last_seen).toISOString(),
        channel: r.channel ?? null,
      })),
    };
  }

  /** Puts one person or one workstation on a channel, or back on the studio channel (null); journaled. */
  async assign(actor: number, target: { user: number } | { device: string }, channel: string | null): Promise<{ channel: string | null; previous: string | null }> {
    if (channel !== null && !CHANNEL_RE.test(channel)) throw new DeckReleaseError(400, "invalid", `"${channel}" is not a channel name`);
    return inTransaction(this.pool, async (c) => {
      const byUser = "user" in target;
      if (byUser && !(await c.query("SELECT 1 FROM users WHERE id = $1", [target.user])).rowCount) throw new DeckReleaseError(404, "not_found", `user ${target.user} does not exist`);
      const where = byUser ? "user_id = $1" : "device = $1";
      const key = byUser ? target.user : target.device;
      const before = (await c.query(`SELECT id, channel FROM deck_channel_assignments WHERE ${where} FOR UPDATE`, [key])).rows[0] as { id: string; channel: string } | undefined;
      const previous = before?.channel ?? null;
      if (previous === channel) return { channel, previous };
      let id: number;
      if (channel === null) {
        id = Number(before!.id);
        await c.query("DELETE FROM deck_channel_assignments WHERE id = $1", [id]);
      } else if (before) {
        id = Number(before.id);
        await c.query("UPDATE deck_channel_assignments SET channel = $2, updated_by = $3, updated_at = now() WHERE id = $1", [id, channel, actor]);
      } else {
        id = Number(
          (await c.query(`INSERT INTO deck_channel_assignments (${byUser ? "user_id" : "device"}, channel, updated_by) VALUES ($1, $2, $3) RETURNING id`, [key, channel, actor])).rows[0].id,
        );
      }
      const subject = byUser ? { user: [target.user, target.user] } : { device: [target.device, target.device] };
      const op = channel === null ? "delete" : before ? "update" : "create";
      const { last } = await appendEvents(c, actor, [{ entityType: "_deck", entityId: id, op, projectId: null, changes: { assignment: [previous, channel], ...subject } }]);
      await notifyEvents(c, last);
      return { channel, previous };
    });
  }

  /** Every release, newest first, and what each channel serves; administrators. */
  async list(): Promise<{ releases: ReleaseView[]; channels: ChannelView[]; keep: number }> {
    const [releases, channels, settings] = await Promise.all([this.releases(), this.channels(), loadSettings(this.pool)]);
    return { releases, channels, keep: settings["deck.keepReleases"] };
  }

  /** The installers of the release a channel serves, for the download page; any signed-in user. */
  async downloads(channel?: string): Promise<{
    channel: string;
    release: { version: string; notes: string; publishedAt: string; installers: Array<{ name: string; platform: string; arch: string | null; kind: FileKind; size: number; url: string }> } | null;
  }> {
    const name = channel ?? (await loadSettings(this.pool))["deck.channel"];
    if (!CHANNEL_RE.test(name)) throw new DeckReleaseError(400, "invalid", `"${name}" is not a channel name`);
    const r = await this.pool.query(
      `SELECT r.version, r.notes, c.updated_at, d.name, d.platform, d.arch, d.kind, f.size
         FROM deck_channels c JOIN deck_releases r ON r.id = c.release_id
         LEFT JOIN deck_release_files d ON d.release_id = r.id AND d.kind = ANY($2::text[])
         LEFT JOIN files f ON f.id = d.file_id
        WHERE c.name = $1 ORDER BY d.platform, d.kind, d.name`,
      [name, [...INSTALLER_KINDS]],
    );
    const first = r.rows[0];
    if (!first) return { channel: name, release: null };
    return {
      channel: name,
      release: {
        version: first.version,
        notes: first.notes,
        publishedAt: new Date(first.updated_at).toISOString(),
        installers: r.rows
          .filter((x) => x.name)
          .map((x) => ({ name: x.name, platform: x.platform, arch: x.arch, kind: x.kind, size: Number(x.size), url: `/api/deck/updates/${name}/${encodeURIComponent(x.name)}` })),
      },
    };
  }

  /**
   * A file of the feed: update metadata from the release the channel serves; any other file by name from that release,
   * else from any kept release (Windows reads the installed version's blockmap to download only changed blocks).
   */
  async locate(channel: string, name: string): Promise<Located | null> {
    if (!CHANNEL_RE.test(channel)) return null;
    const metadata = isMetadata(name);
    const r = await this.pool.query(
      `SELECT f.storage, f.key, f.size, d.name
         FROM deck_release_files d JOIN files f ON f.id = d.file_id
         LEFT JOIN deck_channels c ON c.release_id = d.release_id AND c.name = $1
        WHERE d.name = $2 AND EXISTS (SELECT 1 FROM deck_channels WHERE name = $1) AND ($3::boolean = false OR c.name IS NOT NULL)
        ORDER BY (c.name IS NOT NULL) DESC, d.release_id DESC LIMIT 1`,
      [channel, name, metadata],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      storage: row.storage,
      key: row.key,
      size: Number(row.size),
      name: row.name,
      mime: metadata ? "text/yaml; charset=utf-8" : "application/octet-stream",
      immutable: !metadata,
    };
  }

  /**
   * Makes a release of uploaded files (each uploaded by the actor and in no other release), optionally publishes it to
   * a channel in the same transaction, then prunes old releases.
   */
  async create(actor: number, input: { version?: string; notes?: string; files: number[]; channel?: string; mandatory?: boolean }): Promise<{ release: ReleaseView; published: string | null; pruned: string[] }> {
    if (!this.files) throw new DeckReleaseError(503, "unavailable", "file storage is not configured on this server");
    if (input.channel !== undefined && !CHANNEL_RE.test(input.channel)) throw new DeckReleaseError(400, "invalid", `"${input.channel}" is not a channel name`);
    const ids = [...new Set(input.files)];
    if (ids.length !== input.files.length) throw new DeckReleaseError(400, "invalid", "a file is given twice");
    const rows = (
      await this.pool.query(
        `SELECT f.id, f.name, f.size, f.storage, f.key, f.uploaded_by, EXISTS (SELECT 1 FROM deck_release_files d WHERE d.file_id = f.id) AS used
           FROM files f WHERE f.id = ANY($1::bigint[])`,
        [ids],
      )
    ).rows as Array<{ id: string; name: string; size: string; storage: string; key: string; uploaded_by: string | null; used: boolean }>;
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length) throw new DeckReleaseError(400, "invalid", `file ${missing.join(", ")} does not exist`, { missing });
    for (const r of rows) {
      if (Number(r.uploaded_by) !== actor) throw new DeckReleaseError(403, "forbidden", `file ${r.id} (${r.name}) was uploaded by someone else`);
      if (r.used) throw new DeckReleaseError(409, "conflict", `file ${r.id} (${r.name}) is already in a release`);
    }
    const files = this.files;
    const described = await Promise.all(
      ids.map(async (id) => {
        const r = byId.get(id)!;
        if (!isMetadata(r.name)) return { name: r.name };
        if (Number(r.size) > MAX_METADATA_BYTES) throw new DeckReleaseError(400, "invalid", `${r.name} is larger than ${MAX_METADATA_BYTES} bytes`);
        return { name: r.name, metadata: (await buffer(await files.storage(r.storage).read(r.key))).toString("utf8") };
      }),
    );
    let checked;
    try {
      checked = checkRelease({ ...(input.version !== undefined ? { version: input.version } : {}), files: described });
    } catch (e) {
      if (e instanceof ReleaseInputError) throw new DeckReleaseError(400, "invalid", e.message, e.details);
      throw e;
    }
    const infoByName = new Map(checked.files.map((f) => [f.name, f]));
    const { releaseId, pruned, removed } = await inTransaction(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
      if ((await c.query("SELECT 1 FROM deck_releases WHERE version = $1", [checked.version])).rowCount)
        throw new DeckReleaseError(409, "conflict", `release ${checked.version} already exists`);
      const releaseId = Number(
        (await c.query("INSERT INTO deck_releases (version, notes, created_by) VALUES ($1, $2, $3) RETURNING id", [checked.version, input.notes ?? "", actor])).rows[0].id,
      );
      for (const id of ids) {
        const r = byId.get(id)!;
        const info = infoByName.get(r.name)!;
        await c.query("INSERT INTO deck_release_files (release_id, name, file_id, platform, arch, kind) VALUES ($1, $2, $3, $4, $5, $6)", [releaseId, r.name, id, info.platform, info.arch, info.kind]);
      }
      const events: NewEvent[] = [
        {
          entityType: "_deck",
          entityId: releaseId,
          op: "create",
          projectId: null,
          changes: { version: [null, checked.version], files: [null, checked.files.map((f) => f.name).sort()], ...(input.notes ? { notes: [null, input.notes] } : {}) },
        },
      ];
      if (input.channel !== undefined) events.push(...(await this.point(c, actor, input.channel, releaseId, checked.version, input.mandatory === true)));
      const prunedNow = await this.prune(c);
      events.push(...prunedNow.events);
      const { last } = await appendEvents(c, actor, events);
      await notifyEvents(c, last);
      return { releaseId, pruned: prunedNow.versions, removed: prunedNow.objects };
    });
    await this.removeObjects(removed);
    const release = (await this.releases(releaseId))[0]!;
    return { release, published: input.channel ?? null, pruned };
  }

  /** Points a channel at a release: publishing a new one, or rolling back to an older one. */
  async publish(
    actor: number,
    channel: string,
    version: string,
    mandatory = false,
  ): Promise<{ channel: string; version: string; previous: string | null; requiredVersion: string | null; pruned: string[] }> {
    if (!CHANNEL_RE.test(channel)) throw new DeckReleaseError(400, "invalid", `"${channel}" is not a channel name`);
    const { previous, removed, pruned, required } = await inTransaction(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
      const release = (await c.query("SELECT id FROM deck_releases WHERE version = $1", [version])).rows[0];
      if (!release) throw new DeckReleaseError(404, "not_found", `release ${version} does not exist`);
      const row = (await c.query("SELECT r.version, ch.required_version FROM deck_channels ch JOIN deck_releases r ON r.id = ch.release_id WHERE ch.name = $1", [channel])).rows[0];
      const before = (row?.version ?? null) as string | null;
      const events = await this.point(c, actor, channel, Number(release.id), version, mandatory);
      const required = nextRequired(row?.required_version ?? null, version, mandatory);
      if (!events.length) return { previous: before, removed: [], pruned: [], required };
      const prunedNow = await this.prune(c);
      const { last } = await appendEvents(c, actor, [...events, ...prunedNow.events]);
      await notifyEvents(c, last);
      return { previous: before, removed: prunedNow.objects, pruned: prunedNow.versions, required };
    });
    await this.removeObjects(removed);
    return { channel, version, previous, requiredVersion: required, pruned };
  }

  /**
   * Moves the channel pointer and the version it requires (a mandatory release requires itself; ADR-0056); the journal
   * event, or none when nothing changes.
   */
  private async point(c: pg.ClientBase, actor: number, channel: string, releaseId: number, version: string, mandatory = false): Promise<NewEvent[]> {
    const before = (
      await c.query("SELECT ch.release_id, ch.required_version, r.version FROM deck_channels ch JOIN deck_releases r ON r.id = ch.release_id WHERE ch.name = $1 FOR UPDATE OF ch", [channel])
    ).rows[0];
    const requiredBefore = (before?.required_version ?? null) as string | null;
    const required = nextRequired(requiredBefore, version, mandatory);
    if (before && Number(before.release_id) === releaseId && requiredBefore === required) return [];
    await c.query(
      `INSERT INTO deck_channels (name, release_id, updated_by, required_version) VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET release_id = EXCLUDED.release_id, updated_by = EXCLUDED.updated_by, required_version = EXCLUDED.required_version, updated_at = now()`,
      [channel, releaseId, actor, required],
    );
    return [
      {
        entityType: "_deck",
        entityId: releaseId,
        op: "update",
        projectId: null,
        changes: { channel: [channel, channel], version: [before?.version ?? null, version], ...(requiredBefore !== required ? { required: [requiredBefore, required] } : {}) },
      },
    ];
  }

  /**
   * Keeps the newest `deck.keepReleases` releases and every release a channel serves; deletes the others with their
   * file rows. The stored objects are returned, to be removed after the commit.
   */
  private async prune(c: pg.ClientBase): Promise<{ events: NewEvent[]; versions: string[]; objects: Array<{ storage: string; key: string }> }> {
    const keep = (await loadSettings(c))["deck.keepReleases"];
    const old = (
      await c.query(
        `SELECT r.id, r.version FROM deck_releases r
          WHERE NOT EXISTS (SELECT 1 FROM deck_channels ch WHERE ch.release_id = r.id)
            AND r.id NOT IN (SELECT id FROM deck_releases ORDER BY created_at DESC, id DESC LIMIT $1)
          ORDER BY r.id`,
        [keep],
      )
    ).rows as Array<{ id: string; version: string }>;
    const events: NewEvent[] = [];
    const objects: Array<{ storage: string; key: string }> = [];
    for (const r of old) {
      const files = (await c.query("SELECT d.name, d.file_id, f.storage, f.key, f.original_deleted_at FROM deck_release_files d JOIN files f ON f.id = d.file_id WHERE d.release_id = $1", [r.id])).rows;
      const fileIds = files.map((f) => f.file_id);
      const renditions = (await c.query("SELECT r.key, f.storage FROM renditions r JOIN files f ON f.id = r.file_id WHERE r.file_id = ANY($1::bigint[])", [fileIds])).rows;
      for (const f of files) if (!f.original_deleted_at) objects.push({ storage: f.storage, key: f.key });
      for (const x of renditions) objects.push({ storage: x.storage, key: x.key });
      await c.query("DELETE FROM deck_releases WHERE id = $1", [r.id]);
      await c.query("DELETE FROM files WHERE id = ANY($1::bigint[])", [fileIds]);
      events.push({ entityType: "_deck", entityId: Number(r.id), op: "delete", projectId: null, changes: { version: [r.version, null], files: [files.map((f) => f.name).sort(), null] } });
    }
    return { events, versions: old.map((r) => r.version), objects };
  }

  /** Removes stored objects after the rows are gone; a failure leaves a stray object, never a link to a missing one. */
  private async removeObjects(objects: Array<{ storage: string; key: string }>): Promise<void> {
    if (!this.files) return;
    for (const o of objects) {
      try {
        await this.files.storage(o.storage).remove(o.key);
      } catch {
        // A stray object costs space only.
      }
    }
  }

  private async releases(id?: number): Promise<ReleaseView[]> {
    const r = await this.pool.query(
      `SELECT r.id, r.version, r.notes, r.created_at, u.id AS user_id, u.name AS user_name,
              coalesce((SELECT array_agg(ch.name ORDER BY ch.name) FROM deck_channels ch WHERE ch.release_id = r.id), '{}') AS channels,
              coalesce((SELECT json_agg(json_build_object('name', d.name, 'platform', d.platform, 'arch', d.arch, 'kind', d.kind, 'size', f.size, 'sha256', f.sha256, 'fileId', f.id) ORDER BY d.platform, d.kind, d.name)
                          FROM deck_release_files d JOIN files f ON f.id = d.file_id WHERE d.release_id = r.id), '[]') AS files
         FROM deck_releases r LEFT JOIN users u ON u.id = r.created_by
        WHERE ($1::bigint IS NULL OR r.id = $1)
        ORDER BY r.created_at DESC, r.id DESC`,
      [id ?? null],
    );
    return r.rows.map((x) => ({
      id: Number(x.id),
      version: x.version,
      notes: x.notes,
      createdAt: new Date(x.created_at).toISOString(),
      createdBy: x.user_id ? { id: Number(x.user_id), name: x.user_name } : null,
      channels: x.channels,
      files: (x.files as ReleaseFileView[]).map((f) => ({ ...f, size: Number(f.size), fileId: Number(f.fileId) })),
    }));
  }

  private async channels(): Promise<ChannelView[]> {
    const r = await this.pool.query(
      `SELECT ch.name, r.version, ch.required_version, ch.updated_at, u.id AS user_id, u.name AS user_name
         FROM deck_channels ch JOIN deck_releases r ON r.id = ch.release_id LEFT JOIN users u ON u.id = ch.updated_by
        ORDER BY ch.name`,
    );
    return r.rows.map((x) => ({ name: x.name, version: x.version, requiredVersion: x.required_version ?? null, updatedAt: new Date(x.updated_at).toISOString(), updatedBy: x.user_id ? { id: Number(x.user_id), name: x.user_name } : null }));
  }
}
