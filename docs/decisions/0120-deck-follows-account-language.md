# ADR-0120: Coreline Deck follows the account language

- Status: accepted
- Date: 2026-12-29

## Context

ADR-0115 gave every account a language (`users.language`, null = the device's) and Russian catalogs to Deck, but Deck
chose its catalog from the system languages only. ADR-0119 made the server resolve schema display names per reader
(account language, else `Accept-Language`, else English), and left Deck and its DCC panels to "follow the account the
agent signed in with". Three gaps remained:

- Deck never read the account language, so a Russian account on an English system saw an English Deck.
- The agent sent no `Accept-Language`, so an account without a language read schema names in English even on a
  Russian system, while Deck's own strings followed the system.
- A language change did not reach a running agent: the server refreshed the user record of open sockets on a `_user`
  event but kept their old schema copy and told the socket nothing, and the agent kept its cached `GET /api/schema`
  (the panels' field and status names) until the next schema change. Deck's window also showed a task's type by its key.

## Options considered

1. **How Deck learns the account language.**
   - Deck polls `GET /api/auth/me`: a server call every few seconds per workstation for a rare change.
   - **The agent's sync socket carries it**: `hello` includes the account's `language`, and the server sends
     `{ t: "language", language }` to that user's sockets when it changes. The agent reports it in `GET /status`, which
     Deck already reads every 15 seconds and at once when the agent's `/events` stream says so. Deck also stores it
     with the signed-in user (from sign-in and `GET /api/auth/me` at start), so an offline start is in the right
     language before the agent connects.
2. **A language setting in Deck.** Deck has none; adding "Follow account / English / Russian" would make two places to
   change one choice. **None**: the account language is changed on the web or with `coreline me language`.
3. **Schema names in Deck.** Translate on the client from a names map (refused by ADR-0119), or **let the server
   resolve them**: the agent sends Deck's system languages as `Accept-Language` on REST and on the socket (used only
   when the account has no language), drops its schema copy on a language change, and Deck reads type names from the
   agent's `GET /meta/<type>`, which now also returns the type's `label`.

## Decision

- **Server.** `hello` on `/api/ws` carries `language` (the account's choice or null). When a `_user` event changes an
  open socket's account language, its access is compiled again for the new language and it receives
  `{ t: "language", language }`. Only the account's own sockets hear it. Other clients ignore the message.
- **Agent.** `CORELINE_ACCEPT_LANGUAGE` (set by Deck to the system languages, `ru-RU,en-US`) goes out as
  `Accept-Language` on every server call and on the sync socket. `Sync` keeps `language` from `hello` and `language`
  messages; on a change its language listeners run: the local API drops its schema copy and emits `event: schema` on
  `/events`. `GET /status` reports `language`; `GET /meta/<type>` adds the type's `label`.
- **Deck.** The UI language is the account language when set, else the system's (`messagesFor`, unchanged rules).
  `Launcher` keeps it on the session user (written to `agent.json` with the user) from sign-in, `GET /api/auth/me` and
  the agent's `/status`; `state().language` is the account choice. The main process rebuilds its translator, the tray
  and the window title on a change; the window rebuilds its translator and redraws its current view, keeping
  what it holds (no reload: the window is small and redraws every view from state). Program rows show the task type's
  label from `GET /meta/<type>`, cached per language and dropped on `event: schema`.

## Consequences

- One choice, on the account, drives the web client, Deck, its DCC panels and the CLI's schema names.
- A language change shows in an open Deck within a second (socket message, then `/events`), else at the next 15-second
  poll, else at the next start (stored user).
- No migration and no new endpoint; `coreline me language` already changes the account language, so there is no new
  CLI command.
- Follow-up: the web client could use `{ t: "language" }` to reload a page open in another tab after a switch.
