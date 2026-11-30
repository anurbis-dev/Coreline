// A small HTTP client for storage adapters: streams request and response bodies with exact lengths, which object
// storages need for large uploads (fetch would send chunked bodies).

import http from "node:http";
import https from "node:https";
import { Transform, type Readable } from "node:stream";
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

/**
 * The body of a ranged GET as exactly bytes [start, end]: a server that ignored Range (200, the whole object) is cut
 * down here, so a caller never reads the wrong bytes or the whole object into memory (ADR-0040).
 */
export function rangeBody(res: HttpResponse, range: { start: number; end: number } | undefined): Readable {
  if (!range || res.status === 206) return res.body;
  let skip = range.start;
  let left = range.end - range.start + 1;
  const cut = new Transform({
    transform(chunk: Buffer, _enc, done) {
      if (left <= 0) return done();
      let c = chunk;
      if (skip > 0) {
        const n = Math.min(skip, c.length);
        skip -= n;
        c = c.subarray(n);
      }
      if (c.length > left) c = c.subarray(0, left);
      left -= c.length;
      done(null, c.length ? c : undefined);
      // Got the range: stop downloading the rest of the object.
      if (left <= 0) {
        res.body.unpipe(cut);
        res.body.destroy();
        cut.end();
      }
    },
    flush(done) {
      done(left > 0 ? new StorageError("the storage answered fewer bytes than the range asked for", 502) : null);
    },
  });
  res.body.on("error", (e) => cut.destroy(e));
  return res.body.pipe(cut);
}
