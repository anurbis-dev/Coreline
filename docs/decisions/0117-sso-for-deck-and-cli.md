# ADR-0117: Provider sign-in for Coreline Deck and the CLI (browser hand-off)

- Status: accepted
- Date: 2026-12-28

## Context

ADR-0114 added OpenID Connect single sign-on and TOTP to the web client. Deck (ADR-0047, ADR-0049) and the `coreline`
CLI (ADR-0012) still sign in with a password (+ second factor), local sign-in, or a pasted API key. A person whose
studio requires SSO, or who has no Coreline password at all, must open the web client, create an API key and paste it
into `coreline login --token-stdin` or Deck. That is a chore, and pasted keys never expire.

A desktop program must not show the provider's sign-in page itself (an embedded browser lets the program read the
password, breaks the provider's own MFA and passkeys, and is refused by Google). The standard answer is to let the
system browser do the sign-in and hand a one-time result back to the waiting program: OAuth 2.0 for Native Apps
(RFC 8252, loopback redirect) and the Device Authorization Grant (RFC 8628) for machines without a browser.

## Options considered

1. **Loopback redirect (RFC 8252 §7.3).** The program listens on `127.0.0.1` on a random port, opens the system
   browser at Coreline, which runs the normal provider sign-in and then redirects the browser to
   `http://127.0.0.1:<port>/callback?code=…&state=…`. The program exchanges the code, with its PKCE verifier, for a
   token. One click when the browser is already signed in at the provider. Needs a browser on the same machine.
2. **Device code (RFC 8628).** The program asks for a pair of codes, prints a URL and a short user code, and polls. The
   person opens the URL on any device, types the code, signs in at the provider. Works over SSH and on headless
   render nodes, but is phishable: an attacker can start a request and send someone the code. Mitigated by making the
   person type the code (no pre-filled link), showing what is asking and when, and an explicit confirm/deny step.
3. **Custom URL scheme (`coreline-deck://`).** Deck already registers one, but any program can claim a scheme on some
   platforms, and the CLI has none. Loopback is the RFC's recommendation for desktop programs.
