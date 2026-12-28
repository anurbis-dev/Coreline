// The OIDC relying party (ADR-0114) against a local fake provider: discovery, the token exchange with PKCE and a
// single-use code, and every ID token check (signature via JWKS with rotation, issuer, audience, azp, times, nonce).

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedEndpoint, OidcClient, OidcError, pkcePair } from "./oidc.ts";
import { FakeOidcProvider, newKey, signJwt } from "./testing-oidc.ts";

test("endpoints must be https, or http on a loopback host", () => {
  assert.equal(isAllowedEndpoint("https://login.example.com/x"), true);
  assert.equal(isAllowedEndpoint("http://127.0.0.1:8080"), true);
  assert.equal(isAllowedEndpoint("http://localhost/realms/a"), true);
  assert.equal(isAllowedEndpoint("http://login.example.com"), false);
  assert.equal(isAllowedEndpoint("https://user:pw@login.example.com"), false);
  assert.equal(isAllowedEndpoint("javascript:alert(1)"), false);
});

test("PKCE pairs use S256 and differ every time", () => {
  const a = pkcePair();
  const b = pkcePair();
  assert.notEqual(a.verifier, b.verifier);
  assert.match(a.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(a.challenge, /^[A-Za-z0-9_-]{43}$/);
});

describe("OIDC client against a fake provider", () => {
  let fake: FakeOidcProvider;
  const nonce = "nonce-1";
  const expectFor = (client: OidcClient) => async (token: string) => {
    const doc = await client.discover(fake.issuer);
    return client.verifyIdToken(token, { issuer: fake.issuer, clientId: fake.clientId, nonce, jwksUri: doc.jwks_uri });
  };
  const rejects = async (p: Promise<unknown>, pattern: RegExp) => {
    await assert.rejects(p, (e: unknown) => e instanceof OidcError && pattern.test(e.message));
  };

  before(async () => {
    fake = await new FakeOidcProvider().start();
  });
  after(async () => {
    await fake.stop();
  });

  test("discovery is checked: the issuer must be exactly the configured one", async () => {
    const client = new OidcClient();
    const doc = await client.discover(fake.issuer);
    assert.equal(doc.token_endpoint, `${fake.issuer}/token`);
    fake.discoveryOverride = { issuer: "https://evil.example.com" };
    const fresh = new OidcClient();
    await rejects(fresh.discover(fake.issuer), /calls itself/);
    fake.discoveryOverride = { token_endpoint: "http://evil.example.com/token" };
    await rejects(new OidcClient().discover(fake.issuer), /token_endpoint/);
    fake.discoveryOverride = {};
  });

  test("a well-formed token verifies; RS256, PS256 and ES256 are accepted", async () => {
    const client = new OidcClient();
    const verify = expectFor(client);
    const claims = await verify(fake.idToken({ nonce }));
    assert.equal(claims.sub, "user-1");
    const es = newKey("ES256");
    const ps = newKey("PS256");
    fake.keys = [es, ps, ...fake.keys];
    // New kids: the set is refetched once (rotation), then both verify from the cache.
    assert.equal((await new OidcClient().verifyIdToken(fake.idToken({ nonce }, es), { issuer: fake.issuer, clientId: fake.clientId, nonce, jwksUri: `${fake.issuer}/jwks` })).sub, "user-1");
    assert.equal((await new OidcClient().verifyIdToken(fake.idToken({ nonce }, ps), { issuer: fake.issuer, clientId: fake.clientId, nonce, jwksUri: `${fake.issuer}/jwks` })).sub, "user-1");
    fake.keys = fake.keys.slice(2);
  });

  test("signature checks: wrong key, unknown key, alg none, HMAC and tampered payloads are refused", async () => {
    const verify = expectFor(new OidcClient());
    const stranger = newKey("RS256", fake.keys[0]!.kid);
    await rejects(verify(fake.idToken({ nonce }, stranger)), /signature is wrong/);
    await rejects(verify(fake.idToken({ nonce }, newKey("RS256", "unknown-kid"))), /no key unknown-kid/);
    await rejects(verify(signJwt({ iss: fake.issuer, aud: fake.clientId, sub: "x", nonce, iat: 1, exp: 9e9 }, null)), /algorithm "none"/);
    await rejects(verify(signJwt({ iss: fake.issuer, aud: fake.clientId, sub: "x", nonce }, fake.keys[0]!, { alg: "HS256" })), /algorithm "HS256"/);
    const good = fake.idToken({ nonce }).split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(good[1]!, "base64url").toString()), sub: "admin" })).toString("base64url");
    await rejects(verify(`${good[0]}.${forged}.${good[2]}`), /signature is wrong/);
    await rejects(verify("not-a-jwt"), /not a signed JWT/);
  });

  test("claim checks: issuer, audience, azp, expiry, issued-at, not-before, nonce, subject", async () => {
    const verify = expectFor(new OidcClient());
    const now = Math.floor(Date.now() / 1000);
    await rejects(verify(fake.idToken({ nonce, iss: "https://other.example.com" })), /comes from/);
    await rejects(verify(fake.idToken({ nonce, aud: "someone-else" })), /another client/);
    await rejects(verify(fake.idToken({ nonce, aud: [fake.clientId, "other"] })), /authorized party/);
    assert.ok(await verify(fake.idToken({ nonce, aud: [fake.clientId, "other"], azp: fake.clientId })));
    await rejects(verify(fake.idToken({ nonce, azp: "other" })), /authorized party/);
    await rejects(verify(fake.idToken({ nonce, exp: now - 600 })), /expired/);
    assert.ok(await verify(fake.idToken({ nonce, exp: now - 30 })), "within the clock skew");
    await rejects(verify(fake.idToken({ nonce, iat: now + 600 })), /future/);
    await rejects(verify(fake.idToken({ nonce, nbf: now + 600 })), /not valid yet/);
    await rejects(verify(fake.idToken({ nonce: "another" })), /nonce/);
    await rejects(verify(fake.idToken({})), /nonce/);
    await rejects(verify(fake.idToken({ nonce, sub: "" })), /subject/);
  });

  test("key rotation: a token signed by a new key verifies after one refetch; refetches are throttled", async () => {
    let clock = Date.now();
    const client = new OidcClient({ now: () => clock });
    const verify = expectFor(client);
    await verify(fake.idToken({ nonce }));
    const before = fake.jwksFetches;
    const next = fake.rotate();
    assert.ok(await verify(fake.idToken({ nonce }, next)), "unknown kid refetches the set");
    assert.equal(fake.jwksFetches, before + 1);
    // An unknown kid refetches once; the same one again within a minute does not.
    await rejects(verify(fake.idToken({ nonce }, newKey("RS256", "bogus"))), /no key bogus/);
    assert.equal(fake.jwksFetches, before + 2);
    await rejects(verify(fake.idToken({ nonce }, newKey("RS256", "bogus"))), /no key bogus/);
    assert.equal(fake.jwksFetches, before + 2);
    // Many made-up kids: at most ten refetches a minute.
    for (let i = 0; i < 20; i++) await rejects(verify(fake.idToken({ nonce }, newKey("RS256", `made-up-${i}`))), /no key/);
    assert.ok(fake.jwksFetches <= before + 10, `${fake.jwksFetches - before} refetches`);
    // The old key is dropped by the provider: once the cache is stale, its tokens fail.
    const old = fake.keys[1]!;
    fake.rotate(true);
    clock += 2 * 60 * 60 * 1000;
    await rejects(verify(fake.idToken({ nonce }, old)), /no key/);
  });

  test("the token exchange sends the PKCE verifier and the client secret; a code works once", async () => {
    const client = new OidcClient();
    const doc = await client.discover(fake.issuer);
    const { verifier, challenge } = pkcePair();
    const redirect = "http://127.0.0.1:1/api/auth/oidc/callback";
    const auth = new URL(doc.authorization_endpoint);
    for (const [k, v] of Object.entries({ client_id: fake.clientId, response_type: "code", redirect_uri: redirect, state: "s", nonce, code_challenge: challenge, code_challenge_method: "S256" })) auth.searchParams.set(k, v);
    const back = await fake.authorize(auth.toString());
    const code = back.searchParams.get("code")!;
    // Wrong verifier: refused (and the code is spent).
    await rejects(client.exchangeCode(doc, { clientId: fake.clientId, clientSecret: fake.clientSecret }, code, pkcePair().verifier, redirect), /PKCE/);
    const back2 = await fake.authorize(auth.toString());
    const code2 = back2.searchParams.get("code")!;
    await rejects(client.exchangeCode(doc, { clientId: fake.clientId, clientSecret: "wrong" }, code2, verifier, redirect), /invalid_client/);
    const back3 = await fake.authorize(auth.toString());
    const code3 = back3.searchParams.get("code")!;
    const idToken = await client.exchangeCode(doc, { clientId: fake.clientId, clientSecret: fake.clientSecret }, code3, verifier, redirect);
    assert.equal((await client.verifyIdToken(idToken, { issuer: fake.issuer, clientId: fake.clientId, nonce, jwksUri: doc.jwks_uri })).sub, "user-1");
    const last = fake.tokenRequests.at(-1)!;
    assert.equal(last.get("code_verifier"), verifier);
    assert.equal(last.get("client_secret"), null, "the secret goes in the Authorization header, not the body");
    // The same code again: the provider refuses it.
    await rejects(client.exchangeCode(doc, { clientId: fake.clientId, clientSecret: fake.clientSecret }, code3, verifier, redirect), /already used/);
  });
});
