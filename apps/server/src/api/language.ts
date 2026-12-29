// The language a request reads schema names in (ADR-0119).

import type { FastifyRequest } from "fastify";
import type { IncomingMessage } from "node:http";
import { readerLanguage, type UiLanguage } from "@coreline/shared";

/** The account's choice, else the request's Accept-Language, else English. */
export function languageOf(req: FastifyRequest): UiLanguage {
  return requestLanguage(req.authenticated?.user.language ?? null, req.raw);
}

/** The same for a raw request (the realtime upgrade), with the account's choice given. */
export function requestLanguage(chosen: UiLanguage | null, req: Pick<IncomingMessage, "headers">): UiLanguage {
  const header = req.headers["accept-language"];
  return readerLanguage(chosen, Array.isArray(header) ? header[0] : header);
}
