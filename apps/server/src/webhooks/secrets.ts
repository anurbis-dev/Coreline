// Webhook secrets and signatures (ADR-0091). A secret is shown once; the server keeps it to sign, encrypted with
// AES-256-GCM under a key derived from SESSION_SECRET, so a database backup alone cannot forge deliveries.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

const INFO = "coreline webhook secrets v1";
const IV = 12;
const TAG = 16;

/** The key secrets are encrypted with, from the server's SESSION_SECRET. */
export function secretKey(sessionSecret: string): Buffer {
  if (!sessionSecret) throw new Error("SESSION_SECRET is not set");
  return Buffer.from(hkdfSync("sha256", sessionSecret, "", INFO, 32));
}

/** A new secret as shown to the administrator: `whsec_` and 32 random bytes in base64url. */
export function newSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

/** iv ‖ tag ‖ ciphertext. */
export function sealSecret(key: Buffer, secret: string): Buffer {
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** The secret, or null when it was sealed under another key (SESSION_SECRET changed) or the bytes are damaged. */
export function openSecret(key: Buffer, sealed: Buffer): string | null {
  if (sealed.length <= IV + TAG) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV));
    decipher.setAuthTag(sealed.subarray(IV, IV + TAG));
    return Buffer.concat([decipher.update(sealed.subarray(IV + TAG)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * The `Coreline-Signature` header: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + body)>`, with one `v1`
 * per secret (two while a rotation is under way).
 */
export function signature(secrets: readonly string[], timestamp: number, body: string): string {
  const parts = [`t=${timestamp}`];
  for (const s of secrets) parts.push(`v1=${createHmac("sha256", s).update(`${timestamp}.${body}`).digest("hex")}`);
  return parts.join(",");
}
