# ADR-0105: Python client library

- Status: accepted
- Date: 2026-12-28

## Context

Studios moving from ShotGrid have years of pipeline scripts written against `shotgun_api3`: find the shots of a sequence, create a version with a movie, set a task's status from a publish tool. Coreline has the HTTP API (`docs/API.md`), the `coreline` CLI (ADR-0012) and outgoing webhooks (ADR-0091), but a pipeline TD working inside Maya, Houdini, Nuke or Blender wants a Python module to import, not a subprocess or hand-written `urllib` calls.

Constraints:
- **DCCs embed their own, often old, Python** (Maya 2022 ships 3.7/3.9, Houdini 19.5 ships 3.9, Blender 3.x ships 3.10) and installing third-party packages into them is painful or forbidden by studio IT. The library must run on Python 3.9 with the standard library only, and must work by copying one folder onto `sys.path`.
- **Rule 3 (permissions on the server).** The library adds no capability: every call is an existing REST route, run as the key's user. Nothing is filtered or decided client-side.
- **Rule 4 (one filter language).** Filters are the JSON tree of ADR-0006, passed through untouched. The library does not invent a second syntax (such as ShotGrid's `[["code", "is", "sh010"]]` lists): two syntaxes would drift, and the JSON tree is what the CLI, saved views and the web client already use.
- **Rule 1 (schema is data).** No class per entity type and no hardcoded field names (`sg_status_list`, `code`): types and fields are strings the caller passes, read from `schema()` when needed. Notes, versions and playlists are ordinary records.
- The integration add-ons already ship a Python package named `coreline` (the Blender add-on folder, `integrations/blender/coreline/`). A client library named `coreline` would shadow it, or be shadowed, inside Blender.

## Options considered

1. **A thin wrapper over the CLI** (subprocess `coreline ... --json`). Reuses the CLI, but needs Node.js on every artist workstation and render node, costs a process per call, and maps errors only through exit codes.
2. **A generated client from an OpenAPI document.** The server has route schemas, but no published OpenAPI document; generators pull in `requests`, `urllib3`, `pydantic` or `attrs`, breaking the stdlib-only constraint.
3. **`requests`-based hand-written client.** Pleasant HTTP, but `requests` is not in DCC Pythons and drags in `urllib3`, `certifi`, `idna`, `charset_normalizer`.
4. **Hand-written client on `urllib.request` and `json`, stdlib only.** A few hundred lines, no install step, works in every DCC.

## Decision

Option 4: `clients/python/`, import name **`coreline_api`** (in the spirit of `shotgun_api3`, and so it never collides with the add-on package `coreline`), distribution name `coreline-api`. Python 3.9+, standard library only, type hints and docstrings throughout.

### Install

- Drop-in: copy `clients/python/coreline_api/` next to the DCC's scripts or onto `PYTHONPATH`.
- pip: `pip install "git+https://github.com/anurbis-dev/coreline#subdirectory=clients/python"` (`pyproject.toml` with the standard setuptools backend; nothing is installed at run time).

### Authentication

- `Coreline(server, api_key=...)`: an API key (`coreline keys create NAME`, or the account page), sent as `Authorization: Bearer <key>`. API keys are the intended credential for scripts: they keep working while a password must be changed and are revoked one by one.
- `Coreline.from_env()`: the CLI's own rules: `CORELINE_SERVER` and `CORELINE_TOKEN`, else the file `coreline login` wrote (`CORELINE_CONFIG`, or `~/.coreline/cli.json`), with the deprecated `CUETRACK_*` names and `~/.cuetrack` as fallbacks (ADR-0035). A TD who signed in with the CLI needs nothing more.
- `Coreline.login(server, login, password)`: `POST /api/auth/login` with `returnToken`, for interactive tools; the session token is then used like a key.
- The token is sent only to the configured server's origin. Signed media URLs pointing at an object storage get no `Authorization` header.

### Scope (what the CLI covers for records)

| Library | REST |
|---|---|
| `find`, `iter_find`, `find_one`, `query_page`, `count` | `POST /api/query` (pages followed by `nextCursor`, 1,000 per page), `POST /api/count` |
| `get`, `history` | `GET /api/records/:type/:id`, `.../history` |
| `create`, `update(version=)`, `batch(ops)` | `POST /api/batch` (one transaction, up to 1,000 ops; `ops.create/update/delete/restore` build them) |
| `bulk_update`, `undo` | `POST /api/bulk/update`, `POST /api/undo` |
| `delete`, `restore`, `delete_many`, `restore_many` | `POST /api/bulk/delete`, `POST /api/bulk/restore` (the Trash, ADR-0076) |
| `schema`, `entity_type`, `fields` | `GET /api/schema` |
| `upload`, `upload_to`, `file_info`, `record_file`, `download` | `/api/uploads` (chunked, resumable, SHA-256 checked, as the CLI), `/api/files/:id`, `/api/records/:type/:id/files/:field`, signed media URLs |
| `follow`, `unfollow`, `follows` | `/api/follows` |
| `whoami`, `search`, `server_info`, `request` | `/api/auth/me`, `/api/search`, `/health`, any route (escape hatch) |

`update` takes the record's `version` (optimistic concurrency, as every write in Coreline): a stale version raises `ConflictError` carrying the server's current record. Passing `version=None` reads the current version first and writes on top of it; this is documented as "last reader wins" and is what a ShotGrid script's `update()` expects. Realtime subscriptions (WebSocket) are out of scope: they need a socket loop that does not fit a DCC's main thread, and webhooks (ADR-0091) cover "react to a change" for pipelines.

### Errors

The server's `{ error: { code, message, ... } }` maps to exceptions, all subclasses of `CorelineError` (`status`, `code`, `message`, `body`):

| HTTP | Exception |
|---|---|
| 400, 413, 415 | `ValidationError` |
| 401 | `AuthenticationError` |
| 403 | `PermissionDeniedError` (`password_change_required` included) |
| 404 | `NotFoundError` |
| 409 | `ConflictError` (`current`, `index` for batches) |
| 429 | `RateLimitError` (`retry_after`) |
| 5xx | `ServerError` |
| no answer | `TransportError` (connection refused, timeout, TLS) |

No automatic retries of writes: a write that timed out may have committed, and only the caller knows whether repeating it is safe. Upload chunks are the exception, because the server says what it has: after a failed chunk the client reads `received` and either moves on (the chunk arrived, only the answer was lost) or sends the chunk again, up to 3 times. A download whose body ends before its `Content-Length` is a `TransportError`, never a short file. `upload(wait=True)` gives up after `wait_timeout` (15 minutes by default).

### Versioning

The library lives in the monorepo and targets the REST API documented in `docs/API.md` at the same commit. Its `__version__` is the Coreline release version (root `package.json`), checked by a unit test, so a studio pins the library to its server's release. The REST API has no version prefix; changes to it are additive by convention, and the library's integration test runs in CI against the server of the same commit, so a breaking change shows up as a red build in the pull request that makes it. `server_info()` returns the server's version from `/health` for scripts that want to check.

### Tests

- Unit tests (`unittest`, stdlib) against a fake HTTP server on a local port: request shapes, pagination, error mapping, chunked upload and resume, token never sent to another origin. CI runs them with the system `python3`.
- Integration test: `clients/python/integration.test.ts` boots a real server on a fresh database (as the CLI tests do, skipped without `DATABASE_URL`), creates an API key and runs `tests/integration_live.py` against it. `npm test` runs it through the `clients/python` workspace.

### CLI

No new server capability, so no new CLI command (ADR-0012 applies to server capabilities).

## Consequences

- Pipeline scripts can move from `shotgun_api3` with a small mapping (README: "find shots", "create a version with a movie", "update a status"); the filter syntax differs on purpose.
- Every new REST route is reachable at once through `request()`; convenience methods are added when a route becomes common in pipelines.
- Adding a Python workspace means CI needs `python3` (GitHub runners have it) and the integration test needs it where `DATABASE_URL` is set; without `python3` the integration test skips.
- The library must stay stdlib-only and 3.9-compatible: no `match`, no `X | Y` annotations evaluated at run time, no `removeprefix`-era-only APIs without fallbacks.
