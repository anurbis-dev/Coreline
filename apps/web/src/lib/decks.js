// Acting on the person's workstation from the web (ADR-0050): the browser never calls the agent on localhost; it asks
// the server, which hands the command to that person's Coreline Deck over the Deck's own connection and answers with
// the Deck's reply. Which Decks are online comes live over the realtime socket (`realtime.decks`).

import { api, ApiError } from "./api.js";
import { readPersonal, writePersonal } from "./personal-storage.js";

/** @typedef {import("./realtime.js").Deck} Deck */
/** @typedef {{ key: string, label: string }} Program */

/** Where this browser remembers the Deck it sent to last. */
const LAST_DECK = "coreline-last-deck";

/**
 * The Deck a command goes to: the only one online, else the one this browser used last, else the oldest online.
 * Null when none is online.
 * @param {Deck[]} decks
 * @param {string | null} remembered
 * @returns {Deck | null}
 */
export function pickDeck(decks, remembered) {
  if (decks.length === 0) return null;
  return decks.find((d) => d.device === remembered) ?? decks[0] ?? null;
}

/** The device this browser sent to last, or null. */
export function rememberedDeck() {
  return readPersonal(LAST_DECK);
}

/** @param {string} device */
export function rememberDeck(device) {
  writePersonal(LAST_DECK, device);
}

/**
 * The programs a project uses, from its pipeline configuration's `software` (ADR-0018), in the configuration's order.
 * @param {any} config the `config` of GET /api/pipeline/projects/:id/effective
 * @returns {Program[]}
 */
export function programsOf(config) {
  const software = config && typeof config === "object" ? config.software : null;
  if (!software || typeof software !== "object") return [];
  return Object.entries(software).map(([key, def]) => ({ key, label: typeof def?.label === "string" && def.label ? def.label : key }));
}

/** @type {Map<number, { at: number, programs: Promise<Program[]> }>} */
const projectPrograms = new Map();

/**
 * The programs of a project, read once a minute at most.
 * @param {number} projectId
 */
export function loadPrograms(projectId) {
  const hit = projectPrograms.get(projectId);
  if (hit && Date.now() - hit.at < 60_000) return hit.programs;
  const programs = api("GET", `/pipeline/projects/${projectId}/effective`).then((r) => programsOf(r.config));
  // A failure is not kept: the next menu asks again.
  programs.catch(() => projectPrograms.delete(projectId));
  projectPrograms.set(projectId, { at: Date.now(), programs });
  return programs;
}

/**
 * Sends one command to a Deck and resolves with the Deck's result. The id makes a retried request harmless.
 * @param {{ device: string, kind: "launch" | "set_context", args: Record<string, unknown> }} command
 */
export async function sendToDeck(command) {
  const id = globalThis.crypto?.randomUUID?.() ?? `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return /** @type {{ id: string, device: string, result: any }} */ (await api("POST", "/me/decks/commands", { id, ...command }));
}

/**
 * The translation key for a failed command, or null when the Deck's own message should be shown.
 * @param {unknown} error
 */
export function deckErrorKey(error) {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case "deck_offline":
      return "deck.offline";
    case "deck_gone":
      return "deck.gone";
    case "deck_timeout":
      return "deck.timeout";
    case "deck_unsupported":
      return "deck.unsupported";
    case "rate_limited":
      return "deck.busy";
    case "deck_failed":
      switch (error.details?.code) {
        case "not_installed":
          return "deck.notInstalled";
        case "not_in_project":
          return "deck.notInProject";
        case "program_required":
          return "deck.programRequired";
        case "task_not_found":
          return "deck.taskNotFound";
        case "unreachable":
          return "deck.unreachable";
        case "timeout":
          return "deck.timeout";
        case "unknown_command":
          return "deck.unsupported";
        default:
          // The Deck's own message, in English, is shown inside a translated sentence.
          return "deck.failed";
      }
    default:
      return null;
  }
}
