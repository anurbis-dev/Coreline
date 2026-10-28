// A small HTTP client for storage adapters: streams request and response bodies with exact lengths, which object
// storages need for large uploads (fetch would send chunked bodies).

import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { StorageError } from "./storage.ts";

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Readable;
}

const TIMEOUT_MS = 120_000;

export function request(
  url: URL,
  options: { method: string; headers?: Record<string, string>; body?: Readable | Buffer | string },
): Promise<HttpResponse> {
  const lib = url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
  if (!lib) return Promise.reject(new StorageError(`unsupported protocol in ${url.origin}`));
  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method: options.method, headers: options.headers, timeout: TIMEOUT_MS }, (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res });
    });
    req.on("timeout", () => req.destroy(new StorageError(`${options.method} ${url.origin}${url.pathname}: no response in ${TIMEOUT_MS / 1000} s`)));
    req.on("error", reject);
    const body = options.body;
    if (body === undefined) req.end();
    else if (typeof body === "string" || Buffer.isBuffer(body)) req.end(body);
    else {
      body.on("error", (e) => req.destroy(e));
      body.pipe(req);
    }
  });
}

/** Throws a StorageError with the start of the response body unless the status is one of `ok`. */
export async function expectStatus(res: HttpResponse, ok: number[], what: string): Promise<void> {
  if (ok.includes(res.status)) return;
  const detail = (await text(res.body).catch(() => "")).slice(0, 500);
  throw new StorageError(`${what}: HTTP ${res.status}${detail ? ` ${detail}` : ""}`, res.status);
}

/** Reads and discards a response body (keeps connections reusable). */
export async function drain(res: HttpResponse): Promise<void> {
  res.body.resume();
  await new Promise<void>((resolve) => {
    if (res.body.readableEnded) resolve();
    else res.body.once("end", resolve).once("error", () => resolve()).once("close", resolve);
  });
}
