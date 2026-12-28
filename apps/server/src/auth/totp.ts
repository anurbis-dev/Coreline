// Time-based one-time passwords (RFC 6238 over RFC 4226), recovery codes, and the sealing key for sign-in secrets
// (ADR-0114). Only node:crypto.

import { createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD = 30;
/** Steps accepted on either side of the current one: ±30 s of clock drift. */
export const TOTP_WINDOW = 1;
const SECRET_BYTES = 20;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The key sign-in secrets (client secrets, TOTP seeds) are sealed with, from SESSION_SECRET; its own HKDF label. */
export function authSecretKey(sessionSecret: string): Buffer {
  if (!sessionSecret) throw new Error("SESSION_SECRET is not set");
  return Buffer.from(hkdfSync("sha256", sessionSecret, "", "coreline auth secrets v1", 32));
}

/** The key recovery codes are hashed with (HMAC), so a database dump alone cannot brute-force them. */
export function recoveryKey(sessionSecret: string): Buffer {
  if (!sessionSecret) throw new Error("SESSION_SECRET is not set");
  return Buffer.from(hkdfSync("sha256", sessionSecret, "", "coreline recovery codes v1", 32));
}

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** Spaces, dashes, padding and case are ignored; null for any other character. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = BASE32.indexOf(ch);
    if (v < 0) return null;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random TOTP secret in base32 (20 bytes, 32 characters). */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(SECRET_BYTES));
}

/** RFC 4226 HOTP with HMAC-SHA1. */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const totpStep = (nowMs = Date.now()) => Math.floor(nowMs / 1000 / TOTP_PERIOD);

/**
 * The time step a code matches within the window, newest first, or null. `after` refuses that step and earlier ones
 * (the last accepted step: a code is never accepted twice).
 */
export function matchTotp(secretBase32: string, code: string, options: { nowMs?: number; after?: number | null } = {}): number | null {
  const secret = base32Decode(secretBase32);
  const clean = code.replace(/\s/g, "");
  if (!secret || !/^\d{6}$/.test(clean)) return null;
  const now = totpStep(options.nowMs);
  const want = Buffer.from(clean);
  let found: number | null = null;
  // Every candidate is computed and compared, so timing says nothing about which step matched.
  for (let step = now + TOTP_WINDOW; step >= now - TOTP_WINDOW; step--) {
    const ok = timingSafeEqual(Buffer.from(hotp(secret, step)), want);
    if (ok && found === null && (options.after === null || options.after === undefined || step > options.after)) found = step;
  }
  return found;
}

/** The URI authenticator apps read from the QR code. */
export function otpauthUri(secretBase32: string, account: string, issuer = "Coreline"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD}`;
}

/** Recovery codes: 10 characters from 31 that are hard to confuse (ADR-0054's alphabet), as `xxxxx-xxxxx`, ~50 bits. */
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const RECOVERY_CODE_COUNT = 10;

export function newRecoveryCode(): string {
  const c = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join("");
  return `${c.slice(0, 5)}-${c.slice(5)}`;
}

/** Case, spaces and dashes do not matter when a code is typed. */
export function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[\s-]/g, "");
}

export function hashRecoveryCode(key: Buffer, code: string): Buffer {
  return createHmac("sha256", key).update(normalizeRecoveryCode(code)).digest();
}
