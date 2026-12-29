# Single sign-on and two-factor authentication

How to connect Coreline to your studio's identity provider and how two-factor authentication works. The design and
its reasons are in [ADR-0114](decisions/0114-sso-and-two-factor.md); the endpoints are in [API.md](API.md#single-sign-on-and-two-factor-authentication-adr-0114).

Coreline speaks **OpenID Connect** (authorization code flow with PKCE). Any provider that publishes
`<issuer>/.well-known/openid-configuration` works; SAML is not supported.

## Before you start

1. **`PUBLIC_URL`** is the address people open Coreline at, for example `https://coreline.example.com`
   (`deploy/install.sh --domain` sets it). The redirect URI to register at the provider is
   **`<PUBLIC_URL>/api/auth/oidc/callback`**. Without `PUBLIC_URL` the server builds it from the request's host, which
   is fine on a single address but wrong behind a proxy that rewrites hosts.
2. **`SESSION_SECRET`** encrypts the providers' client secrets and every account's two-factor seed. Keep it stable and
   backed up with the database. If it changes, client secrets can no longer be read (re-enter them) and everyone's
   second factor stops working (an administrator resets each one; see below).
3. You need an active administrator **with a password** before requiring SSO: that account is the break-glass account
   that still signs in with a password when the provider is down.

## Add a provider

In the web client: **Admin → Sign-in → Add provider**. Or with the CLI:

```sh
printf '%s' "$CLIENT_SECRET" | coreline auth providers add google \
  --name "Google Workspace" --issuer https://accounts.google.com \
  --client-id 1234.apps.googleusercontent.com --client-secret-stdin \
  --domains studio.com --jit true --groups artists
coreline auth providers check google     # fetches the discovery document and the signing keys
```

| Setting | Meaning |
|---|---|
| Key | A stable internal name (`google`, `okta`); part of the sign-in URL, cannot change. |
| Name | The button label: "Sign in with *Name*". |
| Issuer | Exactly the `issuer` the provider's discovery document announces (trailing slash included if it has one). |
| Client ID, client secret | From the app registration. The secret is write-only: it is never shown again, logged or journaled. Leave it empty for a public client (PKCE only). |
| Scopes | Default `openid email profile`. |
| Claim mapping | Which ID token claims carry the email, the display name and the preferred login (defaults `email`, `name`, `preferred_username`). |
| Allowed email domains | Only these domains are linked by email or created (empty: any). An identity that is already linked keeps signing in; unlink it to stop that. |
| Create accounts on first sign-in (JIT) | Off by default. When on, an unknown person with a verified email in an allowed domain gets an account with the groups below and no password. |
| New users' groups, make new users administrators | Groups for JIT accounts. Roles are given through groups as usual. "Administrators" exists for a first setup; leave it off afterwards. |
| Trust email without `email_verified` | For providers that never send `email_verified` (Entra ID). Only turn on for a provider whose emails you control. |

### How a sign-in finds its account

1. A **linked identity** (provider + subject) wins. Administrators link one on the user's page (**Admin → Access →
   user → Identities → Link**) or with `coreline users link LOGIN --provider KEY --subject SUB`.
2. Otherwise a **verified email** that matches exactly one active studio account links it automatically, once.
3. Otherwise, with JIT on, a **new account** is created. With JIT off the sign-in is refused (`no_account`).

Client (review site) accounts never sign in through SSO.

## Provider notes

### Google Workspace

- Google Cloud console → APIs & Services → Credentials → Create credentials → OAuth client ID → *Web application*.
- Authorised redirect URI: `<PUBLIC_URL>/api/auth/oidc/callback`.
- Issuer: `https://accounts.google.com`.
- Set **Allowed email domains** to your Workspace domain: a Google client accepts any Google account otherwise.

### Microsoft Entra ID (Azure AD)

- Entra admin centre → App registrations → New registration; platform *Web*, redirect URI as above.
- Certificates & secrets → New client secret (note its expiry: renew it before it lapses).
- Issuer: `https://login.microsoftonline.com/<tenant-id>/v2.0` (a single tenant; the `common` endpoint is not
  supported because its issuer differs per tenant).
- Entra does not send `email_verified`: turn on **Trust email without `email_verified`**, or link identities by subject
  (the `oid`-based `sub` claim) instead.
- Add the optional `email` claim to the ID token (Token configuration) if your users' emails are not in it.

### Okta

- Applications → Create App Integration → OIDC → *Web Application*; sign-in redirect URI as above.
- Issuer: `https://<your-org>.okta.com` (the org authorization server) or
  `https://<your-org>.okta.com/oauth2/default` (a custom one). Use the one whose discovery document you checked.
