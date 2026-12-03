// `coreline-deck://` links (ADR-0053): the web client's download page opens
// `coreline-deck://sign-in?server=<its origin>` after the install, so Deck starts (or comes to the front) with the
// sign-in form filled in for that server. A link only fills the form; it never signs in or sends anything.

export const DECK_SCHEME = "coreline-deck";

/**
 * The server a sign-in link names, or null for anything else.
 * @param {string} link
 * @returns {{ action: "sign-in", server: string } | null}
 */
export function parseDeckLink(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${DECK_SCHEME}:`) return null;
  // `coreline-deck://sign-in?...` puts the action in the host; `coreline-deck:sign-in?...` in the path.
  const action = (url.host || url.pathname).replace(/^\/+|\/+$/g, "");
  if (action !== "sign-in") return null;
  const raw = url.searchParams.get("server");
  if (!raw || raw.length > 500) return null;
  let server;
  try {
    server = new URL(raw);
  } catch {
    return null;
  }
  if ((server.protocol !== "https:" && server.protocol !== "http:") || server.username || server.password) return null;
  return { action: "sign-in", server: `${server.origin}${server.pathname.replace(/\/+$/, "")}` };
}

/**
 * The first deep link among command-line arguments (Windows and Linux pass the link as an argument).
 * @param {readonly string[]} argv
 */
export function findDeckLink(argv) {
  return argv.find((a) => a.toLowerCase().startsWith(`${DECK_SCHEME}:`)) ?? null;
}
