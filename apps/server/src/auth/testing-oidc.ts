// Test helper: a local OpenID Connect provider (ADR-0114) on 127.0.0.1 with discovery, an authorization endpoint that
// signs a configured person in at once, a token endpoint that checks the client, the code (single use), the redirect
// URI and PKCE, and a JWKS with rotating keys. Tests reach it over loopback HTTP: no external network.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject, constants } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeKey {
  kid: string;
  alg: string;
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  method: string;
  nonce: string;
  claims: Record<string, unknown>;
  used: boolean;
}

const b64 = (v: Buffer | string) => Buffer.from(v).toString("base64url");

export function newKey(alg: "RS256" | "ES256" | "PS256" = "RS256", kid = `k${randomBytes(4).toString("hex")}`): FakeKey {
  const { privateKey, publicKey } = alg === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, alg, privateKey, jwk: { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid, alg, use: "sig" } };
}

/** A compact JWS signed with the key (or unsigned with alg "none" when key is null). */
export function signJwt(claims: Record<string, unknown>, key: FakeKey | null, header: Record<string, unknown> = {}): string {
  const h = b64(JSON.stringify(key ? { alg: key.alg, kid: key.kid, typ: "JWT", ...header } : { alg: "none", typ: "JWT", ...header }));
  const p = b64(JSON.stringify(claims));
  if (!key) return `${h}.${p}.`;
  const data = Buffer.from(`${h}.${p}`);
  const sig =
    key.alg === "ES256"
      ? sign("sha256", data, { key: key.privateKey, dsaEncoding: "ieee-p1363" })
      : key.alg === "PS256"
        ? sign("sha256", data, { key: key.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST })
        : sign("sha256", data, key.privateKey);
  return `${h}.${p}.${b64(sig)}`;
}

export class FakeOidcProvider {
  readonly clientId = "coreline-test";
  readonly clientSecret = `secret-${randomBytes(8).toString("hex")}`;
  issuer = "";
  keys: FakeKey[] = [newKey("RS256")];
  /** The person the authorization endpoint signs in next: claims put in the ID token. */
  person: Record<string, unknown> = { sub: "user-1", email: "ann@studio.test", email_verified: true, name: "Ann Example", preferred_username: "ann" };
  /** Changes the ID token's claims or header just before signing (tests of the checks). */
  tamper: ((claims: Record<string, unknown>) => { claims: Record<string, unknown>; key?: FakeKey | null; header?: Record<string, unknown> }) | null = null;
  /** Overrides discovery fields. */
  discoveryOverride: Record<string, unknown> = {};
  readonly tokenRequests: URLSearchParams[] = [];
  jwksFetches = 0;
  private readonly codes = new Map<string, PendingCode>();
  private server: Server | null = null;

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  /** A new signing key in front; the old ones stay published unless `drop`. */
  rotate(drop = false): FakeKey {
    const k = newKey("RS256");
    this.keys = drop ? [k] : [k, ...this.keys];
    return k;
  }

  /** Follows the authorization redirect the way a browser would and returns the callback URL it leads to. */
  async authorize(authorizationUrl: string): Promise<URL> {
    const res = await fetch(authorizationUrl, { redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status !== 302 || !location) throw new Error(`authorize answered ${res.status}: ${await res.text()}`);
    return new URL(location);
  }

  /** An ID token as the provider would issue it, with defaults filled in. */
  idToken(extra: Record<string, unknown> = {}, key: FakeKey | null = this.keys[0]!): string {
    const now = Math.floor(Date.now() / 1000);
    return signJwt({ iss: this.issuer, aud: this.clientId, iat: now, exp: now + 300, ...this.person, ...extra }, key);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        id_token_signing_alg_values_supported: ["RS256", "ES256"],
        ...this.discoveryOverride,
      });
    }
    if (url.pathname === "/jwks") {
      this.jwksFetches++;
      return json(200, { keys: this.keys.map((k) => k.jwk) });
    }
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      if (q.get("client_id") !== this.clientId || q.get("response_type") !== "code" || !q.get("code_challenge") || !q.get("state") || !q.get("nonce")) return json(400, { error: "invalid_request" });
      const code = randomBytes(16).toString("hex");
      this.codes.set(code, {
        clientId: q.get("client_id")!,
        redirectUri: q.get("redirect_uri")!,
        challenge: q.get("code_challenge")!,
        method: q.get("code_challenge_method") ?? "plain",
        nonce: q.get("nonce")!,
        claims: { ...this.person },
        used: false,
      });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state")!);
      res.writeHead(302, { location: back.toString() });
      return void res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const p = new URLSearchParams(body);
      this.tokenRequests.push(p);
      let clientId = p.get("client_id");
      let secret = p.get("client_secret");
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (basic) {
        const [id, s] = Buffer.from(basic, "base64").toString().split(":").map((v) => decodeURIComponent(v.replace(/\+/g, " ")));
        clientId = id ?? null;
        secret = s ?? null;
      }
      if (clientId !== this.clientId || secret !== this.clientSecret) return json(401, { error: "invalid_client" });
      const pending = this.codes.get(p.get("code") ?? "");
      if (!pending || pending.used) return json(400, { error: "invalid_grant", error_description: "code unknown or already used" });
      pending.used = true;
      if (pending.redirectUri !== p.get("redirect_uri")) return json(400, { error: "invalid_grant", error_description: "redirect_uri" });
      const verifier = p.get("code_verifier") ?? "";
      if (pending.method !== "S256" || b64(createHash("sha256").update(verifier).digest()) !== pending.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" });
      const now = Math.floor(Date.now() / 1000);
      let claims: Record<string, unknown> = { iss: this.issuer, aud: this.clientId, iat: now, exp: now + 300, nonce: pending.nonce, ...pending.claims };
      let key: FakeKey | null = this.keys[0]!;
      let header: Record<string, unknown> = {};
      if (this.tamper) {
        const t = this.tamper(claims);
        claims = t.claims;
        if (t.key !== undefined) key = t.key;
        header = t.header ?? {};
      }
      return json(200, { access_token: "at", token_type: "Bearer", expires_in: 300, id_token: signJwt(claims, key, header) });
    }
    json(404, { error: "not_found" });
  }
}
