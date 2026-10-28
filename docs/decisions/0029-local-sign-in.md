# ADR-0029: Signing in without a password on the developer's own machine

- Status: accepted
- Date: 2026-10-28

## Context

The owner runs Cuetrack on their own PC to review the prototype (`start-cuetrack.cmd`) and asked to stop typing the administrator's password there. Weakening the password is not an option: passwords have a minimum length (ADR-0009), and the server listens on every interface, so other devices on the network can reach it.

## Options considered

1. **A short or empty administrator password.** Anyone on the same network could sign in.
2. **An auto-filled password in the browser.** Still a password, and it lives in the browser's store.
3. **A local sign-in switch**: the server, when configured for it, starts a session for one named user without a password, but only for requests that come from the same machine.

## Decision

Option 3.

- `LOCAL_SIGN_IN=<login>` in `.env` turns it on. It is off by default and in every deployment: the server ignores it, with a warning, when `COOKIE_SECURE` or `TRUST_PROXY` is set (both mark a server behind HTTPS or a proxy).
- A request counts as local only when all of these hold:
  - its TCP peer is a loopback address (`127.0.0.1`, `::1`, or the IPv4-mapped form);
  - it carries no `X-Forwarded-For` or `Forwarded` header (nothing relays it);
  - its `Host` is `localhost`, `127.0.0.1`, or `[::1]` (a page on another site that rebinds its DNS name to this machine sends its own name);
  - its `Origin`, when present, is on one of those hosts.
- `GET /api/auth/local` says whether local sign-in is available to this request and for which login; `POST /api/auth/local` starts an ordinary session (cookie, or token with `returnToken`) for that user if they are active. Otherwise both answer as if the feature did not exist (`{ login: null }`, 404).
- The web sign-in page signs in by itself when local sign-in is available, except right after the person signed out in that tab; then it offers a "Continue as …" button next to the usual form.
- CLI: `cuetrack login --server http://localhost:3000 --local`.

## Consequences

- On the owner's PC the browser opens straight into Cuetrack; other devices on the network still need the password.
- Anything running on the same machine can sign in as that user. This is acceptable on a single-person development machine and is why the switch is off unless set.
- A tunnel or proxy running on the same machine (for example a Cloudflare Tunnel to a home PC) connects from loopback, but it sends the public host name and forwarding headers, so its requests never count as local.
- The sessions are ordinary ones: sign-out, expiry, and the journal's actor work as with a password.
