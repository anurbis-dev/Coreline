// Child mode (ADR-0047): Coreline Deck starts the agent with `--child` and keeps its stdin as a pipe.
// The first line on stdin is a JSON handshake that hands over the API key from the OS credential store; the pipe then
// stays open for the agent's lifetime, and its end (Deck quit, crashed or was killed) stops the agent. Stdout carries
// one JSON object per line for the shell (`ready`, `unauthorized`, `error`); human-readable logs go to stderr.

import type { Readable } from "node:stream";

/** The command-line flag that selects child mode. */
export const CHILD_FLAG = "--child";

/** Upper bound for the handshake line, in bytes. Far above any real key; anything longer is refused unread. */
export const HANDSHAKE_MAX_BYTES = 16 * 1024;

/** How long the agent waits for the handshake before it gives up. */
export const HANDSHAKE_TIMEOUT_MS = 30_000;

/** What the shell hands over. New optional fields are added here as the shell and the agent ship together. */
export interface Handshake {
  apiKey: string;
}

const KNOWN = new Set(["apiKey"]);

/** A handshake the agent refuses. The message never contains the input, which may hold a secret. */
export class HandshakeError extends Error {}

/** Parses and checks one handshake line. Unknown fields are refused, so a shell newer than the agent is noticed. */
export function parseHandshake(line: string): Handshake {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new HandshakeError("the handshake is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HandshakeError("the handshake must be a JSON object");
  const unknown = Object.keys(value).filter((k) => !KNOWN.has(k));
  if (unknown.length) throw new HandshakeError(`unknown handshake field: ${unknown.join(", ")}`);
  const { apiKey } = value as { apiKey?: unknown };
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new HandshakeError("the handshake needs apiKey, a non-empty string");
  if (/\s/.test(apiKey)) throw new HandshakeError("apiKey must not contain whitespace");
  return { apiKey };
}

/**
 * Reads the first line of `input` and parses it as the handshake. Rejects when the stream ends first, the line is
 * longer than `maxBytes`, or nothing arrives within `timeoutMs`. After the line, the stream is left flowing and its
 * further data is discarded; the caller watches its end.
 */
export function readHandshake(input: Readable, opts: { maxBytes?: number; timeoutMs?: number } = {}): Promise<Handshake> {
  const maxBytes = opts.maxBytes ?? HANDSHAKE_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (error: Error | null, result?: Handshake) => {
      clearTimeout(timer);
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onEnd);
      input.off("close", onEnd);
      // Later lines are reserved for future commands; until then they are read and dropped.
      input.on("data", () => {});
      if (error) reject(error);
      else resolve(result!);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const nl = buf.indexOf(0x0a);
      const take = nl === -1 ? buf : buf.subarray(0, nl);
      size += take.length;
      if (size > maxBytes) return finish(new HandshakeError(`the handshake is longer than ${maxBytes} bytes`));
      chunks.push(take);
      if (nl === -1) return;
      const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      try {
        finish(null, parseHandshake(line));
      } catch (e) {
        finish(e as Error);
      }
    };
    const onEnd = () => finish(new HandshakeError("stdin closed before the handshake"));
    const timer = setTimeout(() => finish(new HandshakeError(`no handshake within ${opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS} ms`)), opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onEnd);
    input.once("close", onEnd);
  });
}

/** One line on stdout for the shell. Resolves once written, or after a second when the shell no longer reads. */
export function emit(event: Record<string, unknown>): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, 1000);
    process.stdout.write(`${JSON.stringify(event)}\n`, () => {
      clearTimeout(timer);
      done();
    });
  });
}