4. **Reuse an existing browser session to approve** (no provider round trip when the web client is already signed in).
   Faster, but a password session in that browser would then mint CLI credentials and the policy reasoning of ADR-0114
   (password sign-ins pass the second factor, SSO sign-ins rely on the provider's MFA) would need a second set of
   rules. Not now: every hand-off is a fresh provider sign-in, which is usually one click at the provider.

## Decision

**Both flows, one table.** Loopback is the default for Deck and `coreline login --sso`; `--device` selects the device
flow for SSH and headless use. Both end in the same thing: a Coreline **session** (`sessions.method = 'sso'`) for the
account the provider sign-in resolved (ADR-0114's linking rules, JIT included), returned to the program in a response
body, never in a URL.

### The hand-off record (`auth_handoffs`, migration 0057)

One row per waiting program: `flow` (`loopback` | `device`), `client` (`cli` | `deck`), an optional `client_name` (the
computer's host name, shown to the person), the PKCE `code_challenge` (S256 only), for loopback the exact
`redirect_uri` and the program's `state`, for device the hashed `device_code` and hashed `user_code`, `status`
(`pending` → `approved` | `denied`), the approving `user_id`, the hashed one-time `code` (loopback), polling bookkeeping
(`interval_seconds`, `last_polled_at`, `polls`), and `expires_at` (10 minutes). Rows are deleted when used, refused or
expired. `oidc_logins` gains `handoff_id` (cascade), so the provider callback knows that the sign-in belongs to a
program and not to the browser.

### Loopback flow

1. The program creates a PKCE pair and a random `state`, listens on `127.0.0.1:<random port>`, and opens
   `GET /api/auth/handoff/authorize?provider=KEY&client=cli|deck&name=HOST&redirect_uri=http://127.0.0.1:PORT/callback&code_challenge=…&code_challenge_method=S256&state=…`.
2. The server checks the redirect URI strictly: `http:`, host `127.0.0.1` or `[::1]` (not `localhost`, which DNS or a
   hosts file can point elsewhere), a port ≥ 1024, a short path, no user info, query or fragment. Any port is allowed,
   as RFC 8252 requires. It stores the hand-off and starts the ADR-0114 provider sign-in for it (state, nonce, PKCE
   towards the provider, the `coreline_oidc` browser binding cookie).
3. The provider callback (`/api/auth/oidc/callback`) runs every ADR-0114 check. For a hand-off it does not set a
   browser cookie: it marks the hand-off approved for the resolved account, issues a random one-time code (stored
   hashed, valid for **60 seconds**), and redirects to `redirect_uri?code=…&state=…`. A refused sign-in (no account,
   domain not allowed, provider error) redirects to `redirect_uri?error=CODE&state=…`, so the program stops waiting.
4. The program checks `state`, then `POST /api/auth/handoff/token { code, codeVerifier, redirectUri }`. The row is
   deleted in the statement that finds it, so a code works once; the redirect URI must equal the stored one (a code
   sent to another port is refused) and `S256(codeVerifier)` must equal the stored challenge (a stolen code alone is
   useless). The answer is `{ token, user, expiresAt }` with `Cache-Control: no-store`.
5. The program answers the browser with a redirect to the web page `/app-signed-in?app=cli|deck` (or `&error=CODE`),
   which says, translated, that the person can return to the program. No code or token is in that address.

The code travels in a URL only to the loopback listener, as in every OAuth native flow; it is not a credential without
the verifier, lives a minute, and works once. Session tokens never appear in any URL.

### Device flow

1. `POST /api/auth/handoff/device { client, name?, codeChallenge, codeChallengeMethod: "S256" }` →
   `{ deviceCode, userCode, verificationUri, expiresIn: 600, interval: 5 }`. The user code is eight letters from 20
   consonants (`BCDF-GHJK` style, RFC 8628 §6.1; ~34 bits), entered case-insensitively with or without the dash.
2. The person opens `<server>/device` (a public web page), types the code. `POST /api/auth/handoff/device/lookup`
   shows what is asking ("Coreline CLI on render-07, asked 1 minute ago") and the provider buttons; **Deny**
   (`POST /api/auth/handoff/device/deny`) refuses it. The lookup marks the browser with an `HttpOnly`,
   `SameSite=Strict` cookie (`coreline_device`, its hash stored on the request). A provider button opens
   `GET /api/auth/handoff/device/start?user_code=…&provider=KEY`, which continues only with that cookie: a link sent
   by someone else straight to the start route cannot skip the page that shows what is asking. Then the same provider
   sign-in as above; its callback approves the hand-off and sends the browser to `/app-signed-in?app=cli&flow=device`.
3. The program polls `POST /api/auth/handoff/device/token { deviceCode, codeVerifier }` and gets RFC 8628's answers as
   error codes: `authorization_pending`, `slow_down` (polled faster than the interval; the interval grows by 5 s),
   `access_denied`, `expired_token`; and finally the session. A wrong verifier deletes the request. At most 150 polls
   per request.

PKCE is required in the device flow too: the device code alone (for example from a terminal scroll-back or a log) does
not redeem the request.

### Policy (ADR-0114)

- **SSO required**: satisfied; this is a provider sign-in.
- **Second factor**: not asked, as for every SSO sign-in (the provider enforces its own MFA).
- **Enrol-only and password-change sessions** cannot arise (the session is opened with method `sso`, never restricted),
  and the exchange refuses to hand out a restricted session if one ever were.
- **Session lifetime** is `auth.sessionDays`, like a browser SSO session. The account must still be an active studio
  account at the exchange; client accounts are never linked (ADR-0114).

### What the programs keep

- **CLI** stores the session token in `~/.coreline/cli.json` like a password sign-in. It is listed under the account's
  sessions as method `sso` with the user agent `Coreline CLI (<host>)`, expires with the policy, and ends with
  `coreline logout` or the account page.
- **Deck** turns the session into its `desktop` API key and closes the session, exactly as it does after a password
  sign-in (ADR-0049): the key is listed under API keys, revocable, and revoked on sign-out.

### Limits and journal

Per address: 200 hand-offs started per 15 minutes (each waits in the database), 100 failed user-code lookups or denials
per 15 minutes, 30 failed code exchanges per 15 minutes. Approving a hand-off writes a `_user` event
`{ appSignIn: { client, flow, provider } }` in the same transaction; no code, token, verifier or user code is ever in an
event, a log line or a response other than the one that hands it out.

### CLI and Deck

- `coreline login --sso [--server URL] [--provider KEY] [--device] [--no-browser]`. Without `--provider`, the only
  enabled provider is used; with several, the CLI lists them. Loopback prints the URL as well as opening the browser
  (`--no-browser` only prints it). The loopback listener gives up after 10 minutes, Ctrl+C stops it.
- Deck's sign-in window shows a **Sign in with <provider>** button per enabled provider of the server typed in the
  form (`GET /api/auth/providers`), with a waiting state and **Cancel** while the browser is open.

## Consequences

- SSO-only people sign in to Deck and the CLI with one click; pasted API keys remain for scripts.
- Loopback on a shared multi-user machine (a terminal server, a shared render node): another local user could listen
  on a port and send someone a sign-in link aimed at it (RFC 8252 §8.3). docs/sso.md tells people to use `--device`
  on shared machines; a consent page before the provider for loopback sign-ins is a follow-up if studios need it.
- The device flow is phishable by design; the confirmation page and typed codes reduce it, and the `appSignIn` events
  make it auditable. Studios that do not want it cannot switch it off yet (a policy switch is a small follow-up if
  asked).
- Security tests (`apps/server/src/api/handoff-routes.test.ts`) run both flows against the fake provider: PKCE and
  redirect binding, replay, expiry, wrong port, polling limits, denial, policy, and that no token reaches a URL or the
  journal.
- Follow-ups: approving from an existing browser session; a studio switch for the device flow; a loopback consent
  page; the Python client.
