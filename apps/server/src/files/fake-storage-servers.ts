// In-memory S3 and Google Drive servers for tests (ADR-0024). They check what the real services check that matters
// here: S3 signatures, Drive tokens, exact body lengths, ranges, and multipart assembly.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { signRequest } from "./s3.ts";

export interface FakeServer {
  url: string;
  objects: Map<string, Buffer>;
  requests: string[];
  close(): Promise<void>;
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse, base: string) => Promise<void>): Promise<{ server: Server; url: string }> {
  let base = "";
  const server = createServer((req, res) => {
    handler(req, res, base).catch((e: unknown) => {
      res.statusCode = 500;
      res.end(String((e as Error).message));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, url: base };
}

function sendRange(req: IncomingMessage, res: ServerResponse, data: Buffer): void {
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
  if (m) {
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), data.length - 1);
    res.writeHead(206, { "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${data.length}` });
    res.end(data.subarray(start, end + 1));
  } else {
    res.writeHead(200, { "content-length": data.length });
    res.end(data);
  }
}

/** Path-style S3: /<bucket>/<key>. Rejects requests whose signature does not match the secret. */
export async function fakeS3(options: { bucket: string; accessKeyId: string; secretAccessKey: string; region: string }): Promise<FakeServer> {
  const objects = new Map<string, Buffer>();
  const multipart = new Map<string, Map<number, Buffer>>();
  const requests: string[] = [];
  let uploads = 0;
  const { server, url } = await listen(async (req, res, base) => {
    const u = new URL(req.url ?? "/", base);
    requests.push(`${req.method} ${u.pathname}${u.search}`);
    // Presigned GET: query authentication.
    if (u.searchParams.has("X-Amz-Signature")) {
      const given = u.searchParams.get("X-Amz-Signature");
      const unsigned = new URL(u);
      for (const k of ["X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date", "X-Amz-Expires", "X-Amz-SignedHeaders", "X-Amz-Signature"]) unsigned.searchParams.delete(k);
      const { presignUrl } = await import("./s3.ts");
      const expected = presignUrl({
        url: unsigned,
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        amzDate: u.searchParams.get("X-Amz-Date")!,
        expires: Number(u.searchParams.get("X-Amz-Expires")),
      }).searchParams.get("X-Amz-Signature");
      if (given !== expected) return void res.writeHead(403).end("<Error>SignatureDoesNotMatch</Error>");
    } else {
      const auth = req.headers.authorization ?? "";
      const signed = /SignedHeaders=([^,]+)/.exec(auth)?.[1]?.split(";") ?? [];
      const headers = Object.fromEntries(signed.map((h) => [h, String(req.headers[h] ?? "")]));
      const expected = signRequest({
        method: req.method!,
        url: u,
        headers,
        payloadHash: String(req.headers["x-amz-content-sha256"]),
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        amzDate: String(req.headers["x-amz-date"]),
      });
      if (auth !== expected) return void res.writeHead(403).end("<Error>SignatureDoesNotMatch</Error>");
    }
    const prefix = `/${options.bucket}/`;
    if (!u.pathname.startsWith(prefix)) return void res.writeHead(404).end("<Error>NoSuchBucket</Error>");
    const key = decodeURIComponent(u.pathname.slice(prefix.length));
    const uploadId = u.searchParams.get("uploadId");
    if (req.method === "POST" && u.searchParams.has("uploads")) {
      const id = `up${++uploads}`;
      multipart.set(id, new Map());
      return void res.writeHead(200).end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === "PUT") {
      const body = await buffer(req);
      if (body.length !== Number(req.headers["content-length"])) return void res.writeHead(400).end("<Error>IncompleteBody</Error>");
      if (uploadId) {
        multipart.get(uploadId)!.set(Number(u.searchParams.get("partNumber")), body);
        return void res.writeHead(200, { etag: `"p${u.searchParams.get("partNumber")}"` }).end();
      }
      objects.set(key, body);
      return void res.writeHead(200, { etag: '"x"' }).end();
    }
    if (req.method === "POST" && uploadId) {
      const xml = (await buffer(req)).toString();
      const numbers = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
      const parts = multipart.get(uploadId)!;
      objects.set(key, Buffer.concat(numbers.map((n) => parts.get(n)!)));
      multipart.delete(uploadId);
      return void res.writeHead(200).end("<CompleteMultipartUploadResult/>");
    }
    if (req.method === "DELETE") {
      if (uploadId) multipart.delete(uploadId);
      else objects.delete(key);
      return void res.writeHead(204).end();
    }
    const data = objects.get(key);
    if (!data) return void res.writeHead(404).end(req.method === "HEAD" ? undefined : "<Error>NoSuchKey</Error>");
    if (req.method === "HEAD") return void res.writeHead(200, { "content-length": data.length }).end();
    if (req.method === "GET") return sendRange(req, res, data);
    res.writeHead(405).end();
  });
  return { url, objects, requests, close: () => new Promise((r) => server.close(() => r())) };
}

/** Drive v3: token refresh, files.list by name, resumable uploads, alt=media with ranges, delete. */
export async function fakeDrive(options: { refreshToken: string; folderId: string }): Promise<FakeServer & { tokensIssued: () => number }> {
  const files = new Map<string, { name: string; data: Buffer }>();
  const sessions = new Map<string, { id: string | null; name: string }>();
  const requests: string[] = [];
  let next = 0;
  let tokens = 0;
  const { server, url } = await listen(async (req, res, base) => {
    const u = new URL(req.url ?? "/", base);
    requests.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/token") {
      const form = new URLSearchParams((await buffer(req)).toString());
      if (form.get("refresh_token") !== options.refreshToken) return void res.writeHead(400).end('{"error":"invalid_grant"}');
      tokens++;
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: `tok${tokens}`, expires_in: 3600 }));
    }
    if (u.pathname.startsWith("/session/")) {
      const s = sessions.get(u.pathname.slice(9))!;
      const body = await buffer(req);
      if (body.length !== Number(req.headers["content-length"])) return void res.writeHead(400).end();
      const id = s.id ?? `f${++next}`;
      files.set(id, { name: s.name, data: body });
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id }));
    }
    if (!/^Bearer tok\d+$/.test(req.headers.authorization ?? "")) return void res.writeHead(401).end();
    if (u.pathname === "/drive/v3/files" && req.method === "GET") {
      const q = u.searchParams.get("q") ?? "";
      const name = /name = '([^']+)'/.exec(q)?.[1];
      if (!q.includes(`'${options.folderId}' in parents`)) return void res.writeHead(400).end();
      const found = [...files.entries()].filter(([, f]) => f.name === name).map(([id, f]) => ({ id, size: String(f.data.length) }));
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ files: found }));
    }
    const upload = /^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/.exec(u.pathname);
    if (upload && u.searchParams.get("uploadType") === "resumable") {
      const meta = JSON.parse((await buffer(req)).toString() || "{}") as { name?: string; parents?: string[] };
      if (!upload[1] && meta.parents?.[0] !== options.folderId) return void res.writeHead(400).end();
      const sid = `s${++next}`;
      sessions.set(sid, { id: upload[1] ?? null, name: upload[1] ? files.get(upload[1])!.name : meta.name! });
      return void res.writeHead(200, { location: `${base}/session/${sid}` }).end();
    }
    const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (one) {
      const f = files.get(one[1]!);
      if (!f) return void res.writeHead(404).end();
      if (req.method === "DELETE") {
        files.delete(one[1]!);
        return void res.writeHead(204).end();
      }
      if (u.searchParams.get("alt") === "media") return sendRange(req, res, f.data);
    }
    res.writeHead(404).end();
  });
  const objects = new Map<string, Buffer>();
  return {
    url,
    get objects() {
      objects.clear();
      for (const f of files.values()) objects.set(f.name, f.data);
      return objects;
    },
    requests,
    tokensIssued: () => tokens,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
