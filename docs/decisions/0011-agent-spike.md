# ADR-0011: Desktop agent spike

- Status: accepted
- Date: 2026-10-27

## Context

The main advantage over ShotGrid inside integrated software (Blender first) is speed: opening a task must take under 200 ms because it comes from a local cache, not a network round trip. The roadmap asks for a minimal agent before the full UI exists, to prove this early.

## Decision

- `apps/agent`: a Node.js daemon in TypeScript, like the server, so it reuses `packages/shared` (filter language, schema types).
- **Local cache:** SQLite through `node:sqlite`, built into Node.js 22, so the agent needs no native module. It is marked experimental in Node 22; if it changes, the fallback is `better-sqlite3` behind the same small cache class.
- **Sync:** the agent signs in with an API key, opens the realtime WebSocket (ADR-0010), and subscribes the views listed in its config (for example "my tasks"). It stores view id lists, records, and the last applied `seq`. Records for a new view are fetched with `POST /api/query` by id in chunks. On restart it re-subscribes with `since`, so only changes are transferred; `reload` re-fetches the view.
- **Localhost API:** `http://127.0.0.1:<port>`, reads only from the cache: `GET /records/:type/:id`, `GET /views/:name`, `GET /status`. Protection against other local programs and web pages: a random local token (`X-Cuetrack-Agent-Token`) stored in the agent's config file readable only by the user, requests with a browser `Origin` are refused, and the `Host` header must be the loopback address (DNS rebinding).
- Writes, software launching, and module updates are not part of the spike (agent v0 in M7).

## Consequences

- The budget "open a task from the agent's local cache under 200 ms" is measured by the spike's test.
- What the agent stores is already permission-filtered by the server; the cache holds only what its user may see.
