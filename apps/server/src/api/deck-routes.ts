// The signed-in user's Coreline Decks and commands to them (ADR-0050). A command reaches only the requesting user's
// own Decks, and only after the user's permissions show them the task it names.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Authenticated } from "../auth/auth.ts";
import type { Access } from "../auth/permissions.ts";
import { visibleRecord } from "../pipeline/pipeline.ts";
import { DECK_COMMANDS, DeckError, type DeckCommandKind, type DeckRouter } from "../realtime/decks.ts";

interface Context {
  pool: pg.Pool;
  decks: DeckRouter;
  signedIn(req: FastifyRequest): Authenticated;
  accessOf(req: FastifyRequest): Promise<Access>;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const TASK = { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: KEY, id: { type: "integer", minimum: 1 } } } as const;
const ID = { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" } as const;

const COMMAND_BODY = {
  type: "object",
  required: ["kind", "args"],
  additionalProperties: false,
  properties: {
    id: ID,
    device: ID,
    kind: { enum: [...DECK_COMMANDS] },
    // `task` is the task to work on; `entity` any other record of a project as the launch context (ADR-0052).
    args: {
      type: "object",
      additionalProperties: false,
      properties: { task: TASK, entity: TASK, program: KEY, version: { type: "string", minLength: 1, maxLength: 64 } },
    },
  },
} as const;

export function registerDeckRoutes(api: FastifyInstance, ctx: Context): void {
  api.get("/me/decks", async (req) => ({ decks: ctx.decks.list(ctx.signedIn(req).user.id) }));

  api.post("/me/decks/commands", { schema: { body: COMMAND_BODY } }, async (req) => {
    const user = ctx.signedIn(req).user;
    const b = req.body as { id?: string; device?: string; kind: DeckCommandKind; args: { task?: { type: string; id: number }; entity?: { type: string; id: number }; program?: string; version?: string } };
    if (b.kind === "set_context" && (b.args.program !== undefined || b.args.version !== undefined || b.args.entity !== undefined)) {
      throw new DeckError(400, "invalid", "set_context takes only task");
    }
    const target = b.args.task ?? b.args.entity;
    if (!target || (b.args.task && b.args.entity)) throw new DeckError(400, "invalid", "give task or entity (launch only), not both");
    // Rule 3: a record the user cannot see is 404, as on every read, and nothing reaches the workstation.
    await visibleRecord(ctx.pool, await ctx.accessOf(req), target.type, target.id);
    return ctx.decks.send(user.id, { ...(b.id ? { id: b.id } : {}), ...(b.device ? { device: b.device } : {}), kind: b.kind, args: b.args });
  });
}
