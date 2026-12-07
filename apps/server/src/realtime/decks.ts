// Coreline Decks online per user, and commands from the web client to them (ADR-0050). A Deck is the agent's sync
// socket after it sent `{ t: "deck", ... }`; it is offline when that socket closes. Nothing here touches the database:
// the caller checks permissions on the command's task before `send`.

import { randomUUID } from "node:crypto";

/** The protocol version this server speaks with Decks. */
export const DECK_PROTOCOL = 1;
/** Command kinds the server knows how to check and route. */
export const DECK_COMMANDS = ["launch", "set_context"] as const;
export type DeckCommandKind = (typeof DECK_COMMANDS)[number];
/** How long the server waits for a Deck's answer. A first launch may scan the disk for software. */
export const COMMAND_TTL_MS: Record<DeckCommandKind, number> = { launch: 30_000, set_context: 10_000 };
/** A repeated command id gets the first answer within this time. */
export const IDEMPOTENCY_MS = 120_000;
export const RATE_LIMIT = { count: 30, windowMs: 60_000 };
export const MAX_PENDING_PER_DECK = 4;

export const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const COMMAND_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** What a socket must offer to be a Deck: a way to send it a message. */
export interface DeckSocket {
  send(msg: unknown): void;
}

/** One program installed on a Deck's computer, from the agent's scan (ADR-0052). */
export interface InstalledSoftware {
  key: string;
  /** Versions found, newest first; null when the install path does not tell. */
  versions: Array<string | null>;
  /** A path set in the agent config: it starts whatever the scan found. */
  configured?: true;
}

export interface DeckInfo {
  device: string;
  name: string;
  version: string;
  commands: string[];
  /** Optional abilities (ADR-0052): `launch_entity` takes any record of a project as the launch context. */
  features: string[];
  /** Installed software; null when the Deck did not say (an agent from before ADR-0052). */
  software: InstalledSoftware[] | null;
  /** When this Deck came online, ISO time. */
  since: string;
}

/** Limits of what a Deck may declare as installed. */
export const MAX_SOFTWARE = 64;
export const MAX_VERSIONS = 16;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;

/** Checks the `software` of a `deck` message: malformed entries are dropped, never the whole Deck. */
export function parseSoftware(value: unknown): InstalledSoftware[] | null {
  if (!Array.isArray(value)) return null;
  const out: InstalledSoftware[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (out.length >= MAX_SOFTWARE) break;
    const e = item as { key?: unknown; versions?: unknown; configured?: unknown } | null;
    if (!e || typeof e.key !== "string" || !KEY.test(e.key) || seen.has(e.key)) continue;
    seen.add(e.key);
    const versions = (Array.isArray(e.versions) ? e.versions : [])
      .filter((v): v is string | null => v === null || (typeof v === "string" && v.length > 0 && v.length <= 64))
      .filter((v, i, all) => all.indexOf(v) === i)
      .slice(0, MAX_VERSIONS);
    out.push({ key: e.key, versions, ...(e.configured === true ? { configured: true as const } : {}) });
  }
  return out;
}

export interface PresenceChange {
  upserted?: DeckInfo[];
  removed?: string[];
}

export class DeckError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details ?? null;
  }
}

export interface CommandInput {
  id?: string;
  device?: string;
  kind: DeckCommandKind;
  args: Record<string, unknown>;
}

export interface CommandAnswer {
  id: string;
  device: string;
  result: unknown;
}

interface Deck {
  info: DeckInfo;
  socket: DeckSocket;
}

interface Pending {
  socket: DeckSocket;
  resolve: (result: unknown) => void;
  reject: (e: DeckError) => void;
  timer: NodeJS.Timeout;
}

/**
 * Checks a `deck` message. Returns the Deck's description, or the reason it is refused. Unknown fields are ignored, so
 * a newer agent still registers (ADR-0050, protocol versioning).
 */
