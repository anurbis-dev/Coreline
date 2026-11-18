// Runs the S3 adapter against a real S3-compatible server when S3_TEST_ENDPOINT is set (CI starts SeaweedFS).
// The bucket must exist, unless S3_TEST_CREATE_BUCKET=true lets the test create it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer, text } from "node:stream/consumers";
import { drain, request } from "./http.ts";
import { amzDate, S3Storage, signRequest } from "./s3.ts";

const env = process.env;
const live = env.S3_TEST_ENDPOINT
  ? { endpoint: env.S3_TEST_ENDPOINT, region: env.S3_TEST_REGION ?? "us-east-1", bucket: env.S3_TEST_BUCKET ?? "cuetrack-test", accessKeyId: env.S3_TEST_ACCESS_KEY_ID ?? "", secretAccessKey: env.S3_TEST_SECRET_ACCESS_KEY ?? "" }
  : null;

test("S3 adapter against a real S3-compatible server", { skip: live ? false : "set S3_TEST_ENDPOINT to run" }, async () => {
  const c = live!;
  if (env.S3_TEST_CREATE_BUCKET === "true") {
    // A fresh test server (CI) has no bucket yet; an existing one answers 409. Real buckets are made in the
    // provider's console, and bucket-scoped keys (as on R2) may not create buckets at all.
    const url = new URL(`${c.endpoint.replace(/\/+$/, "")}/${c.bucket}`);
    const headers = { host: url.host, "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "x-amz-date": amzDate() };
    const res = await request(url, { method: "PUT", headers: { ...headers, authorization: signRequest({ method: "PUT", url, headers, payloadHash: headers["x-amz-content-sha256"], region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, amzDate: headers["x-amz-date"] }) } });
    await drain(res);
    assert.ok([200, 409].includes(res.status), `create bucket: HTTP ${res.status}`);
  }

  const s = new S3Storage({ ...c, prefix: "live/", multipartThreshold: 6 * 1024 ** 2, partSize: 5 * 1024 ** 2 });
  const small = Buffer.from("hello from coreline");
  await s.put("checks/small", Readable.from([small]), small.length);
  assert.deepEqual(await s.stat("checks/small"), { size: small.length });
  assert.equal(await text(await s.read("checks/small", { start: 6, end: 9 })), "from");

  // 11 MiB: three parts (5 + 5 + 1), streamed in odd-sized chunks.
  const big = randomBytes(11 * 1024 ** 2);
  const chunks = Array.from({ length: Math.ceil(big.length / 777_777) }, (_, i) => big.subarray(i * 777_777, (i + 1) * 777_777));
  await s.put("checks/big", Readable.from(chunks), big.length);
  assert.ok((await buffer(await s.read("checks/big"))).equals(big));

  const link = s.signedUrl("checks/small", 60, { mime: "text/plain", filename: "small.txt" });
  const fetched = await fetch(link, { headers: { range: "bytes=0-4" } });
  assert.equal(fetched.status, 206);
  assert.equal(await fetched.text(), "hello");

  for (const k of ["checks/small", "checks/big"]) await s.remove(k);
  assert.equal(await s.stat("checks/big"), null);
});
