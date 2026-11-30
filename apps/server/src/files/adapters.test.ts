import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { amzDate, presignUrl, S3Storage, signRequest } from "./s3.ts";
import { DriveStorage } from "./gdrive.ts";
import { storagesFromEnv } from "./storage-config.ts";
import type { StorageAdapter } from "./storage.ts";
import { fakeDrive, fakeS3, type FakeServer } from "./fake-storage-servers.ts";
import { rangeBody, type HttpResponse } from "./http.ts";

const KEYS = { bucket: "media", accessKeyId: "AKIDTEST", secretAccessKey: "secret/key+test", region: "auto" };

test("SigV4 matches the AWS documentation examples", () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (GET Object) and
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const headers = { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": createHash("sha256").update("").digest("hex"), "x-amz-date": "20130524T000000Z" };
  const auth = signRequest({ method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), headers, payloadHash: headers["x-amz-content-sha256"], region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: secret, amzDate: "20130524T000000Z" });
  assert.ok(auth.endsWith("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"), auth);
  const url = presignUrl({ url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: secret, amzDate: "20130524T000000Z", expires: 86400 });
  assert.equal(url.searchParams.get("X-Amz-Signature"), "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  assert.match(amzDate(new Date("2026-10-28T12:34:56.789Z")), /^20261028T123456Z$/);
});

/** The same behaviour from every adapter. */
async function exercise(s: StorageAdapter): Promise<void> {
  const data = Buffer.from("0123456789abcdef");
  await s.put("media/1/web.mp4", Readable.from([data.subarray(0, 5), data.subarray(5)]), data.length);
  assert.deepEqual(await s.stat("media/1/web.mp4"), { size: 16 });
  assert.equal(await text(await s.read("media/1/web.mp4")), "0123456789abcdef");
  assert.equal(await text(await s.read("media/1/web.mp4", { start: 10, end: 15 })), "abcdef");
  await s.put("media/1/web.mp4", Readable.from([Buffer.from("new")]), 3);
  assert.equal(await text(await s.read("media/1/web.mp4")), "new", "put replaces");
  assert.equal(await s.stat("missing/key"), null);
  await assert.rejects(s.read("missing/key"));
  await s.remove("media/1/web.mp4");
  await s.remove("media/1/web.mp4");
  assert.equal(await s.stat("media/1/web.mp4"), null);
  await assert.rejects(s.put("../escape", Readable.from([]), 0), /invalid storage key/);
}

describe("S3 adapter", () => {
  let server: FakeServer;
  before(async () => {
    server = await fakeS3(KEYS);
  });
  after(() => server.close());

  test("writes, reads ranges, replaces, removes, and signs every request", async () => {
    await exercise(new S3Storage({ endpoint: server.url, ...KEYS, prefix: "studio/" }));
    assert.ok(server.requests.every((r) => r.includes("/media/studio/")), "bucket and prefix in the path");
    const wrong = new S3Storage({ endpoint: server.url, ...KEYS, secretAccessKey: "wrong" });
    await assert.rejects(wrong.stat("x"), /HTTP 403/);
  });

  test("large objects go up in parts that stream exactly", async () => {
    const s = new S3Storage({ endpoint: server.url, ...KEYS, multipartThreshold: 10, partSize: 7 });
    const data = Buffer.from("abcdefghijklmnopqrstuvwxyz");
    // Odd chunk sizes, so parts cut through chunks.
    await s.put("originals/big", Readable.from([data.subarray(0, 3), data.subarray(3, 12), data.subarray(12)]), data.length);
    assert.equal(server.objects.get("originals/big")?.toString(), data.toString());
    assert.equal(server.requests.filter((r) => r.includes("partNumber")).length, 4);
    // A stream that ends early aborts the upload.
    await assert.rejects(s.put("originals/short", Readable.from([Buffer.from("abcdefghijkl")]), 26), /ended early/);
    assert.equal(server.objects.has("originals/short"), false);
    assert.ok(server.requests.some((r) => r.startsWith("DELETE") && r.includes("uploadId")));
  });

  test("presigned links work with ranges and expire in the URL", async () => {
    const s = new S3Storage({ endpoint: server.url, ...KEYS });
    await s.put("media/2/poster.jpg", Readable.from([Buffer.from("JPEGDATA")]), 8);
    const link = new URL(s.signedUrl("media/2/poster.jpg", 600, { mime: "image/jpeg", filename: "shot 010.jpg" }));
    assert.equal(link.searchParams.get("X-Amz-Expires"), "600");
    assert.equal(link.searchParams.get("response-content-type"), "image/jpeg");
    const res = await fetch(link, { headers: { range: "bytes=4-7" } });
    assert.equal(res.status, 206);
    assert.equal(await res.text(), "DATA");
    link.searchParams.set("response-content-type", "text/html");
    assert.equal((await fetch(link)).status, 403, "the link cannot be altered");
  });
});

