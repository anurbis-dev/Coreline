# ADR-0054: Account management: system fields, password actions, forced change, sessions

- Status: accepted
- Date: 2026-12-04
- Extends: ADR-0009 (accounts, sessions, API keys), ADR-0029 (local sign-in), ADR-0044 (Administrator role), ADR-0012 (CLI)

## Context

The owner asked to see a user's login, password and other system fields, and to let an administrator change them for themselves and for others: reset a password, require a new one at the next sign-in, or set one. Until now the admin screen could only edit a name, the administrator and active flags, the person link and type a new password; nothing showed whether an account had a password, when it last signed in, or which sessions and API keys it had, and account changes were not journaled.

Constraints: rule 2 (every change writes a journal event, and no secret may go into one), rule 3 (administrators only, enforced on the server, on every path), ADR-0044 (an active administrator must always remain), ADR-0029 (the owner tests on their own PC with local sign-in as `admin`, without a password), rule 8 (works on a phone).

## Options considered

1. **Admin-only edits of the users row, no flow for the person.** Small, but "require a new password" means nothing without a flow that enforces it, and a reset would have to send the password through some other channel.
2. **Email-based resets (a link to set a password).** The usual web pattern, but Coreline has no outgoing email yet and many studios run it offline.
3. **Administrator actions plus an enforced change at sign-in**: set a password, reset to a one-time password the administrator hands over in person or by chat, or flag the account; a flagged session can only set a new password until it does.

## Decision

Option 3. An email reset can be added on top when Coreline sends mail.

**Data** (migration `0020_account_management`). `users.must_change_password` (default false), `users.password_changed_at` (null for passwords set before the migration: shown as "unknown"), `users.last_sign_in_at`. Sessions get an `id` (identity, unique), so they can be listed and ended without exposing their token hash, `local` (started by local sign-in) and `user_agent` (cut to 200 characters, to tell sessions apart). The migration only adds columns with defaults; existing sessions get numbers and stay valid. As every migration it runs after the backup `deploy/install.sh` takes (and `start-coreline.cmd` on the developer's PC); it is tested on a populated database copy (`account-routes.test.ts`).

**Password rule.** At least 10 characters, at most 1000, not the login (case-insensitive). It lives in `packages/shared/src/accounts.ts`, so the server enforces and the web client shows the same rule. scrypt hashing is unchanged (ADR-0009).

**Administrator actions** (all administrators only, on the server; rate-limited to 60 per administrator per 15 minutes):

- Edit login (validated, unique), name, email, person, active, administrator. Deactivating or demoting the last active administrator is refused, and an administrator cannot deactivate or demote themselves (ADR-0044). The account local sign-in names (`LOCAL_SIGN_IN`) cannot be renamed: the owner would lock themselves out of their own machine.
- Set a password, optionally with "must change at next sign-in".
- Reset: the server generates a one-time password (16 characters from an alphabet without look-alikes, about 79 bits), answers it once with `Cache-Control: no-store`, and flags the account. The administrator gives it to the person.
- Require a new password at next sign-in, or cancel that, without touching the password. Refused for an account without a password (there is nothing to sign in with; set or reset instead).
- End one session, all sessions, or revoke an API key.
- Sessions end by default when the action is on someone else's account (`revokeSessions` turns it off). On the administrator's own account they stay by default, and the session making the request always stays even when the others end, so an administrator never signs themselves out by accident.

**The forced change.** A session of a flagged account answers `403 { code: "password_change_required" }` on every API route except `GET /auth/me`, `POST /auth/password`, `POST /auth/logout` and the sign-in routes, and gets no WebSocket (an open one is closed with 4401 at once). `POST /auth/login` and `GET /auth/me` say `passwordChangeRequired: true`. The web client then shows only "Set a new password" (current or temporary password, the new one twice, the rule) and goes on to the page the person was opening. The change clears the flag and the same session continues; other sessions end unless the person unticks it.

- **API keys keep working** while the account is flagged. They belong to scripts, the render farm and Coreline Deck, which cannot answer a password prompt; stopping them would break production for a password policy aimed at people. A compromised key is revoked, not password-changed. The flag applies to interactive sessions only.
- **Local sign-in skips the forced change.** It signs in without a password (ADR-0029), so asking for a new password there protects nothing and would only get in the owner's way on their own PC. The flag stays on the account: a password sign-in from any other device is still forced, and "My account" shows it. This is consistent with ADR-0029: local sign-in trusts the machine, not the password.

**The person's own account.** "My account" (`/account`, from the user menu) shows the same system fields, changes the password (the current one is required when the account has one; an account without a password, such as the owner's local `admin`, sets one directly), lists sessions with the current one marked, ends one or all others, and lists and revokes API keys. Wrong current passwords are limited like failed sign-ins: 10 per account in 15 minutes, compared in constant time (scrypt plus `timingSafeEqual`).

