// Web page widgets (ADR-0103 slice 4), the part every client shares: the studio's allow-list of hosts a dashboard may
// embed (`ui.embedHosts`), the address template with its tokens, and the address filled from the page. The server
// checks templates and host entries with these, builds the page's `frame-src` from the same list, and the web client
// and the CLI fill addresses the same way.

/** Hosts the allow-list holds at most, and the longest address template. */
export const MAX_EMBED_HOSTS = 50;
export const MAX_EMBED_URL = 2000;

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** An allow-list entry: a host (`grafana.example.com`), a host with a port (`wiki.example.com:8443`), or every subdomain of a domain (`*.example.com`). */
const HOST_ENTRY = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})*(?::\\d{1,5})?$`);

/** Whether a value is an allow-list entry, written as the list stores it (lower case, no scheme). */
export function isEmbedHost(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 253 || !HOST_ENTRY.test(v)) return false;
  const port = v.includes(":") ? Number(v.slice(v.lastIndexOf(":") + 1)) : 443;
  // A wildcard needs a domain of two labels at least: `*.com` would allow half the web.
  if (v.startsWith("*.") && !v.slice(2).includes(".")) return false;
  return port >= 1 && port <= 65535 && !(v.startsWith("*.") && v.includes(":"));
}

/** Whether a value is the allow-list setting: distinct entries, at most `MAX_EMBED_HOSTS`. */
export function isEmbedHostList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length <= MAX_EMBED_HOSTS && v.every(isEmbedHost) && new Set(v).size === v.length;
}

/**
 * An entry as typed (`https://Grafana.example.com/`, ` wiki.example.com:8443 `) in the form the list stores, or null
 * when it is not a host: lower case, without the scheme, a path or the default port.
 */
export function normalizeEmbedHost(input: string): string | null {
  let s = input.trim().toLowerCase();
  s = s.replace(/^https:\/\//, "");
  s = s.replace(/\/.*$/, "");
  s = s.replace(/:443$/, "");
  return isEmbedHost(s) ? s : null;
}

/** Whether an address's host is on the list: an exact host (and port), or a subdomain of a `*.` entry. https only. */
export function hostAllowed(url: string, hosts: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.host.toLowerCase();
  const name = u.hostname.toLowerCase();
  return hosts.some((entry) => (entry.startsWith("*.") ? !u.port && name.endsWith(entry.slice(1)) && name.length > entry.length - 1 : entry === host));
}

/** The CSP source an entry allows in `frame-src`: `https://host`, `https://host:port`, `https://*.domain`. */
export function embedSource(entry: string): string {
  return `https://${entry}`;
}

/** A token of an address template: `{record.id}`, `{record.code}`, `{project.id}`, `{selection.id}`, `{selection.type}`. */
export interface EmbedToken {
  scope: "record" | "project" | "selection";
  /** `id`, `type`, or a field key of the record. */
  key: string;
}

const TOKEN = /\{([a-z]+)\.([a-z][a-z0-9_]{0,39})\}/g;
const SCOPES = new Set(["record", "project", "selection"]);

/** The tokens of a template, in order (a token used twice is listed once). */
export function embedTokens(template: string): EmbedToken[] {
  const out: EmbedToken[] = [];
  for (const m of template.matchAll(TOKEN)) {
    const scope = m[1] as EmbedToken["scope"];
    const key = m[2] ?? "";
    if (SCOPES.has(scope) && !out.some((t) => t.scope === scope && t.key === key)) out.push({ scope, key });
  }
  return out;
}

/** Whether a token names a field of its record (not its id or type). */
export function isFieldToken(t: EmbedToken): boolean {
  return t.scope !== "project" && t.key !== "id" && t.key !== "type";
}

/**
 * Why a template cannot be a web page widget's address, or null: an https address of at most `MAX_EMBED_URL`
 * characters, with no user name or password, whose tokens are all known and come after the host, so a token never
 * changes which site is shown. A project has only its id.
 */
export function embedTemplateProblem(template: unknown): string | null {
  if (typeof template !== "string" || !template.trim()) return "an address is required";
  if (template.length > MAX_EMBED_URL) return `an address is at most ${MAX_EMBED_URL} characters`;
  if (/\s/.test(template)) return "an address has no spaces";
  if (!/^https:\/\//i.test(template)) return "only https addresses can be embedded";
  // Every brace belongs to a known token.
  const bare = template.replace(TOKEN, (all, scope: string) => (SCOPES.has(scope) ? "" : all));
  if (/[{}]/.test(bare)) return "unknown token: use {record.id}, {record.<field>}, {project.id}, {selection.id} or {selection.<field>}";
  for (const t of embedTokens(template)) if (t.scope === "project" && t.key !== "id") return "a project token is {project.id}";
  // The host ends before the first token.
  const first = template.search(TOKEN);
  const head = first < 0 ? template : template.slice(0, first);
  if (first >= 0 && !/^https:\/\/[^/?#]+[/?#]/i.test(head)) return "tokens may only follow the host (in the path or the query)";
  let u: URL;
  try {
    u = new URL(template.replace(TOKEN, "x"));
  } catch {
    return "not an address";
  }
  if (u.username || u.password) return "an address has no user name or password";
  return null;
}

/** What a page knows to fill a template: its record, its project, the selected record (with field values when read). */
export interface EmbedValues {
  record?: { type: string; id: number; fields?: Readonly<Record<string, unknown>> } | null;
  project?: number | null;
  selection?: { type: string; id: number; fields?: Readonly<Record<string, unknown>> } | null;
}

/** A filled address, or the first token the page has no value for. */
export type EmbedUrl = { ok: true; url: string } | { ok: false; missing: EmbedToken };

/** A field value as text in an address: a link by its name or id, a list joined by commas; null when there is none. */
function tokenText(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(tokenText).filter((x): x is string => x !== null);
    return parts.length ? parts.join(",") : null;
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.name === "string") return o.name;
    if (typeof o.id === "number") return String(o.id);
  }
  return null;
}

/** The template with every token replaced by its value, URL-encoded (`encodeURIComponent`). */
export function fillEmbedUrl(template: string, values: EmbedValues): EmbedUrl {
  let missing: EmbedToken | null = null;
  const url = template.replace(TOKEN, (all, scope: string, key: string) => {
    if (!SCOPES.has(scope)) return all;
    let text: string | null = null;
    if (scope === "project") text = key === "id" && values.project ? String(values.project) : null;
    else {
      const rec = scope === "record" ? values.record : values.selection;
      if (rec) text = key === "id" ? String(rec.id) : key === "type" ? rec.type : tokenText(rec.fields?.[key]);
    }
    if (text === null) {
      missing ??= { scope: scope as EmbedToken["scope"], key };
      return "";
    }
    return encodeURIComponent(text);
  });
  return missing ? { ok: false, missing } : { ok: true, url };
}

/** Whether a template reads relative to the page's record (it has a `{record.…}` token). */
export function embedUsesRecord(template: unknown): boolean {
  return typeof template === "string" && embedTokens(template).some((t) => t.scope === "record");
}

/** Whether a template needs a selected record (it has a `{selection.…}` token). */
export function embedUsesSelection(template: unknown): boolean {
  return typeof template === "string" && embedTokens(template).some((t) => t.scope === "selection");
}
