# coreline_api: Python client for Coreline

A small client for the Coreline HTTP API (`docs/API.md`), for pipeline scripts and DCC tools (ADR-0105). Python 3.9+, standard library only: it runs inside Maya, Houdini, Nuke, Blender and on render nodes without installing anything.

## Install

- **Drop-in:** copy the `coreline_api/` folder onto the DCC's `PYTHONPATH` (or next to your script).
- **pip:** `pip install "git+https://github.com/anurbis-dev/coreline#subdirectory=clients/python"`

The import name is `coreline_api`, so it never clashes with the `coreline` add-on package of the integrations.

## Connect

Create an API key for the script's user (`coreline keys create NAME`, or the account page), then:

```python
from coreline_api import Coreline

cl = Coreline("https://coreline.example.com", api_key="ctk_...")
cl = Coreline.from_env()   # CORELINE_SERVER and CORELINE_TOKEN, else what `coreline login` saved
print(cl.whoami()["user"]["login"])
```

Every call runs on the server with that user's permissions: a type or field they may not see behaves as if it did not exist.

## From shotgun_api3

Coreline filters are the JSON tree of the shared filter language (ADR-0006), not ShotGrid's nested lists. Types and fields are keys from your schema (`cl.schema()`, `cl.fields("shot")`); the examples use the starter schema. Records come back as `{type, id, version, projectId, createdAt, updatedAt, deleted, fields}`.

**Find the shots of a sequence**

```python
# sg.find("Shot", [["sg_sequence", "is", {"type": "Sequence", "id": 4}]], ["code", "sg_status_list"], order=[...])
shots = cl.find(
    "shot",
    {"field": "sequence", "op": "is", "value": {"type": "sequence", "id": 4}},
    sort="code",                      # or ["code", "-cut_in"], "-" for descending
)
for shot in shots:
    print(shot["id"], shot["fields"]["code"], shot["fields"]["status"])

# Several conditions, and a field through a link
cl.find("task", {"and": [
    {"field": "status", "op": "in", "value": ["ip", "rev"]},
    {"field": "entity:shot.sequence.code", "op": "is", "value": "sq010"},
]})
cl.find_one("shot", {"field": "code", "op": "is", "value": "sh010"})
cl.count("shot", {"field": "status", "op": "is", "value": "ip"})
```

`find` follows every page (1,000 records each); `limit=` caps it, and `iter_find` yields records as pages arrive.

**Create a version with a movie**

```python
from coreline_api import link

version = cl.create("version", {
    "project": link("project", 1),
    "entity": link("shot", 12),
    "code": "sh010_comp_v003",
    "description": "Comp with new grade",
})
# sg.upload("Version", version["id"], "/renders/sh010_v003.mov", field_name="sg_uploaded_movie")
version = cl.upload_to("version", version["id"], "media", "/renders/sh010_v003.mov", version=version["version"])
```

Uploads go in resumable 8 MiB chunks and the server checks the SHA-256. `cl.upload(path)` uploads without attaching and returns the file, to put in a field as `{"id": file["id"]}`; `wait=True` returns once previews are made.

**Update a status**

```python
task = cl.get("task", 42)
cl.update("task", 42, {"status": "rev"}, version=task["version"])
```

Every write carries the version you read; if someone changed the record since, `ConflictError` is raised with `e.current`, the record as it is now. `version=None` reads the current version first and writes on top of it (as `shotgun_api3` does).

**Many changes at once**

```python
from coreline_api import ops, link

cl.batch([   # one transaction, up to 1,000 operations; all or nothing
    ops.create("shot", {"project": link("project", 1), "code": "sh070"}, ref="s"),
    ops.create("task", {"project": link("project", 1), "entity": link("shot", ref="s"), "name": "comp"}),
    ops.update("task", 42, 3, {"status": "ip"}),
])
result = cl.bulk_update("task", filter={"field": "status", "op": "is", "value": "wtg"}, set={"status": "rdy"})
cl.undo(result["tx"])
```

**Notes, deleting, files, following**

```python
# A note is an ordinary record of your note type.
cl.create("note", {"project": link("project", 1), "subject": "Timing", "body": "Hold 4 frames longer", "about": link("version", 77)})
# On a frame or a frame range (ADR-0123): the note type's frame fields are named by the server.
roles = cl.note_frames()     # {"type": "note", "frame": "frame", "frameEnd": "frame_end", "startFrame": {...}}
cl.create("note", {"project": link("project", 1), "body": "Flicker", "about": link("version", 77), roles["frame"]: 1012, roles["frameEnd"]: 1030})
cl.find("note", {"and": [{"field": "about", "op": "is", "value": link("version", 77)}, cl.note_frame_filter(1020, frames=roles)]})

cl.delete("shot", 12)        # to the Trash, with what goes with it; cl.restore("shot", 12) brings it back
cl.download("version", 77, "media", "/tmp/review/")          # the original; rendition="web" for the MP4
cl.follow("shot", 12)
cl.history("shot", 12)
```

Anything else: `cl.request("GET", "/api/...", body=None, query={...})` calls any route in `docs/API.md`.

## Errors

All are `coreline_api.CorelineError` with `status`, `code`, `message` and `body`:

| Exception | When |
|---|---|
| `ValidationError` | 400, 413, 415: a bad value, an unknown field, or a type the user may not see |
| `AuthenticationError` | 401: no key, a wrong or revoked key |
| `PermissionDeniedError` | 403: not allowed |
| `NotFoundError` | 404: no such record, or hidden from the user |
| `ConflictError` | 409: the record changed since it was read (`current`, `index` in a batch) |
| `RateLimitError` | 429 (`retry_after`) |
| `ServerError` | 5xx |
| `TransportError` | the server did not answer (refused, timeout, TLS) |

Writes are never retried automatically: one that timed out may have been saved.

## Versions

`coreline_api.__version__` is the Coreline release it ships with; use the library from the same release as your server (`cl.server_info()["version"]`).

## Tests

```bash
python3 -m unittest discover -s clients/python/tests            # unit tests, no server needed
DATABASE_URL=postgres://... npm test -w @coreline/python-client  # also against a real server
```
