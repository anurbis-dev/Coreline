// The hosts a dashboard's web page widget may embed (ADR-0103 slice 4), kept in the `ui.embedHosts` setting. One host
// is added or removed at a time under the settings lock, in one transaction with its journal event (as holidays,
// ADR-0071), so two administrators changing the list at once both keep their change.

import type pg from "pg";
import { MAX_EMBED_HOSTS, normalizeEmbedHost } from "@coreline/shared";
import { inTransaction } from "./journal.ts";
import { loadSettings, SettingsError, updateSettingsIn } from "./settings.ts";

/** Adds a host (as typed: a scheme, a path or the default port are dropped). The list is kept sorted. */
export async function addEmbedHost(pool: pg.Pool, actorId: number | null, input: unknown): Promise<{ hosts: string[]; added: boolean }> {
  const host = typeof input === "string" ? normalizeEmbedHost(input) : null;
  if (!host) throw new SettingsError('a host is "host", "host:port" or "*.domain" (https is assumed)');
  return inTransaction(pool, async (c) => {
    await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
    const list = (await loadSettings(c))["ui.embedHosts"];
    if (list.includes(host)) return { hosts: list, added: false };
    if (list.length >= MAX_EMBED_HOSTS) throw new SettingsError(`at most ${MAX_EMBED_HOSTS} hosts`);
    const after = await updateSettingsIn(c, actorId, { "ui.embedHosts": [...list, host].sort() });
    return { hosts: after["ui.embedHosts"], added: true };
  });
}

/** Removes a host; null when it is not on the list. */
export async function removeEmbedHost(pool: pg.Pool, actorId: number | null, input: string): Promise<string[] | null> {
  const host = normalizeEmbedHost(input) ?? input;
  return inTransaction(pool, async (c) => {
    await c.query("LOCK TABLE settings IN SHARE ROW EXCLUSIVE MODE");
    const list = (await loadSettings(c))["ui.embedHosts"];
    if (!list.includes(host)) return null;
    const after = await updateSettingsIn(c, actorId, { "ui.embedHosts": list.filter((x) => x !== host) });
    return after["ui.embedHosts"];
  });
}
