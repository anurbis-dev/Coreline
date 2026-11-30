// Google Drive storage (ADR-0024). Files live in one folder of the studio's Drive, named by their storage key.
// Access uses an OAuth client with a refresh token (a personal or Workspace account: service accounts have no
// Drive storage of their own) and the drive.file scope: the app sees only the folder and files it created
// (`coreline storage gdrive-auth` creates the folder). Drive has no paths, so keys are looked up by name and the
// ids are cached.

import type { Readable } from "node:stream";
import { json } from "node:stream/consumers";
import { drain, expectStatus, rangeBody, request } from "./http.ts";
import { checkKey, StorageError, type StorageAdapter } from "./storage.ts";

export interface DriveConfig {
  name?: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The folder that holds Coreline's files (its id from the folder's URL). */
  folderId: string;
  /** Test servers only. */
  apiBase?: string;
  tokenUrl?: string;
}

const MAX_IDS = 50_000;

export class DriveStorage implements StorageAdapter {
  readonly name: string;
  private readonly config: Required<Omit<DriveConfig, "name">>;
  private token: { value: string; expires: number } | null = null;
  private refreshing: Promise<string> | null = null;
  private readonly ids = new Map<string, string>();

  constructor(config: DriveConfig) {
    this.name = config.name ?? "gdrive";
    for (const k of ["clientId", "clientSecret", "refreshToken", "folderId"] as const) if (!config[k]) throw new StorageError(`Google Drive ${k} is required`);
    if (!/^[A-Za-z0-9_-]+$/.test(config.folderId)) throw new StorageError("Google Drive folderId looks wrong (copy the id from the folder's URL)");
    this.config = { apiBase: "https://www.googleapis.com", tokenUrl: "https://oauth2.googleapis.com/token", ...config };
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    this.refreshing ??= (async () => {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        refresh_token: this.config.refreshToken,
      }).toString();
      const res = await request(new URL(this.config.tokenUrl), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) },
        body,
      });
      await expectStatus(res, [200], "Google token refresh");
      const t = (await json(res.body)) as { access_token?: string; expires_in?: number };
      if (!t.access_token) throw new StorageError("Google token refresh: no access token");
      this.token = { value: t.access_token, expires: Date.now() + (t.expires_in ?? 3600) * 1000 };
      return t.access_token;
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async call(method: string, path: string, options: { query?: Record<string, string>; headers?: Record<string, string>; body?: Readable | string } = {}) {
    const url = new URL(path, this.config.apiBase);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
    const send = async () =>
      request(url, { method, headers: { authorization: `Bearer ${await this.accessToken()}`, ...options.headers }, ...(options.body !== undefined ? { body: options.body } : {}) });
    let res = await send();
    // An access token revoked early: refresh once (only for requests without a stream body, which cannot be resent).
    if (res.status === 401 && typeof options.body !== "object") {
      await drain(res);
      this.token = null;
      res = await send();
    }
    return res;
  }

  /** The Drive file of a key, or null. */
  private async find(key: string): Promise<{ id: string; size: number } | null> {
    checkKey(key);
    const q = `name = '${key}' and '${this.config.folderId}' in parents and trashed = false`;
    const res = await this.call("GET", "/drive/v3/files", { query: { q, fields: "files(id,size)", spaces: "drive", pageSize: "2", supportsAllDrives: "true", includeItemsFromAllDrives: "true" } });
    await expectStatus(res, [200], `Google Drive find ${key}`);
    const files = ((await json(res.body)) as { files?: Array<{ id: string; size?: string }> }).files ?? [];
    const f = files[0];
    if (!f) {
      this.ids.delete(key);
      return null;
    }
    this.remember(key, f.id);
    return { id: f.id, size: Number(f.size ?? 0) };
  }

  private remember(key: string, id: string): void {
    if (this.ids.size >= MAX_IDS) this.ids.clear();
    this.ids.set(key, id);
  }

  private async idOf(key: string): Promise<string | null> {
    checkKey(key);
    return this.ids.get(key) ?? (await this.find(key))?.id ?? null;
  }

  async put(key: string, data: Readable, size: number): Promise<void> {
    const existing = await this.idOf(key);
    // A resumable session takes the whole body in one request, of any size.
    const metadata = JSON.stringify(existing ? {} : { name: key, parents: [this.config.folderId] });
    const start = await this.call(existing ? "PATCH" : "POST", existing ? `/upload/drive/v3/files/${existing}` : "/upload/drive/v3/files", {
      query: { uploadType: "resumable", supportsAllDrives: "true", fields: "id" },
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "content-length": String(Buffer.byteLength(metadata)),
        "x-upload-content-type": "application/octet-stream",
        "x-upload-content-length": String(size),
      },
      body: metadata,
    });
    await expectStatus(start, [200], `Google Drive start upload ${key}`);
    await drain(start);
    const session = start.headers.location;
    if (!session) throw new StorageError(`Google Drive start upload ${key}: no session URL`);
    const res = await request(new URL(session), { method: "PUT", headers: { "content-length": String(size), "content-type": "application/octet-stream" }, body: data });
    await expectStatus(res, [200, 201], `Google Drive upload ${key}`);
    const created = (await json(res.body)) as { id?: string };
    if (created.id) this.remember(key, created.id);
  }

  async read(key: string, range?: { start: number; end: number }): Promise<Readable> {
    const id = await this.idOf(key);
    if (!id) throw new StorageError(`Google Drive: ${key} does not exist`, 404);
    const res = await this.call("GET", `/drive/v3/files/${id}`, { query: { alt: "media", supportsAllDrives: "true" }, headers: range ? { range: `bytes=${range.start}-${range.end}` } : {} });
    if (res.status === 404) this.ids.delete(key);
    await expectStatus(res, range ? [206, 200] : [200], `Google Drive read ${key}`);
    return rangeBody(res, range);
  }

  async stat(key: string): Promise<{ size: number } | null> {
    const f = await this.find(key);
    return f ? { size: f.size } : null;
  }

  async remove(key: string): Promise<void> {
    const id = await this.idOf(key);
    if (!id) return;
    const res = await this.call("DELETE", `/drive/v3/files/${id}`, { query: { supportsAllDrives: "true" } });
    this.ids.delete(key);
    await expectStatus(res, [200, 204, 404], `Google Drive delete ${key}`);
    await drain(res);
  }
}
