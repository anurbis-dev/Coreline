// The one place that opens connections to webhook URLs (ADR-0091 "Network safety"): deliveries and test sends.
// The host is resolved here, every resolved address is checked, and the socket connects to the address that was
// checked (a custom `lookup`), so DNS rebinding between check and connect cannot reach an internal host. TLS still
// verifies the certificate against the host name. Redirects are never followed.

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { hostOf, isPrivateAddress, MAX_URL_LENGTH, type AllowList } from "./net.ts";

export const LIMITS = {
  connectMs: 5_000,
  totalMs: 10_000,
  /** Response bytes read; the rest is discarded. */
  responseBytes: 16 * 1024,
  /** Response bytes kept in the delivery log. */
  logBytes: 2 * 1024,
  requestBytes: 256 * 1024,
} as const;

export interface SendResult {
  /** Milliseconds from the start of the request to the end of the read (or the failure). */
  ms: number;
  status?: number;
  /** The first LIMITS.logBytes of the response body. */
  body?: string;
  /** Seconds the receiver asked to wait (Retry-After on 429 / 503). */
  retryAfter?: number;
  /** Why no answer came: refused_address, dns, connect_timeout, timeout, tls, connection, bad_url, too_large. */
  error?: string;
  /** The error in words, for the log. */
  detail?: string;
}

/** Thrown by the lookup when a resolved address may not be reached. */
class RefusedAddress extends Error {
  readonly code = "ECORELINE_REFUSED";
}

/** Whether a resolved address may be reached: public, or allowlisted by the operator (by host name or range). */
export function addressAllowed(host: string, address: string, allow: AllowList): boolean {
  return allow.host(host) || allow.address(address) || !isPrivateAddress(address);
}

/**
 * A `lookup` that resolves every address of the host, refuses the connection if any of them may not be reached (a
 * name with one public and one private address must not be a way in), and hands the socket only checked addresses.
 */
export function guardedLookup(allow: AllowList, resolve: typeof dnsLookup = dnsLookup): LookupFunction {
  return ((hostname: string, options: { all?: boolean; family?: number }, callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
    const host = hostname.replace(/\.$/, "").toLowerCase();
    resolve(hostname, { all: true, ...(options?.family ? { family: options.family } : {}) }, (err, addresses) => {
      if (err) return callback(err, "");
      const list = addresses as LookupAddress[];
      if (!list.length) return callback(Object.assign(new Error(`no address for ${host}`), { code: "ENOTFOUND" }), "");
      const bad = list.find((a) => !addressAllowed(host, a.address, allow));
      if (bad) return callback(new RefusedAddress(`${host} resolves to ${bad.address}, a private or local address the operator has not allowlisted`), "");
      if (options?.all) return callback(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  }) as unknown as LookupFunction;
}

export interface SendOptions {
  allow: AllowList;
  /** For tests: a resolver in place of the system's. */
  resolve?: typeof dnsLookup;
  limits?: Partial<Record<keyof typeof LIMITS, number>>;
}

const errorCode = (e: NodeJS.ErrnoException): string => {
  if (e instanceof RefusedAddress || e.code === "ECORELINE_REFUSED") return "refused_address";
  if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN" || e.code === "ENODATA") return "dns";
  if (e.code?.startsWith("ERR_TLS") || e.code?.includes("CERT") || e.code === "EPROTO" || /certificate|SSL|TLS/i.test(e.message)) return "tls";
  return "connection";
};

/** Seconds from a Retry-After header (seconds or an HTTP date), or undefined. */
export function retryAfterSeconds(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.round((at - now) / 1000));
}

/**
 * POSTs a body to a hook URL under the network rules and limits, and answers what happened. Never throws: every
 * failure is a result with an error code, so the caller logs it like an answer.
 */
export function postJson(urlText: string, body: string, headers: Record<string, string>, opts: SendOptions): Promise<SendResult> {
  const limits = { ...LIMITS, ...opts.limits };
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const fail = (error: string, detail: string): SendResult => ({ ms: ms(), error, detail });
  let url: URL;
  try {
    if (urlText.length > MAX_URL_LENGTH) throw new Error("too long");
    url = new URL(urlText);
  } catch {
    return Promise.resolve(fail("bad_url", "the URL cannot be read"));
  }
  const host = hostOf(url);
  const allowedByName = opts.allow.host(host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (allowedByName || (isIP(host) && opts.allow.address(host))))) {
    return Promise.resolve(fail("bad_url", "only https://, or http:// to a target the operator allowlisted"));
  }
  if (url.username || url.password) return Promise.resolve(fail("bad_url", "the URL carries credentials"));
  // A literal address is never looked up: checked here.
  if (isIP(host) && !addressAllowed(host, host, opts.allow)) return Promise.resolve(fail("refused_address", `${host} is a private or local address the operator has not allowlisted`));
  if (Buffer.byteLength(body) > limits.requestBytes) return Promise.resolve(fail("too_large", `the body is over ${limits.requestBytes} bytes`));

  return new Promise<SendResult>((resolve) => {
    let done = false;
    const finish = (r: SendResult) => {
      if (done) return;
      done = true;
      clearTimeout(total);
      clearTimeout(connect);
      resolve(r);
    };
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(url, {
      method: "POST",
      // A fresh connection per request: no pooled socket outlives the address check that opened it.
      agent: false,
      lookup: guardedLookup(opts.allow, opts.resolve),
      headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
    });
    const total = setTimeout(() => {
      finish(fail("timeout", `no full answer within ${limits.totalMs / 1000} s`));
      req.destroy();
    }, limits.totalMs);
    const connect = setTimeout(() => {
      finish(fail("connect_timeout", `no connection within ${limits.connectMs / 1000} s`));
      req.destroy();
    }, limits.connectMs);
    req.on("socket", (socket) => {
      const connected = () => clearTimeout(connect);
      if (url.protocol === "https:") socket.once("secureConnect", connected);
      else socket.once("connect", connected);
    });
    req.on("error", (e: NodeJS.ErrnoException) => finish(fail(errorCode(e), e.message)));
    req.on("response", (res) => {
      clearTimeout(connect);
      const chunks: Buffer[] = [];
      let size = 0;
      const end = () => {
        const text = Buffer.concat(chunks).subarray(0, limits.logBytes).toString("utf8");
        const status = res.statusCode ?? 0;
        const retryAfter = status === 429 || status === 503 ? retryAfterSeconds(res.headers["retry-after"] as string | undefined) : undefined;
        finish({ ms: ms(), status, body: text, ...(retryAfter !== undefined ? { retryAfter } : {}) });
      };
      res.on("data", (chunk: Buffer) => {
        if (size >= limits.responseBytes) return;
        chunks.push(chunk);
        size += chunk.length;
        // Enough read: the rest is discarded and the connection closed.
        if (size >= limits.responseBytes) {
          end();
          res.destroy();
        }
      });
      res.on("end", end);
      res.on("error", end);
    });
    req.end(body);
  });
}