- Assign the app to the people or groups who use Coreline.

### Keycloak

- Clients → Create client → OpenID Connect; *Client authentication* on (confidential) or off (public, PKCE only);
  valid redirect URI as above.
- Issuer: `https://<keycloak-host>/realms/<realm>`.
- Users need a verified email in Keycloak for automatic linking.

## Sign-in policy

**Admin → Sign-in → Policy**, or `coreline auth policy set ...`:

| Setting | Meaning |
|---|---|
| Require SSO | Studio accounts must sign in through a provider. Password sign-in is refused before the password is checked, except for the break-glass accounts. Needs an enabled provider and at least one break-glass account. Client accounts are not affected. |
| Break-glass accounts | Logins that keep password sign-in while SSO is required. They must be active administrators with a password. Keep one, store its password offline, and give it a second factor. |
| Two-factor | `optional` (default), `admins` (administrators must enrol) or `everyone`. A password sign-in of an account that must enrol and has not yet gets a session that can only enrol. SSO sign-ins rely on the provider's own MFA and are not asked for a Coreline code. |
| Session lifetime | Days a browser session lasts, 1–90 (default 30). |

## Two-factor authentication

- People enrol under **My account → Two-factor authentication** (or `coreline me 2fa setup`, then
  `coreline me 2fa enable CODE`). The QR code is drawn in the browser; the secret never leaves the server otherwise.
- Any TOTP app works (Google Authenticator, Microsoft Authenticator, 1Password, Aegis): SHA-1, 6 digits, 30 seconds.
  A code is accepted once, within one step either side, to allow for clock drift.
- Ten **recovery codes** are shown once at enrolment. Each works once instead of an app code. A new set replaces the
  old one (My account, or `coreline me 2fa recovery-codes CODE`).
- Five wrong codes end a sign-in attempt; ten wrong codes in 15 minutes lock the account's second factor for a while.
- **Lost phone and no recovery codes:** an administrator resets the person's second factor on their user page
  (**Reset two-factor**) or with `coreline users 2fa-reset LOGIN`. This also ends their sessions. They enrol again at
  their next sign-in if the policy requires it.

## Deck and the CLI

People sign in to Coreline Deck and the `coreline` command through the same provider, in the system browser
([ADR-0117](decisions/0117-sso-for-deck-and-cli.md)). Nothing extra needs registering at the provider: the browser
goes through the same redirect URI as a web sign-in.

- **Deck**: the sign-in window shows **Sign in with *Name*** for each enabled provider of the server typed in the form.
  The browser opens; once the person has signed in there, Deck continues by itself (the tab says it can be closed).
  **Cancel** stops waiting. Deck keeps an API key named `desktop`, as after a password sign-in.
- **CLI on a computer with a browser**: `coreline login --server URL --sso` (add `--provider KEY` when the server has
  several). The browser opens at the provider; the link is also printed, for a browser that does not open by itself
  (`--no-browser` only prints it). The CLI keeps an SSO session, listed under the account's sessions as
  *Coreline CLI (host name)*; it lasts as long as the policy's session lifetime, and `coreline logout` ends it.
- **CLI over SSH or on a headless machine**: `coreline login --server URL --sso --device` prints an address
  (`<PUBLIC_URL>/device`) and a code such as `BCDF-GHJK`. Open the address on any device, type the code, check that
  the page names the computer you are signing in, and continue with the provider. **This was not me** refuses it.
  Never type a code someone else sent you: whoever started the sign-in gets your account. Use `--device` also on
  machines several people are logged in to at once (terminal servers, shared render nodes).

How it is kept safe: the program proves with a PKCE verifier that it started the sign-in, so a code seen in a browser
history or a log is useless on its own; codes work once and for a minute (loopback) or ten minutes (device code); the
loopback address must be `127.0.0.1` or `[::1]` and match exactly; the session token travels only in a response body,
never in an address; every approval is in the journal as `appSignIn` with the program and the provider. The policy
applies as for a browser sign-in: SSO required is satisfied, the provider's own MFA stands in for Coreline's second
factor, and a deactivated account gets nothing.

## API keys and the agent

API keys keep working whatever the policy: they are the credential of scripts, Deck and the desktop agent.

- **Password accounts with a second factor:** `coreline login` asks for the code (`--code`, `--recovery-code`, or a
  second line on stdin); Deck shows a code field.
- **Scripts and pipelines** use an API key (**My account → API keys → New key**), then
  `printf '%s' "$KEY" | coreline login --server URL --token-stdin`, `CORELINE_TOKEN`, or the Python client.
- Revoking a key or session, deactivating the account or removing its identity link does not depend on the provider:
  do it in Coreline when someone leaves.
