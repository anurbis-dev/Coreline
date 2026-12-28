# ADR-0114: Single sign-on (OpenID Connect) and two-factor authentication

- Status: accepted
- Date: 2026-12-28

## Context

Studios that buy Coreline by contract expect to sign in with their identity provider (Google Workspace, Microsoft Entra ID, Okta, Keycloak) and expect a second factor on password accounts, as ShotGrid offers. Coreline has its own accounts today (ADR-0009: scrypt hashes, hashed session tokens, API keys; the sign-in page of ADR-0025; account management of ADR-0054; client accounts of ADR-0098). Email delivery is deferred by the owner, so nothing here may depend on sending email. Dependencies stay minimal (AGENTS.md); Node's `crypto` has everything a relying party and a TOTP verifier need (JWK import, RS/PS/ES signature checks, HMAC, AES-GCM, HKDF).

## Options considered

1. **SAML 2.0.** Every listed provider speaks it, but it needs XML canonicalisation and XML signature verification, a notorious source of signature-wrapping vulnerabilities, and no safe implementation is in Node's standard library. A dependency (`xml-crypto` and friends) would be the largest security surface in the server. All four providers speak OpenID Connect as well. Out of scope; reconsider only if a buyer's provider speaks SAML alone.
2. **OpenID Connect, one generic implementation with discovery.** Authorization code flow with PKCE, the ID token checked against the provider's JWKS. One code path serves Google, Entra, Okta, Keycloak and any certified provider. Chosen.
3. **A library (`openid-client`, `jose`).** Both are MIT and well made, but the part Coreline needs (discovery, one token exchange, JWS verification with RS256/PS256/ES256) is ~400 lines on `node:crypto`, and keeping the server free of auth libraries keeps the audit surface in this repository. No dependency added.
4. **Second factor: TOTP (RFC 6238)** works with every authenticator app, offline, without email or SMS. **WebAuthn / passkeys** are stronger and a natural next step, but need a browser ceremony per device and an attestation story; a follow-up. SMS needs a paid gateway and is weak. TOTP chosen, with recovery codes.

## Decision

### Identity providers (OIDC)

