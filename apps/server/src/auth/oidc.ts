// OpenID Connect relying party on node:crypto (ADR-0114): discovery, PKCE, the token exchange, and ID token
// verification against the provider's JWKS with key rotation. No dependency.

import { createHash, createPublicKey, randomBytes, verify as verifySignature, constants, type KeyObject, type JsonWebKey } from "node:crypto";

/** Clock skew allowed on exp, iat and nbf. */
export const CLOCK_SKEW_SECONDS = 120;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const JWKS_TTL_MS = 60 * 60 * 1000;
/**
 * An unknown key id refetches the key set (how rotation is followed), but the same unknown id at most once a minute,
 * and any key set at most ten times a minute, so tokens with made-up ids cannot hammer the provider.
 */
const JWKS_MISS_MS = 60 * 1000;
const JWKS_REFETCHES_PER_MINUTE = 10;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY = 512 * 1024;

export class OidcError extends Error {
  /** A short code the sign-in page translates; the message is for logs and administrators. */
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

/** https, or http to a loopback host (tests, a Keycloak on the same machine). */
export function isAllowedEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

const b64url = (b: Buffer) => b.toString("base64url");

/** A PKCE pair (RFC 7636, S256). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

export const randomToken = (bytes = 32) => b64url(randomBytes(bytes));

async function getJson(fetcher: FetchLike, url: string, init?: Parameters<FetchLike>[1]): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetcher(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw new OidcError("provider_unreachable", `cannot reach ${new URL(url).origin}: ${(e as Error).message}`);
  }
  const text = await res.text();
  if (text.length > MAX_BODY) throw new OidcError("provider_error", `${new URL(url).origin} answered with too much data`);
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new OidcError("provider_error", `${new URL(url).origin} did not answer with JSON (HTTP ${res.status})`);
  }
  return { status: res.status, body };
}

/** Provider metadata and keys, cached per issuer and per key set. */
export class OidcClient {
  private readonly fetcher: FetchLike;
  private readonly discoveries = new Map<string, { doc: Discovery; at: number }>();
  private readonly keySets = new Map<string, { keys: JsonWebKey[]; at: number }>();
  /** Key ids looked for in a fresh key set and not found, per key set URL, with when. */
  private readonly misses = new Map<string, number>();
  private refetches: number[] = [];
  private readonly now: () => number;

  constructor(options: { fetch?: FetchLike; now?: () => number } = {}) {
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
  }

  /** Forgets cached metadata and keys of an issuer (its provider was changed). */
  forget(issuer: string): void {
    const doc = this.discoveries.get(issuer)?.doc;
    if (doc) this.keySets.delete(doc.jwks_uri);
    this.discoveries.delete(issuer);
  }

  async discover(issuer: string): Promise<Discovery> {
    const cached = this.discoveries.get(issuer);
    if (cached && this.now() - cached.at < DISCOVERY_TTL_MS) return cached.doc;
    if (!isAllowedEndpoint(issuer)) throw new OidcError("provider_misconfigured", "the issuer must be an https URL");
    const url = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
    const { status, body } = await getJson(this.fetcher, url);
    if (status !== 200 || !body || typeof body !== "object") throw new OidcError("provider_error", `discovery at ${url} answered HTTP ${status}`);
    const doc = body as Discovery;
    // OIDC Discovery 4.3: the issuer in the document must be exactly the one asked for.
    if (doc.issuer !== issuer) throw new OidcError("provider_misconfigured", `the provider calls itself "${String(doc.issuer)}", not "${issuer}"`);
    for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
      if (typeof doc[k] !== "string" || !isAllowedEndpoint(doc[k])) throw new OidcError("provider_misconfigured", `the provider's ${k} is missing or not https`);
    }
    this.discoveries.set(issuer, { doc, at: this.now() });
    return doc;
  }

  /** The key for a token header; an unknown kid refetches the set (throttled), so rotation is followed. */
  async key(jwksUri: string, kid: string | undefined, alg: string): Promise<KeyObject> {
    const pick = (keys: JsonWebKey[]) => {
      const fit = keys.filter((k) => keyFits(k, alg));
      if (kid !== undefined) return fit.find((k) => k.kid === kid);
      return fit.length === 1 ? fit[0] : undefined;
    };
    let set = this.keySets.get(jwksUri);
    const stale = !set || this.now() - set.at >= JWKS_TTL_MS;
    let jwk = set && !stale ? pick(set.keys) : undefined;
    const missKey = `${jwksUri} ${kid ?? ""} ${alg}`;
    const now = this.now();
    this.refetches = this.refetches.filter((t) => now - t < 60_000);
    const recentMiss = now - (this.misses.get(missKey) ?? -Infinity) < JWKS_MISS_MS;
    if (!jwk && (stale || (!recentMiss && this.refetches.length < JWKS_REFETCHES_PER_MINUTE))) {
      this.refetches.push(now);
      const { status, body } = await getJson(this.fetcher, jwksUri);
      const keys = (body as { keys?: unknown })?.keys;
      if (status !== 200 || !Array.isArray(keys)) throw new OidcError("provider_error", `the key set at ${jwksUri} answered HTTP ${status}`);
      set = { keys: keys as JsonWebKey[], at: this.now() };
      this.keySets.set(jwksUri, set);
      jwk = pick(set.keys);
      if (!jwk) {
        if (this.misses.size > 1000) this.misses.clear();
        this.misses.set(missKey, now);
      }
    }
    if (!jwk) throw new OidcError("invalid_token", `no key ${kid ?? "(no kid)"} for ${alg} in the provider's key set`);
    let key: KeyObject;
    try {
      key = createPublicKey({ key: jwk, format: "jwk" });
    } catch (e) {
      throw new OidcError("invalid_token", `the provider's key ${kid ?? ""} cannot be read: ${(e as Error).message}`);
    }
    if (key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new OidcError("invalid_token", "the provider's RSA key is shorter than 2048 bits");
    return key;
  }

  /** Exchanges the authorization code for tokens; returns the ID token. */
  async exchangeCode(
    doc: Discovery,
    client: { clientId: string; clientSecret: string | null },
    code: string,
    verifier: string,
    redirectUri: string,
  ): Promise<string> {
    const params = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    const methods = doc.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    if (client.clientSecret === null) params.set("client_id", client.clientId);
    else if (!methods.includes("client_secret_basic") && methods.includes("client_secret_post")) {
      params.set("client_id", client.clientId);
      params.set("client_secret", client.clientSecret);
    } else {
      // RFC 6749 2.3.1: both parts form-encoded before base64.
      const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, "+");
      headers.authorization = `Basic ${Buffer.from(`${enc(client.clientId)}:${enc(client.clientSecret)}`).toString("base64")}`;
    }
    const { status, body } = await getJson(this.fetcher, doc.token_endpoint, { method: "POST", headers, body: params.toString() });
    const b = (body ?? {}) as { id_token?: unknown; error?: unknown; error_description?: unknown };
    if (status !== 200) {
      const why = typeof b.error === "string" ? `${b.error}${typeof b.error_description === "string" ? `: ${b.error_description}` : ""}` : `HTTP ${status}`;
      throw new OidcError("code_rejected", `the provider refused the code (${why})`);
    }
    if (typeof b.id_token !== "string") throw new OidcError("provider_error", "the provider sent no ID token (is the openid scope requested?)");
    return b.id_token;
  }

