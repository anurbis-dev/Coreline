// TOTP and recovery codes (ADR-0114): RFC 4226 / RFC 6238 test vectors, the ±1 step window, replay, base32.

import { test } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, base32Encode, hashRecoveryCode, hotp, matchTotp, newRecoveryCode, newTotpSecret, otpauthUri, recoveryKey, totpStep, TOTP_PERIOD } from "./totp.ts";

const RFC_SECRET = Buffer.from("12345678901234567890");

test("HOTP matches the RFC 4226 test vectors", () => {
  const want = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  assert.deepEqual(want.map((_, i) => hotp(RFC_SECRET, i)), want);
});

test("TOTP matches the RFC 6238 SHA-1 vectors (last six digits)", () => {
  // RFC 6238 appendix B: T = 59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000 (8 digits).
  const vectors: Array<[number, string]> = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [t, code] of vectors) assert.equal(hotp(RFC_SECRET, Math.floor(t / TOTP_PERIOD), 8), code);
});

test("base32 round-trips and ignores case, spaces and padding", () => {
  const secret = newTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.deepEqual(base32Encode(base32Decode(secret)!), secret);
  assert.equal(base32Encode(Buffer.from("foobar")), "MZXW6YTBOI");
  assert.deepEqual(base32Decode("mzxw 6ytb oi======"), Buffer.from("foobar"));
  assert.equal(base32Decode("not base32!"), null);
});

test("a code is accepted within one step either side, refused further out and when replayed", () => {
  const secret = newTotpSecret();
  const key = base32Decode(secret)!;
  const now = Date.UTC(2026, 11, 28, 12, 0, 10);
  const step = totpStep(now);
  assert.equal(matchTotp(secret, hotp(key, step), { nowMs: now }), step);
  assert.equal(matchTotp(secret, hotp(key, step - 1), { nowMs: now }), step - 1);
  assert.equal(matchTotp(secret, hotp(key, step + 1), { nowMs: now }), step + 1);
  assert.equal(matchTotp(secret, hotp(key, step - 2), { nowMs: now }), null);
  assert.equal(matchTotp(secret, hotp(key, step + 2), { nowMs: now }), null);
  // The last accepted step and earlier ones are refused: the same code twice, or an older one after a newer one.
  assert.equal(matchTotp(secret, hotp(key, step), { nowMs: now, after: step }), null);
  assert.equal(matchTotp(secret, hotp(key, step - 1), { nowMs: now, after: step }), null);
  assert.equal(matchTotp(secret, hotp(key, step + 1), { nowMs: now, after: step }), step + 1);
  // Spaces are fine; other shapes are not codes.
  const spaced = hotp(key, step).replace(/^(\d{3})/, "$1 ");
  assert.equal(matchTotp(secret, spaced, { nowMs: now }), step);
  assert.equal(matchTotp(secret, "12345", { nowMs: now }), null);
  assert.equal(matchTotp(secret, "abcdef", { nowMs: now }), null);
});

test("the otpauth URI names the issuer, account and parameters", () => {
  assert.equal(otpauthUri("ABC", "ann"), "otpauth://totp/Coreline:ann?secret=ABC&issuer=Coreline&algorithm=SHA1&digits=6&period=30");
});

test("recovery codes are distinct, readable, and hashed regardless of case and dashes", () => {
  const codes = new Set(Array.from({ length: 200 }, newRecoveryCode));
  assert.equal(codes.size, 200);
  for (const c of codes) assert.match(c, /^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
  const key = recoveryKey("secret");
  const [code] = [...codes];
  assert.deepEqual(hashRecoveryCode(key, code!), hashRecoveryCode(key, code!.toUpperCase().replace("-", " ")));
  assert.notDeepEqual(hashRecoveryCode(key, code!), hashRecoveryCode(recoveryKey("other"), code!));
});