- **Table `identity_providers`**: `key` (stable, `^[a-z][a-z0-9_]{0,39}$`, used in URLs), `name` (the button label), `issuer`, `client_id`, `client_secret` (sealed, see Secrets; null for a public client), `scopes` (default `openid email profile`), `claims` (mapping of `email`, `name`, `login` to claim names; defaults `email`, `name`, `preferred_username`), `enabled`, `jit` (just-in-time provisioning, default off), `new_user_groups` (group keys a provisioned user joins), `new_user_admin` (default false), `allowed_domains` (email domains a provisioned user may have; empty means any), `trust_email` (treat the provider's `email` as verified when it sends no `email_verified`, default false). Several providers may exist; each is a button on the sign-in page.
- **Discovery.** `{issuer}/.well-known/openid-configuration` is fetched and cached for an hour; its `issuer` must equal the configured one exactly (OIDC Discovery 4.3). Endpoints must be `https:` (plain `http:` only for loopback hosts, which tests and a local Keycloak use).
- **Flow.** `GET /api/auth/oidc/:key/start?next=` creates a row in `oidc_logins` with a random `state` (stored hashed), `nonce`, PKCE `code_verifier` (S256 challenge sent), the sanitized `next` path, a 10-minute expiry, and the hash of a random browser binding value that is set as an `HttpOnly`, `SameSite=Lax` cookie `coreline_oidc` scoped to the callback path. It redirects to the provider. `GET /api/auth/oidc/callback` requires the state row, the matching browser cookie (a login CSRF link started in another browser fails), and deletes the row in the same statement that reads it, so a replayed callback (the same code and state) is refused even before the provider would refuse the code. The code is exchanged at the token endpoint with the verifier (client authentication `client_secret_basic`, or `client_secret_post` when the provider supports only that, or none for a public client).
- **ID token checks.** Compact JWS only; `alg` must be RS256/384/512, PS256/384/512 or ES256/384/512 (never `none` or HMAC); the key is chosen by `kid` from the provider's JWKS (`jwks_uri`, cached; an unknown `kid` refetches the set at most once a minute, which is how key rotation is followed); `iss` equals the issuer; `aud` contains the client id, and when it has several audiences `azp` equals the client id; `exp` in the future and `iat` not in the future, `nbf` respected, 2 minutes of clock skew; `nonce` equals the stored one; `sub` present. The access token is not used; no userinfo call is needed because the mapped claims are taken from the ID token (Entra, Google, Okta and Keycloak put `email` and `name` there with the `email profile` scopes).
- **Redirect URI.** One per server: `{PUBLIC_URL}/api/auth/oidc/callback`. `PUBLIC_URL` is a new optional environment variable; without it the origin is taken from the request (behind the trusted proxy, its forwarded protocol and host). The provider only redirects to URIs registered with it, so a forged Host header can at worst produce a provider error. The admin screen shows the exact URI to register.

### Linking an SSO identity to an account

`user_identities (provider_id, subject)` is unique; it is the only thing that signs a person in. On a callback:

1. A linked identity signs in its user (if active and a studio account).
2. Otherwise, when the provider says the email is verified (`email_verified === true`, or `trust_email` on the provider), exactly one active studio account with that email (case-insensitive) is linked to the identity and signed in. Two or more accounts with the email, or an unverified email, link nothing.
3. Otherwise, when `jit` is on and the email domain is allowed, a new studio account is created (login from the mapped login claim or the email's local part, normalized, with a numeric suffix when taken; no password), joins `new_user_groups`, gets the Administrator role only when `new_user_admin` is set, and is linked.
4. Otherwise the person sees "no Coreline account for this sign-in" and nothing is created.

An administrator can also link an identity explicitly by subject (`coreline auth link LOGIN --provider KEY --subject SUB`, or the user's page), and unlink one. Client accounts (ADR-0098) are never linked or provisioned: they are outside the studio's directory. Every link, unlink and provisioned account writes a `_user` event in the same transaction; provider changes write `_identity_provider` events with the changed field names and values, the secret only as `"set"` or `"cleared"`.

**Default role for new SSO users: kept simple, as the owner asked.** A provider names groups (whose roles apply, ADR-0009) and whether new users are administrators. The default is *not* administrator: with a Google provider, every Google account could otherwise become an administrator of the studio; the screen offers the switch for studios that want it while roles are being set up. Mapping provider groups or roles from claims is a follow-up.

### Sign-in policy

Three studio settings (ADR-0015 table, journaled as `_settings`), edited only through `PUT /api/admin/auth/policy`, which checks them together (the generic settings route refuses `auth.*` keys):

- `auth.ssoRequired` (default false): studio accounts sign in only through a provider. Password sign-in answers 403 `sso_required`, except for **break-glass** logins.
- `auth.breakGlass` (default `[]`): logins that may still sign in with a password while SSO is required, so a provider outage or misconfiguration cannot lock the studio out. Turning SSO required on is refused unless at least one enabled provider exists and the list names at least one active administrator with a password. Break-glass accounts are the obvious target, so they should have two factors; the policy screen says so.
- `auth.twoFactor`: `"optional"` (default), `"admins"` (administrators with a password must use a second factor), `"everyone"` (every studio account with a password). The policy applies to password sign-ins: an SSO sign-in is not asked for a Coreline code, because the provider enforces its own MFA and a second prompt would only train people to type codes.
- `auth.sessionDays` (default 30, 1–90): the lifetime of an interactive session, password or SSO. SSO sessions get the same lifetime; a person deactivated in Coreline loses every session at once (ADR-0054), but a person removed only in the provider keeps a session until it expires — SCIM provisioning is the follow-up that closes this.

Client accounts (ADR-0098) are untouched by SSO required (they are external people) and by the second-factor policy (their invite links already are a one-person secret; TOTP for them is a follow-up). Local sign-in on a developer machine (ADR-0029) is untouched. `sessions.method` records how each session started (`password`, `password_totp`, `password_recovery`, `sso`, `local`).

### Two-factor authentication (TOTP)

- **RFC 6238**: HMAC-SHA1, 6 digits, 30-second steps; a code from the previous, current or next step is accepted (±30 s of clock drift). The last accepted step is stored per account and a code for that step or an earlier one is refused, so a code seen over a shoulder cannot be used twice. The secret is 20 random bytes, shown base32 and as an `otpauth://totp/Coreline:<login>?secret=…&issuer=Coreline` URI.
- **QR code generated locally**: a small QR encoder in the web client (`apps/web/src/lib/qr.js`, byte mode, error correction M, versions 1–10), drawn as SVG. No external QR service ever sees the secret.
- **Enrolment**: `POST /api/auth/2fa/setup` (needs the current password when the account has one, unless the session is restricted to setup) stores a pending sealed secret for 15 minutes; `POST /api/auth/2fa/enable` with a code from the app switches it on and returns **ten recovery codes** once. Recovery codes are 10 characters from the unambiguous alphabet of ADR-0054 (`xxxxx-xxxxx`, ~50 bits), stored as HMAC-SHA256 under a server key (a database dump alone cannot brute-force them), each usable once. `POST /api/auth/2fa/recovery-codes` replaces all of them (needs a current code). `POST /api/auth/2fa/disable` needs the password and a code, and is refused while the policy requires a second factor for the account.
- **Sign-in**: a right password on an account with a second factor answers `{ twoFactorRequired: true, challenge }` instead of a session. The challenge is a random token, stored hashed with its user, expiring after 5 minutes, allowed 5 wrong codes before it is deleted. `POST /api/auth/login/2fa { challenge, code | recoveryCode, returnToken? }` starts the session. Wrong codes also count per account in a limiter (10 per 15 minutes) across challenges, so new challenges do not reset the budget.
- **Enforced but not enrolled**: when the policy requires a second factor and the account has none, the password sign-in starts a session restricted like ADR-0054's forced password change: it may only read `/api/auth/me`, set up and enable 2FA, and sign out (`two_factor_setup_required`). Because it enrols without asking for the password again, such a session works for 30 minutes after the sign-in; once the second factor is on, it is an ordinary session with its full lifetime. The sign-in page takes the person straight to enrolment.
- **Administrator reset**: `DELETE /api/admin/users/:id/2fa` removes the secret and recovery codes, ends the account's sessions, and journals `{ twoFactor: ["enabled", "reset"] }`. A person who lost their phone and codes asks an administrator; nothing is emailed.

### API keys, the agent, Deck and the CLI

API keys (ADR-0009) authenticate scripts and Decks and are unaffected by SSO required and by the second factor: they are created by a signed-in person, who already passed whatever the policy asks, and are revocable. Changes in the clients:

- **CLI**: `coreline login` asks for the second factor when the server wants one (`--code`, `--recovery-code` or a second stdin line); `coreline login --server URL --token-stdin` stores an API key instead of signing in.
- **Deck**: its sign-in asks for the authenticator code when the server answers with a challenge, then creates its key as before.
- **An SSO-only person gets an API key** by signing in to the web client through their provider, opening My account → API keys → New key, and pasting it into `coreline login --token-stdin`, `CORELINE_TOKEN`, the Python client, or Deck's "Use an API key" sign-in. A browser hand-off for Deck and the CLI (sign in through the provider in the browser, the key delivered to the waiting program) is a follow-up.

### Secrets

The OIDC client secret, TOTP secrets (enabled and pending) are sealed with AES-256-GCM under a key derived from `SESSION_SECRET` by HKDF with its own label (`coreline auth secrets v1`), like webhook secrets (ADR-0091). They are never returned by any route (an administrator sees `hasSecret: true`), never logged, and never in a journal payload (events say `"set"`, `"cleared"`, `"enabled"`, `"reset"`). Without `SESSION_SECRET` the routes that need sealing answer 503 with a clear message; sign-in for accounts without a second factor keeps working. Rotating `SESSION_SECRET` makes sealed secrets unreadable: providers need their secret again and people re-enrol (documented).

### Data model (migration 0054)

`identity_providers`, `user_identities`, `oidc_logins`, `auth_challenges`, `recovery_codes`; on `users`: `totp_secret`, `totp_enabled_at`, `totp_last_step`, `totp_pending`, `totp_pending_at`; on `sessions`: `method`. All additive; existing accounts keep signing in with their passwords, and the policy's defaults change nothing.

## Consequences

- A studio can connect any OIDC provider from Admin → Sign-in or `coreline auth providers`, require SSO with a break-glass account, and require a second factor, without a deploy and without email.
- Security tests use a fake OIDC provider in the test process (its own discovery, JWKS with rotating keys, token endpoint); no external network.
- No new dependency.
- Follow-ups: browser hand-off sign-in for Deck and the CLI; group/role mapping from claims; SCIM deprovisioning; WebAuthn/passkeys; TOTP for client accounts; front-channel/back-channel logout from the provider.
