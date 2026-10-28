# ADR-0025: Web client structure and how the server serves it

- Status: accepted
- Date: 2026-10-28

## Context

The web client (`apps/web`) starts now as a working prototype of every screen (sign-in, task grid, admin panel); the polished design comes later. ADR-0002 fixed vanilla JavaScript with Web Components and JSDoc `checkJs`, no framework. Still open: whether there is a build step, how the server delivers the files, how components are styled so a later redesign is cheap, how strings are translated (AGENTS.md rule 7), and how navigation works. Budget: initial JavaScript under 300 KB compressed; phones are first-class.

## Options considered

1. **Build step (esbuild or Vite) producing a bundle**: fewer requests, minification; but a dependency and a build in the dev loop and in the Docker image, for a client that is still small.
2. **No build: native ES modules served as they are**: edit and reload, nothing to install, the same files in development and production; more requests (fine over HTTP/2 behind Caddy, and a few dozen modules locally).
3. **Serving with `@fastify/static`**: a dependency for something the server needs about 80 lines for (one folder, a fixed MIME list, an SPA fallback).
4. **Shadow DOM per component** versus **light DOM with one stylesheet**: shadow DOM isolates styles but makes a global redesign (themes, density, typography) touch every component.

## Decision

- **No build step.** `apps/web/src` is served as it is: `index.html`, ES modules, CSS, and JSON translation files. A bundler can be added later without changing the module layout if the request count or the size budget ever needs it.
- **The server serves the client itself** (`apps/server/src/web.ts`, no new dependency), from `WEB_ROOT` (default `apps/web/src` in the repository; the Docker image copies it there). Every `GET` outside `/api` and `/health` is a client path: a file when one exists, otherwise `index.html` so deep links like `/login` work. Unknown `/api` paths stay JSON 404s. Path traversal is refused. Responses carry an ETag and `Cache-Control: no-cache` (revalidate, a 304 is cheap), `X-Content-Type-Options: nosniff`, and HTML pages a Content Security Policy that allows only the same origin for scripts, styles, and connections (images and media also from `https:`, `data:` and `blob:` for presigned storage URLs and thumbnails).
- **Same origin as the API.** The session is the existing HttpOnly `cuetrack_session` cookie (`SameSite=Lax`); the client never sees the token. No CORS.
- **Light DOM Web Components** (`ct-*` custom elements) styled by one stylesheet built on CSS custom properties (colors, spacing, radius, type scale), with a dark scheme from `prefers-color-scheme`. A redesign changes the tokens and the stylesheet, not the components. Elements are built with a small `h()` helper that sets text through `textContent`, so user data is never parsed as HTML.
- **History API routing** with a tiny router (`/login`, `/`), redirecting to `/login?next=...` when `GET /api/auth/me` answers 401.
- **i18n**: translation files are JSON per language (`src/locales/en.json`, English first and the fallback for missing keys). `t(key, params)` interpolates `{name}` and picks plural forms (`{ "one": ..., "other": ... }`) with `Intl.PluralRules`. The language is the first of the browser's preferred languages that has a file. Server error messages are English and for logs; the client shows a translated message chosen by the error `code`. A test fails when a `t("...")` key used in the source is missing from `en.json`.
- **Type checking**: `apps/web/tsconfig.json` checks the browser sources with `checkJs` against the DOM library only (no Node types, so Node APIs cannot slip into browser code). Pure modules (i18n, router matching) are unit-tested with `node:test`; the server's serving is tested in `apps/server`.

## Consequences

- Nothing to build or install for the web client; a change is visible on reload. The Docker image and `.dockerignore` include `apps/web/src`.
- Every module is a request on first load. Measure against the 300 KB budget and the first-render budgets once the grid exists; add a bundler then if needed.
- CSP forbids inline scripts and styles from the start, so later code cannot rely on them.
- Components are not style-isolated; class names are prefixed by component (`ct-sign-in__...`) to avoid clashes.
