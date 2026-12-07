// Child mode (ADR-0047): Coreline Deck starts the agent with `--child` and keeps its stdin as a pipe.
// The first line on stdin is a JSON handshake that hands over the API key from the OS credential store; the pipe then
// stays open for the agent's lifetime, and its end (Deck quit, crashed or was killed) stops the agent. Stdout carries
// one JSON object per line for the shell (`ready`, `unauthorized`, `error`, `request`); human-readable logs go to stderr.
// Requests (ADR-0056): the agent asks the shell for something only the shell can do (Deck installs the Photoshop and
// Premiere panels) with a `request` line, and the shell answers on stdin with a `reply` line. The agent asks only for
// the kinds the shell named in the handshake's `answers`, so a shell that answers nothing never makes it wait.

import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** The command-line flag that selects child mode. */
export const CHILD_FLAG = "--child";

/** Upper bound for the handshake line, in bytes. Far above any real key; anything longer is refused unread. */
export const HANDSHAKE_MAX_BYTES = 16 * 1024;

/** How long the agent waits for the handshake before it gives up. */
export const HANDSHAKE_TIMEOUT_MS = 30_000;

/** What the shell hands over. New optional fields are added here as the shell and the agent ship together. */
export interface Handshake {
  apiKey: string;
  /** Request kinds the shell answers on stdin (ADR-0056), for example `["panel"]`. Absent: none. */
  answers?: string[];
}

const KNOWN = new Set(["apiKey", "answers"]);

/** Request kinds this agent may send. A shell may name others (a newer shell); the agent never sends those. */
export const REQUEST_KINDS = ["panel"];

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
  const { answers } = value as { answers?: unknown };
  if (answers === undefined) return { apiKey };
  if (!Array.isArray(answers) || answers.some((a) => typeof a !== "string" || !a || a.length > 64) || answers.length > 32) throw new HandshakeError("answers must be a list of request kinds");
  return { apiKey, answers: [...new Set(answers as string[])] };
}

/**
 * Reads the first line of `input` and parses it as the handshake. Rejects when the stream ends first, the line is
 * longer than `maxBytes`, or nothing arrives within `timeoutMs`. After the line, the stream is left flowing: each
 * further line goes to `onLine` (lines longer than `maxBytes` are dropped), or is discarded without it. The caller
 * watches the stream's end.
 */
export function readHandshake(input: Readable, opts: { maxBytes?: number; timeoutMs?: number; onLine?: (line: string) => void } = {}): Promise<Handshake> {
  const maxBytes = opts.maxBytes ?? HANDSHAKE_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (error: Error | null, result?: Handshake, rest?: Buffer) => {
      clearTimeout(timer);
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onEnd);
      input.off("close", onEnd);
      // Later lines are the shell's replies (ADR-0056); without a reader they are read and dropped.
      const split = lines(maxBytes);
      const onLine = opts.onLine;
      if (onLine && !error) {
        input.on("data", (d: Buffer | string) => {
          for (const line of split(d)) onLine(line);
        });
        if (rest?.length) queueMicrotask(() => split(rest).forEach((line) => onLine(line)));
      } else input.on("data", () => {});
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
        finish(null, parseHandshake(line), buf.subarray(nl + 1));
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

/** Splits a byte stream into lines without their line ends; a line longer than `maxBytes` is dropped. */
function lines(maxBytes: number): (chunk: Buffer | string) => string[] {
  let rest = "";
  let skipping = false;
  // A character split between two chunks (a localized installer message) is joined, not garbled.
  const decoder = new StringDecoder("utf8");
  return (chunk) => {
    const parts = (rest + (typeof chunk === "string" ? chunk : decoder.write(chunk))).split("\n");
    rest = parts.pop() ?? "";
    const out: string[] = [];
    for (const part of parts) {
      if (!skipping && part.length <= maxBytes) out.push(part.replace(/\r$/, ""));
      skipping = false;
    }
    if (rest.length > maxBytes) {
      rest = "";
      skipping = true;
    }
    return out.filter((l) => l.length > 0);
  };
}

/** What the shell answered to a request. */
export type ShellReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

/**
 * Requests to the shell over the child channel (ADR-0056). `request` writes
 * `{"event":"request","id":N,"kind":"...",...body}` to stdout and resolves with the shell's
 * `{"reply":N,"ok":true,"result":...}` or `{"reply":N,"ok":false,"error":{code,message}}` line, or with a `timeout`
 * error after `timeoutMs`. A kind the shell did not name in the handshake is answered `unsupported` at once.
 */
export class ShellChannel {
  private next = 1;
  private readonly waiting = new Map<number, (reply: ShellReply) => void>();
  private readonly answers: readonly string[];
  private readonly write: (event: Record<string, unknown>) => Promise<void>;

  constructor(answers: readonly string[], write: (event: Record<string, unknown>) => Promise<void> = emit) {
    this.answers = answers;
    this.write = write;
  }

  /** Whether the shell answers this kind. */
  answersKind(kind: string): boolean {
    return REQUEST_KINDS.includes(kind) && this.answers.includes(kind);
  }

  request(kind: string, body: Record<string, unknown>, timeoutMs: number): Promise<ShellReply> {
    if (!this.answersKind(kind)) return Promise.resolve({ ok: false, error: { code: "unsupported", message: `the shell does not answer "${kind}"` } });
    const id = this.next++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve({ ok: false, error: { code: "timeout", message: `no answer within ${Math.round(timeoutMs / 1000)} s` } });
      }, Math.max(0, timeoutMs));
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(reply);
      });
      void this.write({ ...body, event: "request", id, kind });
    });
  }

  /** One line from the shell. Anything but a reply to a waiting request is ignored. */
  handleLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const v = value as { reply?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    if (typeof v.reply !== "number") return;
    const done = this.waiting.get(v.reply);
    if (!done) return;
    if (v.ok === true) return done({ ok: true, result: v.result ?? null });
    const e = v.error as { code?: unknown; message?: unknown } | null | undefined;
    done({ ok: false, error: { code: typeof e?.code === "string" ? e.code : "failed", message: typeof e?.message === "string" ? e.message : "the shell could not do it" } });
  }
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