describe("Google Drive adapter", () => {
  let server: FakeServer & { tokensIssued: () => number };
  before(async () => {
    server = await fakeDrive({ refreshToken: "refresh-1", folderId: "folder123" });
  });
  after(() => server.close());

  const drive = (refreshToken = "refresh-1") =>
    new DriveStorage({ clientId: "client", clientSecret: "secret", refreshToken, folderId: "folder123", apiBase: server.url, tokenUrl: `${server.url}/token` });

  test("writes, reads ranges, replaces, removes, with one token for many calls", async () => {
    await exercise(drive());
    assert.equal(server.tokensIssued(), 1);
    assert.equal(server.objects.size, 0);
  });

  test("a second process finds files by key; a bad refresh token fails clearly", async () => {
    await drive().put("originals/ab/cd/x", Readable.from([Buffer.from("hello")]), 5);
    assert.equal(await text(await drive().read("originals/ab/cd/x")), "hello");
    await assert.rejects(drive("revoked").stat("originals/ab/cd/x"), /token refresh: HTTP 400/);
    assert.throws(() => new DriveStorage({ clientId: "c", clientSecret: "s", refreshToken: "r", folderId: "x' or '1'='1" }), /folderId/);
  });
});

test("storages come from the environment; the disk is always there", async () => {
  const disk = storagesFromEnv({ FILES_ROOT: "/tmp/x" });
  assert.deepEqual([disk.defaultName, disk.names()], ["disk", ["disk"]]);
  const s3 = storagesFromEnv({ FILES_ROOT: "/tmp/x", STORAGE: "s3", S3_ENDPOINT: "https://acc.r2.cloudflarestorage.com", S3_BUCKET: "b", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" });
  assert.deepEqual([s3.defaultName, s3.names(), s3.staging.name], ["s3", ["disk", "s3"], "disk"]);
  // The page's CSP lets the browser fetch from the bucket's own host , not wider (ADR-0040).
  assert.deepEqual(disk.directOrigins(), []);
  assert.deepEqual(s3.directOrigins(), ["https://acc.r2.cloudflarestorage.com"]);
  assert.throws(() => storagesFromEnv({ STORAGE: "gdrive" }), /GDRIVE_FOLDER_ID/);
  assert.throws(() => storagesFromEnv({ STORAGE: "s3", S3_BUCKET: "b", S3_ENDPOINT: "ftp://x", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" }), /https/);
});

test("a ranged read that the server answered with the whole object is cut to the range (ADR-0040)", async () => {
  const whole = Buffer.from("0123456789abcdefghij");
  const res = (status: number, chunks: Buffer[]) => ({ status, headers: {}, body: Readable.from(chunks) }) as unknown as HttpResponse;
  const parts = [whole.subarray(0, 3), whole.subarray(3, 11), whole.subarray(11)];
  assert.equal(await text(rangeBody(res(200, parts), { start: 5, end: 12 })), "56789abc");
  assert.equal(await text(rangeBody(res(200, parts), { start: 0, end: 19 })), whole.toString());
  // A real 206 passes as it is.
  assert.equal(await text(rangeBody(res(206, [Buffer.from("xy")]), { start: 5, end: 6 })), "xy");
  // Fewer bytes than the range: an error, not a short answer.
  await assert.rejects(text(rangeBody(res(200, [whole.subarray(0, 8)]), { start: 5, end: 12 })), /fewer bytes/);
});