export function parseDeckHello(msg: Record<string, unknown>, now: Date): DeckInfo | string {
  if (msg.protocol !== DECK_PROTOCOL) return `deck protocol ${String(msg.protocol)} is not supported; this server speaks ${DECK_PROTOCOL}`;
  if (typeof msg.device !== "string" || !DEVICE_ID.test(msg.device)) return "device must be 8-64 letters, digits, - or _";
  const name = typeof msg.name === "string" ? msg.name.trim().slice(0, 100) : "";
  const version = typeof msg.version === "string" ? msg.version.slice(0, 64) : "";
  if (!Array.isArray(msg.commands)) return "commands must be a list";
  const commands = [...new Set(msg.commands.filter((c): c is string => typeof c === "string" && KEY.test(c)))].slice(0, 32);
  const features = Array.isArray(msg.features) ? [...new Set(msg.features.filter((c): c is string => typeof c === "string" && KEY.test(c)))].slice(0, 32) : [];
  return { device: msg.device, name: name || msg.device, version, commands, features, software: parseSoftware(msg.software), since: now.toISOString() };
}

export class DeckRouter {
  /** userId → device → Deck. */
  private readonly decks = new Map<number, Map<string, Deck>>();
  /** `${userId}:${commandId}` → waiting command. */
  private readonly pending = new Map<string, Pending>();
  /** `${userId}:${commandId}` → the answer of a command already sent, for repeats. */
  private readonly answered = new Map<string, { at: number; what: string; answer: Promise<CommandAnswer> }>();
  private readonly sent = new Map<number, number[]>();
  private readonly listeners = new Set<(userId: number, change: PresenceChange) => void>();
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  /** Follows presence changes; the realtime hub sends them to the user's connections. */
  onPresence(listener: (userId: number, change: PresenceChange) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** The user's online Decks, oldest first. */
  list(userId: number): DeckInfo[] {
    return [...(this.decks.get(userId)?.values() ?? [])].map((d) => d.info).sort((a, b) => a.since.localeCompare(b.since) || a.device.localeCompare(b.device));
  }

  /** A socket declared itself a Deck of `userId`. Returns the refusal reason, or null. */
  register(userId: number, socket: DeckSocket, msg: Record<string, unknown>): string | null {
    const info = parseDeckHello(msg, new Date(this.now()));
    if (typeof info === "string") return info;
    let mine = this.decks.get(userId);
    if (!mine) this.decks.set(userId, (mine = new Map()));
    // One socket is one Deck: a socket that declares another device stops being the first one.
    for (const [device, d] of mine) if (d.socket === socket && device !== info.device) this.drop(userId, device);
    const before = mine.get(info.device);
    // The same Deck on a fresh socket (a reconnect that beat the old close): it keeps its `since`.
    if (before) info.since = before.info.since;
    mine.set(info.device, { info, socket });
    this.emit(userId, { upserted: [info] });
    return null;
  }

  /** The socket closed: its Deck is offline and its waiting commands fail. */
  unregister(userId: number, socket: DeckSocket): void {
    const mine = this.decks.get(userId);
    if (mine) for (const [device, d] of mine) if (d.socket === socket) this.drop(userId, device);
    for (const [key, p] of this.pending) {
      if (p.socket !== socket) continue;
      this.pending.delete(key);
      clearTimeout(p.timer);
      p.reject(new DeckError(502, "deck_gone", "Coreline Deck disconnected before it answered"));
    }
  }

  /** A `command_result` from a socket. Answers from any socket but the one the command went to are ignored. */
  result(userId: number, socket: DeckSocket, msg: Record<string, unknown>): void {
    if (typeof msg.id !== "string") return;
    const key = `${userId}:${msg.id}`;
    const p = this.pending.get(key);
    if (!p || p.socket !== socket) return;
    this.pending.delete(key);
    clearTimeout(p.timer);
    if (msg.ok === true) return p.resolve(msg.result ?? null);
    const error = (msg.error && typeof msg.error === "object" ? msg.error : {}) as { code?: unknown; message?: unknown };
    const code = typeof error.code === "string" ? error.code.slice(0, 64) : "failed";
    const message = typeof error.message === "string" ? error.message.slice(0, 1000) : "Coreline Deck could not run the command";
    p.reject(new DeckError(502, "deck_failed", message, { code, message }));
  }

  /**
   * Sends a command to one of the user's Decks and resolves with its answer. Permission checks on the arguments are
   * the caller's job and happen before this.
   */
  send(userId: number, input: CommandInput): Promise<CommandAnswer> {
    this.sweep();
    const id = input.id ?? randomUUID();
    const key = `${userId}:${id}`;
    // A repeat is the same command: an id reused for something else is refused rather than answered with another result.
    const what = JSON.stringify([input.kind, input.args, input.device ?? null]);
    const repeat = this.answered.get(key);
    if (repeat) return repeat.what === what ? repeat.answer : Promise.reject(new DeckError(409, "conflict", "this command id was already used for another command"));

    const mine = [...(this.decks.get(userId)?.values() ?? [])];
    let deck: Deck | undefined;
    if (input.device !== undefined) {
      deck = mine.find((d) => d.info.device === input.device);
      if (!deck) return Promise.reject(new DeckError(409, "deck_offline", "that Coreline Deck is not online"));
    } else if (mine.length === 1) {
      deck = mine[0];
    } else if (mine.length === 0) {
      return Promise.reject(new DeckError(409, "deck_offline", "Coreline Deck is not running on any of your computers"));
    } else {
      return Promise.reject(new DeckError(409, "deck_choose", "several Coreline Decks are online; pass device", { decks: this.list(userId) }));
    }
    if (!deck!.info.commands.includes(input.kind)) {
      return Promise.reject(new DeckError(409, "deck_unsupported", `this Coreline Deck cannot run "${input.kind}"; update it`));
    }
    // A record other than a task as the context (ADR-0052) reaches only Decks that said they take it.
    if (input.args.entity !== undefined && !deck!.info.features.includes("launch_entity")) {
      return Promise.reject(new DeckError(409, "deck_unsupported", "this Coreline Deck can open only tasks; update it"));
    }
    const recent = (this.sent.get(userId) ?? []).filter((at) => at > this.now() - RATE_LIMIT.windowMs);
    if (recent.length >= RATE_LIMIT.count) return Promise.reject(new DeckError(429, "rate_limited", "too many commands; wait a minute"));
    let waiting = 0;
    for (const p of this.pending.values()) if (p.socket === deck!.socket) waiting++;
    if (waiting >= MAX_PENDING_PER_DECK) return Promise.reject(new DeckError(429, "rate_limited", "Coreline Deck is still busy with earlier commands"));
    recent.push(this.now());
    this.sent.set(userId, recent);

    const target = deck!;
    const ttl = COMMAND_TTL_MS[input.kind];
    const answer = new Promise<CommandAnswer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new DeckError(504, "deck_timeout", "Coreline Deck did not answer in time"));
      }, ttl);
      timer.unref();
      this.pending.set(key, { socket: target.socket, resolve: (result) => resolve({ id, device: target.info.device, result }), reject, timer });
      target.socket.send({ t: "command", id, kind: input.kind, args: input.args, ttl });
    });
    // Kept even when it fails: the Deck may have acted, so a repeat must not send it again.
    answer.catch(() => {});
    this.answered.set(key, { at: this.now(), what, answer });
    return answer;
  }

  /** Waiting commands, for tests and monitoring. */
  pendingCount(): number {
    return this.pending.size;
  }

  private drop(userId: number, device: string): void {
    const mine = this.decks.get(userId);
    if (!mine?.delete(device)) return;
    if (mine.size === 0) this.decks.delete(userId);
    this.emit(userId, { removed: [device] });
  }

  private emit(userId: number, change: PresenceChange): void {
    for (const l of this.listeners) l(userId, change);
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, a] of this.answered) if (now - a.at > IDEMPOTENCY_MS) this.answered.delete(key);
    for (const [user, list] of this.sent) if (!list.some((at) => at > now - RATE_LIMIT.windowMs)) this.sent.delete(user);
  }
}
