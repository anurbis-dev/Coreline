// Network safety for outgoing webhooks (ADR-0091): which URLs a hook may have and which addresses it may reach.
// Hooks reach only public addresses unless the operator allowlists a private target (WEBHOOK_ALLOW_PRIVATE). The
// sender resolves the host itself and connects to the address it checked (no DNS rebinding); this file holds the
// checks it and the save path share.

import { BlockList, isIP } from "node:net";

/** Addresses a hook may never reach unless allowlisted: anything not on the public internet. */
const BLOCKED: Array<[string, number, "ipv4" | "ipv6"]> = [
  ["0.0.0.0", 8, "ipv4"], // "this network", unspecified
  ["10.0.0.0", 8, "ipv4"], // private
  ["100.64.0.0", 10, "ipv4"], // carrier-grade NAT
  ["127.0.0.0", 8, "ipv4"], // loopback
  ["169.254.0.0", 16, "ipv4"], // link-local, cloud metadata (169.254.169.254)
  ["172.16.0.0", 12, "ipv4"], // private
  ["192.0.0.0", 24, "ipv4"], // IETF protocol assignments
  ["192.0.2.0", 24, "ipv4"], // documentation
  ["192.88.99.0", 24, "ipv4"], // 6to4 relay
  ["192.168.0.0", 16, "ipv4"], // private
  ["198.18.0.0", 15, "ipv4"], // benchmarking
  ["198.51.100.0", 24, "ipv4"], // documentation
  ["203.0.113.0", 24, "ipv4"], // documentation
  ["224.0.0.0", 4, "ipv4"], // multicast
  ["240.0.0.0", 4, "ipv4"], // reserved, broadcast
  ["::", 96, "ipv6"], // unspecified, loopback, IPv4-compatible (::a.b.c.d)
  ["::ffff:0:0:0", 96, "ipv6"], // SIIT IPv4-translated
  ["64:ff9b::", 96, "ipv6"], // NAT64 (reaches IPv4 through a gateway)
  ["64:ff9b:1::", 48, "ipv6"], // local NAT64
  ["100::", 64, "ipv6"], // discard
  ["2001::", 23, "ipv6"], // IETF protocol assignments (Teredo included)
  ["2001:db8::", 32, "ipv6"], // documentation
  ["2002::", 16, "ipv6"], // 6to4 (embeds IPv4)
  ["fc00::", 7, "ipv6"], // unique local
  ["fe80::", 10, "ipv6"], // link-local
  ["fec0::", 10, "ipv6"], // site-local (deprecated)
  ["ff00::", 8, "ipv6"], // multicast
];

const blocked = new BlockList();
for (const [net, prefix, family] of BLOCKED) blocked.addSubnet(net, prefix, family);

const familyOf = (address: string): "ipv4" | "ipv6" | null => {
  const v = isIP(address);
  return v === 4 ? "ipv4" : v === 6 ? "ipv6" : null;
};

/** Whether an IP address is outside the public internet (IPv4-mapped IPv6 forms are checked as their IPv4). */
export function isPrivateAddress(address: string): boolean {
  const family = familyOf(address);
  if (!family) return true;
  return blocked.check(address, family);
}

/** The operator's allowlist of private targets (WEBHOOK_ALLOW_PRIVATE): CIDRs, single addresses, host names. */
export interface AllowList {
  /** Whether a host name (as written in a URL, lowercase) is allowlisted by name. */
  host(name: string): boolean;
  /** Whether an address is in an allowlisted range. */
  address(address: string): boolean;
  readonly empty: boolean;
}

export class AllowListError extends Error {}

/** Parses `WEBHOOK_ALLOW_PRIVATE`: comma-separated CIDRs (`192.168.1.0/24`), addresses or host names. */
export function parseAllowList(text: string | undefined): AllowList {
  const names = new Set<string>();
  const list = new BlockList();
  let empty = true;
  for (const raw of (text ?? "").split(",")) {
    const item = raw.trim().toLowerCase();
    if (!item) continue;
    empty = false;
    const parts = item.split("/");
    if (parts.length > 2) throw new AllowListError(`WEBHOOK_ALLOW_PRIVATE: "${item}" has more than one "/"`);
    const [net, prefixText] = parts as [string, string | undefined];
    const family = familyOf(net);
    if (family) {
      const max = family === "ipv4" ? 32 : 128;
      // A slash needs a number after it: "10.0.0.0/" must not read as /0, which would allow every address.
      const prefix = prefixText === undefined ? max : /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : NaN;
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) throw new AllowListError(`WEBHOOK_ALLOW_PRIVATE: "${item}" has a bad prefix length`);
      list.addSubnet(net, prefix, family);
    } else if (prefixText === undefined && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(item)) {
      names.add(item);
    } else throw new AllowListError(`WEBHOOK_ALLOW_PRIVATE: "${item}" is neither an address, a CIDR nor a host name`);
  }
  return {
    host: (name) => names.has(name.toLowerCase()),
    address: (address) => {
      const family = familyOf(address);
      return family !== null && list.check(address, family);
    },
    empty,
  };
}

export const NO_ALLOW_LIST: AllowList = parseAllowList("");

export const MAX_URL_LENGTH = 2000;

/** A URL host without IPv6 brackets or a trailing dot (`localhost.` is `localhost`). */
export function hostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();
}

/**
 * Why a hook URL is refused when saved, or null when it is accepted. Checks what can be checked without DNS: the
 * scheme (https; http only for an allowlisted target), no credentials, and a literal address that is private and not
 * allowlisted. Names are resolved and checked again at every send.
 */
export function urlProblem(text: string, allow: AllowList): string | null {
  if (text.length > MAX_URL_LENGTH) return `a URL is at most ${MAX_URL_LENGTH} characters`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "not a valid URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "a webhook URL starts with https://";
  if (url.username || url.password) return "a webhook URL may not carry a user name or password; the signature authenticates the sender";
  const host = hostOf(url);
  if (!host) return "the URL has no host";
  const literal = familyOf(host) !== null;
  const allowed = allow.host(host) || (literal && allow.address(host));
  if (url.protocol === "http:" && !allowed) return "plain http:// is allowed only for a private target the server's operator allowlisted (WEBHOOK_ALLOW_PRIVATE); use https://";
  if (literal && isPrivateAddress(host) && !allowed) return "the URL points at a private or local address; the server's operator can allowlist it (WEBHOOK_ALLOW_PRIVATE)";
  if (!literal && (host === "localhost" || host.endsWith(".localhost")) && !allowed) return "the URL points at this machine; the server's operator can allowlist it (WEBHOOK_ALLOW_PRIVATE)";
  return null;
}
