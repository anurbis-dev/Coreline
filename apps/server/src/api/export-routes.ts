// CSV export of a view or a selection (ADR-0084): streamed as the client reads, as the reader sees the records.

import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { exportCsv, MAX_EXPORT_COLUMNS, type ExportInput } from "../data/export.ts";
import type { PictureSource } from "../data/columns.ts";
import { QueryError, SORTABLE, type SortKey } from "../data/query.ts";
import { viewRead } from "../data/views.ts";
import { validateFilter, type ResolvedCondition } from "@coreline/shared";
import { MAX_VIEW_IDS } from "../data/query.ts";

/** Exports streaming at once in this process; each holds a database connection for its cursor. */
export const MAX_CONCURRENT_EXPORTS = 2;
/** Exports one person may stream at once, so one reader cannot take every slot. */
export const MAX_EXPORTS_PER_USER = 1;
/** A client that reads nothing for this long loses its export (the cursor and the slot are given back). */
export const EXPORT_IDLE_MS = 60_000;
/** No export streams longer than this, however steadily it is read. */
export const EXPORT_MAX_MS = 15 * 60_000;

export class ExportBusyError extends Error {}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const TIME_ZONE = { type: "string", maxLength: 64, pattern: "^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$" } as const;

export function registerExportRoutes(
  api: FastifyInstance,
  deps: { pool: pg.Pool; accessOf: (req: FastifyRequest) => Promise<Access>; schema: () => Promise<LoadedSchema>; files?: PictureSource; idleMs?: number; maxMs?: number },
): void {
  let running = 0;
  const perUser = new Map<number, number>();
  const idleMs = deps.idleMs ?? EXPORT_IDLE_MS;
  const maxMs = deps.maxMs ?? EXPORT_MAX_MS;
  api.post(
    "/export/csv",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            type: KEY,
            filter: { type: "object" },
            // Group levels first, then the sort (a grouped grid flattened), so up to 3 + 5 keys.
            sort: {
              type: "array",
              maxItems: 8,
              items: { type: "object", required: ["field"], additionalProperties: false, properties: { field: { type: "string" }, dir: { enum: ["asc", "desc"] } } },
            },
            columns: { type: "array", minItems: 1, maxItems: MAX_EXPORT_COLUMNS, items: { type: "string", minLength: 1, maxLength: 300 } },
            ids: { type: "array", minItems: 1, maxItems: MAX_VIEW_IDS, items: { type: "integer", minimum: 1 } },
            // A saved view (ADR-0021) instead of type, filter, sort and columns: its rows and columns as the reader may see them.
            view: { type: "integer", minimum: 1 },
            project: { type: "integer", minimum: 1 },
            timeZone: TIME_ZONE,
            bom: { type: "boolean" },
            separator: { enum: [",", ";", "\t"] },
          },
        },
      },
    },
    async (req, reply) => {
      const b = req.body as Partial<ExportInput> & { view?: number; project?: number };
      const access = await deps.accessOf(req);
      const schema = await deps.schema();
      let input: ExportInput;
      if (b.view !== undefined) {
        if (b.type !== undefined || b.filter !== undefined || b.sort !== undefined) throw new QueryError("give a view, or type, filter and sort, not both");
        const read = await viewRead(deps.pool, access, b.view, b.project ?? null, MAX_EXPORT_COLUMNS);
        // A grouped view comes out flat: its groups lead the sort, so each group's rows stay together where SQL can sort them.
        const sortable = (field: string) => {
          const v = validateFilter({ field, op: "is_null" }, access.schema.schema, read.view.entityType);
          return v.ok && SORTABLE.has((v.filter as ResolvedCondition).field.type);
        };
        const groups: SortKey[] = read.groupBy.filter((g) => sortable(g.field)).map((g) => ({ field: g.field, dir: g.dir }));
        const sort = [...groups, ...read.sort.filter((s) => !groups.some((g) => g.field === s.field))];
        input = { type: read.view.entityType, filter: read.filter ?? undefined, sort, columns: b.columns ?? read.columns.map((c) => c.key) };
      } else {
        if (!b.type) throw new QueryError("give a type, or a view");
        // Without columns: every field the reader may see, in the type's order.
        const columns = b.columns ?? [...(access.schema.types.get(b.type)?.fields.keys() ?? [])];
        input = { type: b.type, filter: b.filter, sort: b.sort ?? [], columns };
      }
      if (b.ids) input.ids = b.ids;
      if (b.timeZone) input.timeZone = b.timeZone;
      if (b.bom !== undefined) input.bom = b.bom;
      if (b.separator) input.separator = b.separator;

      const user = access.user.id;
      if ((perUser.get(user) ?? 0) >= MAX_EXPORTS_PER_USER) throw new ExportBusyError("your other export is still running; wait for it to finish");
      if (running >= MAX_CONCURRENT_EXPORTS) throw new ExportBusyError("other exports are running; try again in a moment");
      running++;
      perUser.set(user, (perUser.get(user) ?? 0) + 1);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        running--;
        const n = (perUser.get(user) ?? 1) - 1;
        if (n > 0) perUser.set(user, n);
        else perUser.delete(user);
      };
      let exp: Awaited<ReturnType<typeof exportCsv>>;
      try {
        exp = await exportCsv(deps.pool, schema, access, input, deps.files);
      } catch (e) {
        finish();
        throw e;
      }
      // The client may have gone while the export was prepared: its close event is past, so give the cursor back now.
      if (reply.raw.destroyed || req.raw.socket?.destroyed) {
        await exp.abort();
        finish();
        return reply;
      }
      const stream = Readable.from(exp.chunks, { objectMode: false });
      const started = performance.now();
      // A client that stops reading, or a download that never ends, would hold a slot and a snapshot: both end it.
      let lastRows = -1;
      let lastMove = started;
      const watch = setInterval(
        () => {
          const now = performance.now();
          const rows = exp.progress().rows;
          if (rows !== lastRows) {
            lastRows = rows;
            lastMove = now;
          }
          if (now - lastMove > idleMs || now - started > maxMs) stream.destroy(new Error(now - started > maxMs ? "export took too long" : "client stopped reading"));
        },
        Math.min(5000, Math.max(20, idleMs / 4)),
      );
      watch.unref();
      stream.on("close", () => {
        clearInterval(watch);
        // A stream destroyed before its first read never ran the generator: its cursor is released here.
        void exp.abort().finally(finish);
        // An export is a read: no journal event (ADR-0084), but a log line says who took what, for operations.
        const p = exp.progress();
        req.log.info(
          {
            export: {
              user,
              type: input.type,
              rows: p.rows,
              columns: exp.columns,
              complete: p.complete,
              view: b.view ?? null,
              selection: input.ids?.length ?? null,
              ms: Math.round(performance.now() - started),
            },
          },
          "csv export",
        );
      });
      reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) stream.destroy();
      });
      return reply
        .header("content-type", `text/csv; charset=utf-8`)
        .header("content-disposition", `attachment; filename="${exp.fileName.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(exp.fileName)}`)
        .header("cache-control", "no-store")
        .send(stream);
    },
  );
}
