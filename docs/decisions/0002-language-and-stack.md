# ADR-0002: Languages and stack

- Status: accepted
- Date: 2026-10-27

## Context

Solo developer working with two AI coding agents. One language across server, agent, and shared code lets protocol, permission, and filter logic live in one package.

## Decision

- TypeScript on Node.js (ES modules) for server, worker, agent, and the shared package. Compiler checks keep the two agents consistent.
- Fastify and `ws` for HTTP and WebSocket, PostgreSQL for data, pg-boss for jobs (no separate Redis at the start), S3-compatible storage behind an adapter layer, Docker Compose for deployment.
- Web client in vanilla JavaScript (ES modules) with Web Components and IndexedDB, types checked through JSDoc and `checkJs`. Chosen for small size, mobile performance, and the owner's existing experience.
- The Blender add-on is Python, outside this language decision.

## Consequences

- A build step exists for server-side code.
- The shared package must stay free of Node-only APIs so the same filter and protocol code runs in browsers and the agent.