**Journal.** Account changes are `_user` events with the user as the entity id: `create` with the initial fields, `update` with `{ field: [before, after] }` for login, name, email, active, isAdmin, person, `mustChangePassword`, and markers that carry no secret: `password: "set" | "reset" | "changed"`, `sessionsRevoked: n`, `apiKeyCreated` / `apiKeyRevoked: { id, name }`. A password, a temporary password or a hash never goes into an event, a log line, or a response other than the one reset answer. Sign-ins themselves (the session row and `last_sign_in_at`) are bookkeeping like `last_seen_at` and are not journaled, as before. `_user` events are read only through the administrators' journal; activity feeds and notifications skip system events already.

**Realtime.** When a batch holds `_user` events, the hub checks every connection's session again (a revoked or flagged session closes) and sends `{ t: "users", ids }` to administrators only, so the users list and an open account page refresh by themselves.

**CLI** (ADR-0012): `coreline users account|sessions|revoke-sessions|revoke-key|set-password|reset-password|require-password-change`, `users update --login --email`, `users add --must-change`, and `coreline me [account]|sessions|revoke-sessions|password`.

## Consequences

- The owner can see and manage every account's password state and sessions from the admin panel and the CLI; people can manage their own.
- A Deck or script that signs in with a password (a session, not an API key) of a flagged account gets `password_change_required` until the person changes the password. Deck's own sign-in handles that answer (it is in `passwordChangeRequired` of the sign-in response): see the last consequence.
- **Temporary passwords expire after 72 hours (2026-12-07).** A password handed over in a chat should not stay usable forever. Migration `0021_temporary_password_expiry` adds `users.password_expires_at` (nullable; existing rows get null, so nothing changes for them; the usual backup runs first). A reset sets it to now + 72 hours; setting a password (an administrator, with or without "must change") or the person changing their own clears it, so only generated passwords expire. After it, the right temporary password is refused at `POST /auth/login` and as the current password of `POST /auth/password` with `403 temporary_password_expired` ("ask an administrator for a new one"); a wrong password still answers `unauthorized`, so expiry tells nothing to someone who does not know the password, and the right one does not count as a failed sign-in. Local sign-in and API keys are unaffected. The account page shows `password.expiresAt` ("Expires …" or "Expired …: reset it again"). The expiry is a constant (`TEMPORARY_PASSWORD_HOURS`); it becomes a setting if studios ask. Nothing new is journaled: the reset event already says `password: "reset"`.
- Deck's sign-in answers `password_change_required` with a message and a button that opens `<server>/account` in the browser (2026-12-07).
- Rate limits are in memory per server process, like the sign-in limits.
- **Administrators change their own password without the current one (2026-12-08, asked by the owner).** An administrator could already set or reset any password, their own included, from the admin routes without knowing it, so asking for the current one on "My account" protected nothing and only got in the way (a forgotten password meant going to the admin page). `POST /auth/password` now skips the current-password check for an administrator (a wrong one sent anyway is ignored and not counted); everything else is the same: the password rule, the cleared flags, the `password: "changed"` journal marker, the calling session staying. "My account" hides the field for administrators; `coreline me password` takes one stdin line. Non-administrators still need it.
