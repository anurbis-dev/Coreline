// S3-compatible object storage (ADR-0024): Cloudflare R2, Backblaze B2, Wasabi, MinIO, AWS S3. Requests are signed
// with AWS Signature Version 4 by hand (node:crypto), so no SDK is needed. Payloads are sent unsigned
// (UNSIGNED-PAYLOAD, over HTTPS) so large files stream without being read twice.

import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { drain, expectStatus, rangeBody, request } from "./http.ts";
import { checkKey, StorageError, type StorageAdapter } from "./storage.ts";

export interface S3Config {
  /** Storage name in the database ("s3" by default). */
  name?: string;
  /** For example https://<account>.r2.cloudflarestorage.com or https://s3.eu-central-1.amazonaws.com. */
  endpoint: string;
  /** "auto" for R2. */
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Prepended to every key, for sharing a bucket ("coreline/"). */
  prefix?: string;
  /** Bucket in the path (default) or in the host name (some providers require it). */
  pathStyle?: boolean;
  /** Objects larger than this are uploaded in parts. */
  multipartThreshold?: number;
  partSize?: number;
}

const EMPTY_HASH = createHash("sha256").update("").digest("hex");
const UNSIGNED = "UNSIGNED-PAYLOAD";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding as SigV4 expects; `/` kept in paths. */
export function uriEncode(value: string, keepSlash = false): string {
  return [...Buffer.from(value, "utf8")]
    .map((b) => {
      const c = String.fromCharCode(b);
      if (/[A-Za-z0-9\-._~]/.test(c) || (keepSlash && c === "/")) return c;
      return `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

export interface SignInput {
  method: string;
  url: URL;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  service?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** YYYYMMDDTHHMMSSZ */
  amzDate: string;
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

function signingKey(secret: string, date: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), "aws4_request");
}

/** Signs a request with headers (Authorization header value). Header names must be lower case. */
export function signRequest(input: SignInput): string {
  const service = input.service ?? "s3";
  const date = input.amzDate.slice(0, 8);
  const names = Object.keys(input.headers).map((h) => h.toLowerCase()).sort();
  const canonicalHeaders = names.map((h) => `${h}:${String(input.headers[h]).trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const canonical = [input.method, uriEncode(decodeURIComponent(input.url.pathname), true), canonicalQuery(input.url), canonicalHeaders, signedHeaders, input.payloadHash].join("\n");
  const scope = `${date}/${input.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, sha256(canonical)].join("\n");
  const signature = hmac(signingKey(input.secretAccessKey, date, input.region, service), toSign).toString("hex");
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/** A presigned GET URL (query string authentication). */
export function presignUrl(input: Omit<SignInput, "headers" | "payloadHash" | "method"> & { expires: number }): URL {
  const service = input.service ?? "s3";
  const date = input.amzDate.slice(0, 8);
  const scope = `${date}/${input.region}/${service}/aws4_request`;
  const url = new URL(input.url);
  url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  url.searchParams.set("X-Amz-Credential", `${input.accessKeyId}/${scope}`);
  url.searchParams.set("X-Amz-Date", input.amzDate);
  url.searchParams.set("X-Amz-Expires", String(input.expires));
  url.searchParams.set("X-Amz-SignedHeaders", "host");
  const canonical = ["GET", uriEncode(decodeURIComponent(url.pathname), true), canonicalQuery(url), `host:${url.host}\n`, "host", UNSIGNED].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, sha256(canonical)].join("\n");
  url.searchParams.set("X-Amz-Signature", hmac(signingKey(input.secretAccessKey, date, input.region, service), toSign).toString("hex"));
  return url;
}

export const amzDate = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export class S3Storage implements StorageAdapter {
  readonly name: string;
  private readonly config: Required<Omit<S3Config, "name">>;

  constructor(config: S3Config) {
    this.name = config.name ?? "s3";
    const endpoint = config.endpoint.replace(/\/+$/, "");
    if (!/^https?:\/\//.test(endpoint)) throw new StorageError("S3 endpoint must start with https:// (or http:// for a local test server)");
    for (const k of ["region", "bucket", "accessKeyId", "secretAccessKey"] as const) if (!config[k]) throw new StorageError(`S3 ${k} is required`);
    this.config = {
      endpoint,
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      prefix: config.prefix ?? "",
      pathStyle: config.pathStyle ?? true,
      multipartThreshold: config.multipartThreshold ?? 1024 ** 3,
      partSize: config.partSize ?? 256 * 1024 ** 2,
    };
  }

  private url(key: string, query: Record<string, string> = {}): URL {
    checkKey(key);
    const c = this.config;
    const objectPath = uriEncode(c.prefix + key, true);
    const base = new URL(c.endpoint);
    const url = c.pathStyle ? new URL(`${c.endpoint}/${c.bucket}/${objectPath}`) : new URL(`${base.protocol}//${c.bucket}.${base.host}/${objectPath}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    return url;
  }

  private send(method: string, url: URL, extra: Record<string, string> = {}, body?: Readable | Buffer | string, payloadHash = EMPTY_HASH) {
    const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate() };
    for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
    headers.authorization = signRequest({ method, url, headers: { ...headers }, payloadHash, region: this.config.region, accessKeyId: this.config.accessKeyId, secretAccessKey: this.config.secretAccessKey, amzDate: headers["x-amz-date"]! });
    return request(url, { method, headers, ...(body !== undefined ? { body } : {}) });
  }

  async put(key: string, data: Readable, size: number): Promise<void> {
    if (size > this.config.multipartThreshold) return this.putMultipart(key, data, size);
    const res = await this.send("PUT", this.url(key), { "content-length": String(size) }, data, UNSIGNED);
    await expectStatus(res, [200], `S3 PUT ${key}`);
    await drain(res);
  }

  private async putMultipart(key: string, data: Readable, size: number): Promise<void> {
    const created = await this.send("POST", this.url(key, { uploads: "" }));
    await expectStatus(created, [200], `S3 create multipart ${key}`);
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await text(created.body))?.[1];
    if (!uploadId) throw new StorageError(`S3 create multipart ${key}: no upload id`);
    try {
      const parts: string[] = [];
      const source = data[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      let leftover: Buffer | null = null;
      for (let n = 1, sent = 0; sent < size; n++) {
        const length = Math.min(this.config.partSize, size - sent);
        // Each part streams exactly `length` bytes from the source; nothing is buffered beyond one chunk.
        const part = Readable.from(
          (async function* () {
            let left = length;
            while (left > 0) {
              const chunk: Buffer | undefined = leftover ?? (await source.next()).value;
              leftover = null;
              if (!chunk) throw new StorageError(`S3 upload ${key}: the data ended early`);
              if (chunk.length > left) {
                leftover = chunk.subarray(left);
                yield chunk.subarray(0, left);
                left = 0;
              } else {
                left -= chunk.length;
                yield chunk;
              }
            }
          })(),
        );
        const res = await this.send("PUT", this.url(key, { partNumber: String(n), uploadId }), { "content-length": String(length) }, part, UNSIGNED);
        await expectStatus(res, [200], `S3 upload part ${n} of ${key}`);
        const etag = res.headers.etag;
        await drain(res);
        if (!etag) throw new StorageError(`S3 upload part ${n} of ${key}: no ETag`);
        parts.push(`<Part><PartNumber>${n}</PartNumber><ETag>${etag}</ETag></Part>`);
        sent += length;
      }
      const xml = `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`;
      const done = await this.send("POST", this.url(key, { uploadId }), { "content-type": "application/xml", "content-length": String(Buffer.byteLength(xml)) }, xml, createHash("sha256").update(xml).digest("hex"));
      await expectStatus(done, [200], `S3 complete multipart ${key}`);
      // S3 may answer 200 with an error document.
      const body = await text(done.body);
      if (body.includes("<Error>")) throw new StorageError(`S3 complete multipart ${key}: ${body.slice(0, 300)}`);
    } catch (e) {
      const abort = await this.send("DELETE", this.url(key, { uploadId })).catch(() => null);
      if (abort) await drain(abort);
      throw e;
    }
  }

  async read(key: string, range?: { start: number; end: number }): Promise<Readable> {
    const res = await this.send("GET", this.url(key), range ? { range: `bytes=${range.start}-${range.end}` } : {});
    await expectStatus(res, range ? [206, 200] : [200], `S3 GET ${key}`);
    return rangeBody(res, range);
  }

  async stat(key: string): Promise<{ size: number } | null> {
    const res = await this.send("HEAD", this.url(key));
    await drain(res);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new StorageError(`S3 HEAD ${key}: HTTP ${res.status}`, res.status);
    return { size: Number(res.headers["content-length"] ?? 0) };
  }

  async remove(key: string): Promise<void> {
    const res = await this.send("DELETE", this.url(key));
    await expectStatus(res, [200, 204, 404], `S3 DELETE ${key}`);
    await drain(res);
  }

  directOrigin(): string {
    return this.url("x").origin;
  }

  signedUrl(key: string, expiresInSeconds: number, options: { mime: string; filename: string }): string {
    const url = this.url(key, {
      "response-content-type": options.mime,
      "response-content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(options.filename)}`,
    });
    const c = this.config;
    return presignUrl({ url, region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, amzDate: amzDate(), expires: Math.max(1, Math.min(604800, Math.floor(expiresInSeconds))) }).toString();
  }
}