  /** Verifies an ID token's signature and claims (OIDC Core 3.1.3.7); returns its claims. */
  async verifyIdToken(token: string, expect: { issuer: string; clientId: string; nonce: string; jwksUri: string }): Promise<Record<string, unknown>> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new OidcError("invalid_token", "the ID token is not a signed JWT");
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: unknown; kid?: unknown; crit?: unknown };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    } catch {
      throw new OidcError("invalid_token", "the ID token cannot be read");
    }
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new OidcError("invalid_token", "the ID token has no claims");
    const alg = typeof header.alg === "string" ? header.alg : "";
    if (!ALGORITHMS[alg]) throw new OidcError("invalid_token", `the ID token's algorithm "${alg}" is not accepted`);
    if (header.crit !== undefined) throw new OidcError("invalid_token", "the ID token has critical header parameters");
    const key = await this.key(expect.jwksUri, typeof header.kid === "string" ? header.kid : undefined, alg);
    if (!verifyJws(alg, key, Buffer.from(`${h}.${p}`), Buffer.from(s, "base64url"))) throw new OidcError("invalid_token", "the ID token's signature is wrong");

    const now = Math.floor(this.now() / 1000);
    if (claims.iss !== expect.issuer) throw new OidcError("invalid_token", `the ID token comes from "${String(claims.iss)}", not "${expect.issuer}"`);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(expect.clientId)) throw new OidcError("invalid_token", "the ID token is meant for another client");
    if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== expect.clientId) throw new OidcError("invalid_token", "the ID token's authorized party is another client");
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= now) throw new OidcError("invalid_token", "the ID token has expired");
    if (typeof claims.iat !== "number" || claims.iat - CLOCK_SKEW_SECONDS > now) throw new OidcError("invalid_token", "the ID token was issued in the future");
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - CLOCK_SKEW_SECONDS > now)) throw new OidcError("invalid_token", "the ID token is not valid yet");
    if (typeof claims.nonce !== "string" || claims.nonce !== expect.nonce) throw new OidcError("invalid_token", "the ID token's nonce does not match this sign-in");
    if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw new OidcError("invalid_token", "the ID token has no subject");
    return claims;
  }
}

/** Accepted JWS algorithms: asymmetric only (never "none" or HMAC, which a client secret could forge). */
const ALGORITHMS: Record<string, { hash: string; kty: "RSA" | "EC"; pss?: boolean; crv?: string }> = {
  RS256: { hash: "sha256", kty: "RSA" },
  RS384: { hash: "sha384", kty: "RSA" },
  RS512: { hash: "sha512", kty: "RSA" },
  PS256: { hash: "sha256", kty: "RSA", pss: true },
  PS384: { hash: "sha384", kty: "RSA", pss: true },
  PS512: { hash: "sha512", kty: "RSA", pss: true },
  ES256: { hash: "sha256", kty: "EC", crv: "P-256" },
  ES384: { hash: "sha384", kty: "EC", crv: "P-384" },
  ES512: { hash: "sha512", kty: "EC", crv: "P-521" },
};

function keyFits(k: JsonWebKey, alg: string): boolean {
  const a = ALGORITHMS[alg];
  if (!a || !k || typeof k !== "object" || k.kty !== a.kty) return false;
  if (k.use !== undefined && k.use !== "sig") return false;
  if (k.alg !== undefined && k.alg !== alg) return false;
  if (a.crv && k.crv !== a.crv) return false;
  return true;
}

function verifyJws(alg: string, key: KeyObject, data: Buffer, signature: Buffer): boolean {
  const a = ALGORITHMS[alg]!;
  try {
    if (a.kty === "EC") return verifySignature(a.hash, data, { key, dsaEncoding: "ieee-p1363" }, signature);
    if (a.pss) return verifySignature(a.hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, signature);
    return verifySignature(a.hash, data, { key, padding: constants.RSA_PKCS1_PADDING }, signature);
  } catch {
    return false;
  }
}
