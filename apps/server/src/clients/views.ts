// What a client sees (ADR-0098): its home and one shared container, built with the client's own Access. The REST routes
// and the client channel (slice 5) both build their bodies here, so a socket never shows more than a GET would.

import type pg from "pg";
import { PROJECT_TYPE, type LoadedSchema } from "../meta/meta.ts";
import type { Access } from "../auth/permissions.ts";
import { MAX_LIMIT, queryRecords } from "../data/query.ts";
import { computeColumns, MAX_COLUMN_IDS, THUMBNAIL_KEY, type PictureSource } from "../data/columns.ts";
import type { ResolvedSharing } from "./config.ts";
import type { ClientScope } from "./access.ts";

/** How many leading items of a shared container are tried for its cover picture on the client's home. */
const COVER_TRIES = 4;

/** A client's view of the studio at one moment: the schema, the sharing setting, its scope and the Access over it. */
export interface ClientContext {
  schema: LoadedSchema;
  sharing: ResolvedSharing;
  scope: ClientScope;
  access: Access;
}

export class ClientViews {
  private readonly pool: pg.Pool;
  private readonly files: PictureSource | undefined;

  /** `files` signs thumbnail URLs; without it items carry no thumbnail. */
  constructor(pool: pg.Pool, files?: PictureSource) {
    this.pool = pool;
    this.files = files;
  }

  /** Records of one type by id, through the client's Access (hidden fields and records are left out). */
  async read(v: ClientContext, type: string, ids: number[]): Promise<Map<number, Record<string, unknown>>> {
    const out = new Map<number, Record<string, unknown>>();
    if (!ids.length || !v.access.schema.types.has(type)) return out;
    // In pages of MAX_LIMIT: a list holds up to 1,000 items, and a client may have more containers of one type.
    for (let i = 0; i < ids.length; i += MAX_LIMIT) {
      const page = ids.slice(i, i + MAX_LIMIT);
      const res = await queryRecords(this.pool, v.schema, { type, filter: { field: "id", op: "in", value: page }, limit: page.length }, v.access);
      for (const r of res.records) out.set(r.id, r.fields);
    }
    return out;
  }

  /**
   * Thumbnails (ADR-0028) of records of one type through the client's own Access: a source the client may not see is
   * skipped, and the URLs are signed for this response only.
   */
  async thumbnails(v: ClientContext, type: string, ids: number[]): Promise<Map<number, unknown>> {
    const out = new Map<number, unknown>();
    if (!ids.length || !this.files || !v.access.schema.types.has(type)) return out;
    for (let i = 0; i < ids.length; i += MAX_COLUMN_IDS) {
      const values = await computeColumns(this.pool, v.schema, v.access, type, ids.slice(i, i + MAX_COLUMN_IDS), [{ thumbnail: true }], undefined, this.files);
      for (const [id, cols] of values) if (cols[THUMBNAIL_KEY]) out.set(id, cols[THUMBNAIL_KEY]);
    }
    return out;
  }

  /**
   * How the client site names and labels what it shows: per type, its labels, its display field when the client may
   * see it, and the visible non-built-in fields in schema order (key, label, type). Nothing the client cannot read.
   */
  describeTypes(v: ClientContext, types: string[]) {
    return Object.fromEntries(
      types.flatMap((key) => {
        const t = v.access.schema.types.get(key);
        if (!t) return [];
        const fields = [...t.fields].filter(([, f]) => !f.builtin).map(([k, f]) => ({ key: k, label: f.label, type: f.def.type }));
        return [[key, { label: t.label, labelPlural: t.labelPlural, displayField: t.displayField && t.fields.has(t.displayField) ? t.displayField : null, fields }]];
      }),
    );
  }

  /** The client's projects and what is shared in each (GET /api/client/home). */
  async home(v: ClientContext) {
    const projects = await this.read(v, PROJECT_TYPE, v.scope.projects);
    const byType = new Map<string, number[]>();
    for (const c of v.scope.containers) byType.set(c.type, [...(byType.get(c.type) ?? []), c.id]);
    const records = new Map<string, Map<number, Record<string, unknown>>>();
    for (const [type, ids] of byType) records.set(type, await this.read(v, type, ids));
    // A cover per container: the first of its leading items that has a thumbnail.
    const covers = new Map<string, unknown>();
    const leadByType = new Map<string, number[]>();
    for (const c of v.scope.containers) {
      const itemType = v.sharing.containers.get(c.type)?.itemType;
      if (itemType) leadByType.set(itemType, [...(leadByType.get(itemType) ?? []), ...c.items.slice(0, COVER_TRIES)]);
    }
    for (const [itemType, ids] of leadByType) {
      const pics = await this.thumbnails(v, itemType, [...new Set(ids)]);
      for (const c of v.scope.containers) {
        if (v.sharing.containers.get(c.type)?.itemType !== itemType) continue;
        const first = c.items.slice(0, COVER_TRIES).find((i) => pics.has(i));
        if (first !== undefined) covers.set(`${c.type}:${c.id}`, pics.get(first));
      }
    }
    return {
      user: { id: v.access.user.id, name: v.access.user.name, login: v.access.user.login },
      types: this.describeTypes(v, [PROJECT_TYPE, ...byType.keys()]),
      projects: v.scope.projects
        .filter((p) => projects.has(p))
        .map((p) => ({
          id: p,
          fields: projects.get(p),
          shared: v.scope.containers
            .filter((c) => c.projectId === p && records.get(c.type)?.has(c.id))
            .map((c) => ({ type: c.type, id: c.id, fields: records.get(c.type)!.get(c.id), items: c.items.length, sharedAt: c.sharedAt, cover: covers.get(`${c.type}:${c.id}`) ?? null })),
        })),
    };
  }

  /** One shared container and its items in list order; null when it is not shared with the client (or does not exist). */
  async container(v: ClientContext, type: string, id: number) {
    const c = v.scope.containers.find((x) => x.type === type && x.id === id);
    const container = c ? (await this.read(v, type, [id])).get(id) : undefined;
    if (!c || !container) return null;
    const itemType = v.sharing.containers.get(type)!.itemType;
    const items = await this.read(v, itemType, c.items);
    const pics = await this.thumbnails(v, itemType, c.items.filter((i) => items.has(i)));
    const project = (await this.read(v, PROJECT_TYPE, [c.projectId])).get(c.projectId) ?? null;
    return {
      types: this.describeTypes(v, [PROJECT_TYPE, type, itemType]),
      container: { type, id, fields: container, sharedAt: c.sharedAt },
      project: project && { id: c.projectId, fields: project },
      items: c.items.filter((i) => items.has(i)).map((i) => ({ type: itemType, id: i, fields: items.get(i), thumbnail: pics.get(i) ?? null })),
    };
  }
}

/** The journal's head: a client view read after it reflects every event up to it (the `since` of the client channel). */
export async function journalHead(db: pg.Pool | pg.ClientBase): Promise<number> {
  return Number((await db.query("SELECT seq FROM journal_counter")).rows[0].seq);
}
