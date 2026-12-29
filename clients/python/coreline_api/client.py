"""The Coreline HTTP client (ADR-0105). Standard library only, Python 3.9+.

Every method is one or a few calls to the REST API documented in ``docs/API.md``, run on the server with the
permissions of the API key's user. Records are returned as the server sends them::

    {"type": "shot", "id": 12, "version": 3, "projectId": 1, "createdAt": "...", "updatedAt": "...",
     "deleted": False, "fields": {"code": "sh010", "status": "ip", ...}}
"""

from __future__ import annotations

import hashlib
import http.client
import json
import mimetypes
import os
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple, Union

from . import __version__
from .errors import AuthenticationError, CorelineError, NotFoundError, TransportError, error_for

Record = Dict[str, Any]
Filter = Dict[str, Any]
SortSpec = Union[str, Sequence[Union[str, Dict[str, Any]]], None]

#: The server's largest page for ``POST /api/query``.
MAX_PAGE = 1000
#: Upload chunk size, as the CLI uses.
UPLOAD_CHUNK = 8 * 1024 * 1024
_READ_BLOCK = 1024 * 1024


def sort_spec(sort: SortSpec) -> Optional[List[Dict[str, Any]]]:
    """Normalizes a sort: ``"code,-due"``, ``["code", "-due"]`` or ``[{"field": "due", "dir": "desc"}]``.

    A leading ``-`` sorts descending. Fields may be link paths (``"entity:shot.code"``).
    """
    if sort is None:
        return None
    items: Iterable[Union[str, Dict[str, Any]]] = [s for s in sort.split(",") if s.strip()] if isinstance(sort, str) else sort
    out: List[Dict[str, Any]] = []
    for item in items:
        if isinstance(item, dict):
            out.append(dict(item))
            continue
        item = item.strip()
        out.append({"field": item[1:], "dir": "desc"} if item.startswith("-") else {"field": item})
    return out


def _origin(url: str) -> Tuple[str, str, Optional[int]]:
    parts = urllib.parse.urlsplit(url)
    default = {"http": 80, "https": 443}.get(parts.scheme)
    return parts.scheme.lower(), (parts.hostname or "").lower(), parts.port or default


def _seg(value: Any) -> str:
    return urllib.parse.quote(str(value), safe="")


def _env(name: str) -> Optional[str]:
    """``CORELINE_<name>``, else the deprecated ``CUETRACK_<name>`` (ADR-0035), as the CLI reads them; empty is unset."""
    return os.environ.get("CORELINE_" + name) or os.environ.get("CUETRACK_" + name) or None


def _cli_config_path() -> str:
    """Where the CLI keeps its sign-in: ``CORELINE_CONFIG``, else ``~/.coreline/cli.json``, else the
    ``~/.cuetrack/cli.json`` of a CLI from before the rename that has not moved its folder yet."""
    explicit = _env("CONFIG")
    if explicit:
        return explicit
    home = os.path.expanduser("~")
    path = os.path.join(home, ".coreline", "cli.json")
    legacy = os.path.join(home, ".cuetrack", "cli.json")
    return legacy if not os.path.exists(os.path.join(home, ".coreline")) and os.path.exists(legacy) else path


class Coreline:
    """A connection to one Coreline server as one user.

    Args:
        server: The server's base URL, for example ``"https://coreline.example.com"``.
        api_key: An API key (``coreline keys create NAME``) or a session token.
        timeout: Seconds to wait for each request.
        ssl_context: A custom TLS context (for a studio CA), or None for the system default.
        user_agent: Appended to the ``User-Agent`` header, to tell scripts apart on the server.

    Example::

        cl = Coreline("https://coreline.example.com", api_key="ctk_...")
        shots = cl.find("shot", {"field": "status", "op": "is", "value": "ip"}, sort="code")
    """

    def __init__(self, server: str, api_key: str, timeout: float = 60.0, ssl_context: Optional[ssl.SSLContext] = None, user_agent: Optional[str] = None) -> None:
        if not server:
            raise ValueError("server is required")
        if not api_key:
            raise ValueError("api_key is required")
        self.server = server.rstrip("/")
        self._token = api_key
        self.timeout = timeout
        self._ssl = ssl_context
        self.user_agent = "coreline-api-python/%s" % __version__ + (" " + user_agent if user_agent else "")
        handlers: List[urllib.request.BaseHandler] = []
        if ssl_context is not None:
            handlers.append(urllib.request.HTTPSHandler(context=ssl_context))
        self._opener = urllib.request.build_opener(*handlers)

    def __repr__(self) -> str:
        return "Coreline(%r)" % self.server

    # --- Construction -------------------------------------------------------------------------------------------

    @classmethod
    def from_env(cls, config_path: Optional[str] = None, **kwargs: Any) -> "Coreline":
        """Credentials as the CLI finds them: ``CORELINE_SERVER`` and ``CORELINE_TOKEN``, else the file
        ``coreline login`` wrote (``CORELINE_CONFIG``, or ``~/.coreline/cli.json``); the deprecated ``CUETRACK_*``
        names and ``~/.cuetrack`` are read too. Raises `AuthenticationError` when no credential is found."""
        config: Dict[str, Any] = {}
        path = config_path or _cli_config_path()
        try:
            with open(path, encoding="utf-8") as fh:
                loaded = json.load(fh)
            if isinstance(loaded, dict):
                config = loaded
        except (OSError, ValueError):
            pass
        server = _env("SERVER") or config.get("server")
        token = _env("TOKEN") or config.get("token")
        if not isinstance(server, str) or not server or not isinstance(token, str) or not token:
            raise AuthenticationError('not signed in: set CORELINE_SERVER and CORELINE_TOKEN, or run "coreline login"')
        return cls(server, token, **kwargs)

    @classmethod
    def login(cls, server: str, login: str, password: str, **kwargs: Any) -> "Coreline":
        """Signs in with a login and password and returns a client using the new session's token.

        Prefer an API key for scripts: sessions expire, and must change their password when an administrator asks.
        """
        probe = cls(server, "-", **kwargs)
        answer = probe._call("POST", "/api/auth/login", {"login": login, "password": password, "returnToken": True}, auth=False)
        token = answer.get("token") if isinstance(answer, dict) else None
        if not isinstance(token, str) or not token:
            raise CorelineError("the server did not return a session token")
        return cls(server, token, **kwargs)

    # --- Low level ----------------------------------------------------------------------------------------------

    def request(self, method: str, path: str, body: Any = None, query: Optional[Dict[str, Any]] = None) -> Any:
        """Calls any API route and returns the decoded JSON answer (None for an empty one).

        ``path`` starts with ``/api/``; ``query`` values of None are left out, booleans are sent as true/false.
        Use it for routes without a method here; errors raise the same exceptions.
        """
        return self._call(method, path, body, query=query)

    def _url(self, path: str, query: Optional[Dict[str, Any]] = None) -> str:
        url = path if path.startswith(("http://", "https://")) else self.server + ("" if path.startswith("/") else "/") + path
        if query:
            pairs = [(k, ("true" if v else "false") if isinstance(v, bool) else (",".join(str(x) for x in v) if isinstance(v, (list, tuple)) else str(v))) for k, v in query.items() if v is not None]
            if pairs:
                url += ("&" if "?" in url else "?") + urllib.parse.urlencode(pairs)
        return url

    def _same_origin(self, url: str) -> bool:
        return _origin(url) == _origin(self.server)

    def _open(self, method: str, url: str, data: Optional[bytes], headers: Dict[str, str], auth: bool = True, timeout: Optional[float] = None) -> Any:
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("User-Agent", self.user_agent)
        for k, v in headers.items():
            req.add_header(k, v)
        # The token goes only to the configured server, and never along a redirect.
        if auth and self._same_origin(url):
            req.add_unredirected_header("Authorization", "Bearer " + self._token)
        try:
            return self._opener.open(req, timeout=self.timeout if timeout is None else timeout)
        except urllib.error.HTTPError as e:
            raw = b""
            try:
                raw = e.read()
            except OSError:
                pass
            finally:
                e.close()
            try:
                decoded = json.loads(raw.decode("utf-8")) if raw else None
            except ValueError:
                decoded = None
            raise error_for(e.code, decoded, e.headers.get("Retry-After") if e.headers else None) from None
        except urllib.error.URLError as e:
            raise TransportError("cannot reach %s: %s" % (self.server, e.reason)) from None
        except (OSError, http.client.HTTPException) as e:
            raise TransportError("cannot reach %s: %s" % (self.server, e or type(e).__name__)) from None

    def _read(self, res: Any, amount: Optional[int] = None) -> bytes:
        """Reads an answer's body; a connection lost meanwhile is a `TransportError`."""
        try:
            return res.read() if amount is None else res.read(amount)
        except (OSError, http.client.HTTPException) as e:
            raise TransportError("connection to %s lost: %s" % (self.server, e or type(e).__name__)) from None

    def _call(self, method: str, path: str, body: Any = None, query: Optional[Dict[str, Any]] = None, auth: bool = True) -> Any:
        data = None if body is None else json.dumps(body).encode("utf-8")
        headers = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        res = self._open(method, self._url(path, query), data, headers, auth=auth)
        try:
            raw = self._read(res)
        finally:
            res.close()
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            raise CorelineError("the server answered with something that is not JSON", status=getattr(res, "status", None)) from None

    # --- Server and account -------------------------------------------------------------------------------------

    def server_info(self) -> Dict[str, Any]:
        """``GET /health``: ``{status, name, version, database}``; ``version`` is the server's release."""
        return self._call("GET", "/health", auth=False)

    def whoami(self) -> Dict[str, Any]:
        """``GET /api/auth/me``: the signed-in user (``user``), how (``via``: ``api_key`` or ``session``), and more."""
        return self._call("GET", "/api/auth/me")

    # --- Schema -------------------------------------------------------------------------------------------------

    def schema(self, project: Optional[int] = None) -> Dict[str, Any]:
        """``GET /api/schema``: the entity types and fields this user may see (with ``project``, that project's
        switches). See docs/API.md, "Schema management"."""
        return self._call("GET", "/api/schema", query={"project": project})

    def entity_type(self, type: str, project: Optional[int] = None) -> Dict[str, Any]:
        """One entity type from `schema`, with its ``fields``. Raises `NotFoundError` when hidden or missing."""
        for t in self.schema(project).get("entityTypes", []):
            if t.get("key") == type:
                return t
        raise NotFoundError('entity type "%s" does not exist' % type, status=404, code="not_found")

    def fields(self, type: str, project: Optional[int] = None) -> Dict[str, Dict[str, Any]]:
        """The fields of an entity type, by key."""
        return {f["key"]: f for f in self.entity_type(type, project).get("fields", [])}

    # --- Reading records ----------------------------------------------------------------------------------------

    def query_page(
        self,
        type: str,
        filter: Optional[Filter] = None,
        sort: SortSpec = None,
        limit: int = 100,
        cursor: Optional[str] = None,
        columns: Optional[Sequence[Any]] = None,
        include_deleted: bool = False,
        time_zone: Optional[str] = None,
    ) -> Dict[str, Any]:
        """One page of ``POST /api/query``: ``{records, nextCursor}``. Pass ``nextCursor`` back as ``cursor``.

        Args:
            type: The entity type key.
            filter: A filter in the shared filter language (ADR-0006), as a JSON tree, for example
                ``{"and": [{"field": "status", "op": "is", "value": "ip"}, {"field": "project", "op": "is",
                "value": {"type": "project", "id": 1}}]}``.
            sort: See `sort_spec`.
            limit: Records per page, 1 to 1,000.
            columns: Linked columns (ADR-0020); each record then has ``columns``.
            include_deleted: Also return records in the Trash.
            time_zone: IANA zone for relative dates in the filter (default UTC).
        """
        body: Dict[str, Any] = {"type": type, "limit": limit}
        if filter is not None:
            body["filter"] = filter
        spec = sort_spec(sort)
        if spec:
            body["sort"] = spec
        if cursor:
            body["cursor"] = cursor
        if columns is not None:
            body["columns"] = list(columns)
        if include_deleted:
            body["includeDeleted"] = True
        if time_zone:
            body["timeZone"] = time_zone
        return self._call("POST", "/api/query", body)

    def iter_find(
        self,
        type: str,
        filter: Optional[Filter] = None,
        sort: SortSpec = None,
        limit: Optional[int] = None,
        columns: Optional[Sequence[Any]] = None,
        include_deleted: bool = False,
        time_zone: Optional[str] = None,
        page_size: int = MAX_PAGE,
    ) -> Iterator[Record]:
        """Like `find`, but yields records as pages arrive, so a large result is never all in memory."""
        if limit is not None and limit <= 0:
            return
        seen = 0
        cursor: Optional[str] = None
        while True:
            size = min(page_size, MAX_PAGE, limit - seen) if limit is not None else min(page_size, MAX_PAGE)
            page = self.query_page(type, filter, sort, size, cursor, columns, include_deleted, time_zone)
            for record in page.get("records", []):
                yield record
                seen += 1
                if limit is not None and seen >= limit:
                    return
            cursor = page.get("nextCursor")
            if not cursor:
                return

    def find(
        self,
        type: str,
        filter: Optional[Filter] = None,
        sort: SortSpec = None,
        limit: Optional[int] = None,
        columns: Optional[Sequence[Any]] = None,
        include_deleted: bool = False,
        time_zone: Optional[str] = None,
    ) -> List[Record]:
        """Every record of ``type`` matching ``filter``, following pages (at most ``limit`` when given).

        Example::

            cl.find("shot", {"field": "sequence", "op": "is", "value": {"type": "sequence", "id": 4}}, sort="code")
        """
        return list(self.iter_find(type, filter, sort, limit, columns, include_deleted, time_zone))

    def find_one(self, type: str, filter: Optional[Filter] = None, sort: SortSpec = None, columns: Optional[Sequence[Any]] = None) -> Optional[Record]:
        """The first record matching ``filter``, or None."""
        records = self.query_page(type, filter, sort, 1, columns=columns).get("records", [])
        return records[0] if records else None

    def count(self, type: str, filter: Optional[Filter] = None) -> int:
        """``POST /api/count``: how many records match."""
        body: Dict[str, Any] = {"type": type}
        if filter is not None:
            body["filter"] = filter
        return int(self._call("POST", "/api/count", body)["count"])

    def get(self, type: str, id: int) -> Record:
        """``GET /api/records/:type/:id``: one record (also one in the Trash, with ``deleted: true``).

        Raises `NotFoundError` when it does not exist or the user may not see it.
        """
        return self._call("GET", "/api/records/%s/%s" % (_seg(type), _seg(id)))

    def history(self, type: str, id: int, limit: Optional[int] = None, before_seq: Optional[int] = None) -> List[Dict[str, Any]]:
        """The record's journal entries, newest first: ``[{seq, at, op, actor, changes}]``."""
        answer = self._call("GET", "/api/records/%s/%s/history" % (_seg(type), _seg(id)), query={"limit": limit, "beforeSeq": before_seq})
        return answer.get("entries", [])

    def search(self, q: str, project: Optional[int] = None, types: Optional[Sequence[str]] = None, limit: Optional[int] = None) -> List[Dict[str, Any]]:
        """``GET /api/search``: records whose display field has every word of ``q``, grouped by type."""
        return self._call("GET", "/api/search", query={"q": q, "project": project, "types": list(types) if types else None, "limit": limit}).get("results", [])

    # --- Writing records ----------------------------------------------------------------------------------------

    def batch(self, ops: Sequence[Dict[str, Any]], time_zone: Optional[str] = None) -> Dict[str, Any]:
        """``POST /api/batch``: up to 1,000 operations in one transaction (see `coreline_api.ops`).

        Returns ``{seq, records, ...}`` with ``records`` in the order of the operations. Any failure rolls back
        the whole batch; a stale version raises `ConflictError` with ``index`` and ``current``.
        """
        body: Dict[str, Any] = {"ops": list(ops)}
        if time_zone:
            body["timeZone"] = time_zone
        return self._call("POST", "/api/batch", body)

    def create(self, type: str, fields: Dict[str, Any], time_zone: Optional[str] = None) -> Record:
        """Creates one record and returns it. ``time_zone`` is where a ``{"today": true}`` default counts the date."""
        return self.batch([{"op": "create", "type": type, "fields": dict(fields)}], time_zone)["records"][0]

    def update(self, type: str, id: int, fields: Dict[str, Any], version: Optional[int] = None) -> Record:
        """Changes ``fields`` of one record and returns it.

        ``version`` is the version the caller read; when the record changed since, `ConflictError` is raised with
        the current record. With ``version=None`` the current version is read first and the change is written on
        top of it, whatever changed meanwhile ("last reader wins", as ``shotgun_api3.update``).
        """
        if version is None:
            version = int(self.get(type, id)["version"])
        return self.batch([{"op": "update", "type": type, "id": id, "version": version, "fields": dict(fields)}])["records"][0]

    def bulk_update(
        self,
        type: str,
        ids: Optional[Sequence[int]] = None,
        filter: Optional[Filter] = None,
        set: Optional[Dict[str, Any]] = None,
        compute: Optional[Dict[str, Any]] = None,
        expected_count: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``POST /api/bulk/update``: one change on many records (by ``ids`` or ``filter``), all or nothing.

        ``compute`` holds per-record operations (``{"add": n}``, ``{"append": [...]}``, ``{"remove": [...]}``).
        Returns ``{tx, matched, changed}``; pass ``tx`` to `undo`.
        """
        if (ids is None) == (filter is None):
            raise ValueError("bulk_update needs exactly one of ids and filter")
        body: Dict[str, Any] = {"type": type}
        if ids is not None:
            body["ids"] = list(ids)
        if filter is not None:
            body["filter"] = filter
        if set is not None:
            body["set"] = set
        if compute is not None:
            body["compute"] = compute
        if expected_count is not None:
            body["expectedCount"] = expected_count
        return self._call("POST", "/api/bulk/update", body)

    def undo(self, tx: int, partial: bool = False) -> Dict[str, Any]:
        """``POST /api/undo``: takes back a transaction (``tx`` from a bulk edit or the Trash)."""
        body: Dict[str, Any] = {"tx": tx}
        if partial:
            body["partial"] = True
        return self._call("POST", "/api/undo", body)

    def delete_many(self, type: str, ids: Sequence[int], expected_count: Optional[int] = None) -> Dict[str, Any]:
        """``POST /api/bulk/delete``: moves records to the Trash, with what goes with them (a shot's tasks).

        Returns ``{tx, matched, changed}``. Nothing is deleted for good; `restore_many` or `undo` brings them back.
        """
        body: Dict[str, Any] = {"type": type, "ids": list(ids)}
        if expected_count is not None:
            body["expectedCount"] = expected_count
        return self._call("POST", "/api/bulk/delete", body)

    def restore_many(self, type: str, ids: Sequence[int], expected_count: Optional[int] = None) -> Dict[str, Any]:
        """``POST /api/bulk/restore``: brings records back from the Trash, with what went with them."""
        body: Dict[str, Any] = {"type": type, "ids": list(ids)}
        if expected_count is not None:
            body["expectedCount"] = expected_count
        return self._call("POST", "/api/bulk/restore", body)

    def delete(self, type: str, id: int) -> Dict[str, Any]:
        """Moves one record to the Trash (see `delete_many`)."""
        return self.delete_many(type, [id])

    def restore(self, type: str, id: int) -> Dict[str, Any]:
        """Brings one record back from the Trash (see `restore_many`)."""
        return self.restore_many(type, [id])

    # --- Files --------------------------------------------------------------------------------------------------

    def upload(
        self,
        path: str,
        mime: Optional[str] = None,
        name: Optional[str] = None,
        wait: bool = False,
        poll: float = 1.0,
        wait_timeout: float = 900.0,
        chunk_size: int = UPLOAD_CHUNK,
        chunk_retries: int = 3,
    ) -> Dict[str, Any]:
        """Uploads a file in resumable chunks and returns the file (``{id, status, urls, ...}``).

        The server checks the SHA-256 of what it received. When a chunk fails, the client asks the server how
        much it has and carries on from there, sending a chunk again up to ``chunk_retries`` times. With ``wait``,
        returns once media processing finished (``status`` ``ready`` or ``failed``), and raises `CorelineError`
        (code ``processing_timeout``) after ``wait_timeout`` seconds. Attach the file to a record with
        ``{"id": file["id"]}`` in a file field, or use `upload_to`.
        """
        size = os.path.getsize(path)
        mime = mime or mimetypes.guess_type(path)[0] or "application/octet-stream"
        created = self._call("POST", "/api/uploads", {"name": name or os.path.basename(path), "size": size, "mime": mime})
        upload_id = created["id"]
        chunk = max(1, min(chunk_size, int(created.get("chunkSize") or chunk_size)))
        digest = hashlib.sha256()
        offset = 0
        failures = 0
        with open(path, "rb") as fh:
            while offset < size:
                fh.seek(offset)
                buf = fh.read(min(chunk, size - offset))
                if not buf:
                    raise CorelineError("%s became shorter while uploading" % path)
                end = offset + len(buf)
                try:
                    res = self._open("PUT", self._url("/api/uploads/%s" % _seg(upload_id)), buf, {"Content-Type": "application/octet-stream", "Content-Range": "bytes %d-%d/%d" % (offset, end - 1, size)})
                    try:
                        self._read(res)
                    finally:
                        res.close()
                except CorelineError as e:
                    # Ask the server what it has: it may have kept the chunk (only the answer was lost) or dropped it.
                    status = self._call("GET", "/api/uploads/%s" % _seg(upload_id))
                    received = int(status.get("received", -1))
                    if received == offset and failures < chunk_retries:
                        failures += 1
                        continue
                    if received != end:
                        if received == offset:
                            raise e
                        raise CorelineError("upload out of step: the server has %d bytes, the client sent %d" % (received, offset)) from None
                digest.update(buf)
                offset = end
                failures = 0
        file = self._call("POST", "/api/uploads/%s/complete" % _seg(upload_id), {"sha256": digest.hexdigest()})
        deadline = time.monotonic() + wait_timeout
        while wait and file.get("status") == "processing":
            if time.monotonic() >= deadline:
                raise CorelineError("file %s is still processing after %g seconds" % (file.get("id"), wait_timeout), code="processing_timeout", body={"file": file})
            time.sleep(poll)
            file = self.file_info(file["id"])
        return file

    def upload_to(self, type: str, id: int, field: str, path: str, version: Optional[int] = None, mime: Optional[str] = None, wait: bool = False, wait_timeout: float = 900.0) -> Record:
        """Uploads a file and puts it in a record's file or image field; returns the updated record.

        The equivalent of ``shotgun_api3.upload(entity_type, id, path, field_name)``. ``version`` as in `update`,
        ``wait`` as in `upload`.
        """
        file = self.upload(path, mime=mime, wait=wait, wait_timeout=wait_timeout)
        return self.update(type, id, {field: {"id": file["id"]}}, version=version)

    def file_info(self, file_id: int) -> Dict[str, Any]:
        """``GET /api/files/:id``: a file's status, renditions and signed URLs (its uploader or an administrator)."""
        return self._call("GET", "/api/files/%s" % _seg(file_id))

    def record_file(self, type: str, id: int, field: str) -> Dict[str, Any]:
        """``GET /api/records/:type/:id/files/:field``: the file in a record's field, with signed URLs."""
        return self._call("GET", "/api/records/%s/%s/files/%s" % (_seg(type), _seg(id), _seg(field)))

    def download(self, type: str, id: int, field: str, dest: str, rendition: str = "original") -> str:
        """Downloads the file in a record's file field to ``dest`` (a file path, or a folder to keep the file's
        name in) and returns the path written. ``rendition`` is ``original`` or a rendition (``web``,
        ``poster``, ``thumb``...)."""
        return self.download_file(self.record_file(type, id, field), dest, rendition)

    def download_file(self, file: Union[int, Dict[str, Any]], dest: str, rendition: str = "original") -> str:
        """Downloads a file (an id, or a file as `file_info` or `record_file` return it) to ``dest``."""
        info = self.file_info(file) if isinstance(file, int) else file
        url = (info.get("urls") or {}).get(rendition)
        if not url:
            available = ", ".join(sorted((info.get("urls") or {}).keys())) or "none"
            raise NotFoundError('file %s has no "%s" (available: %s)' % (info.get("id"), rendition, available), status=404, code="not_found")
        if os.path.isdir(dest):
            # Only the last part of the stored name, so it cannot leave the folder.
            base = os.path.basename(str(info.get("name") or "").replace("\\", "/"))
            if base in ("", ".", ".."):
                base = "file-%s" % info.get("id")
            if rendition != "original":
                base = "%s.%s" % (base, rendition)
            dest = os.path.join(dest, base)
        res = self._open("GET", self._url(url), None, {})
        length = res.headers.get("Content-Length") if res.headers else None
        expected = int(length) if length and length.isdigit() else None
        tmp = dest + ".part"
        written = 0
        try:
            try:
                with open(tmp, "wb") as out:
                    while True:
                        block = self._read(res, _READ_BLOCK)
                        if not block:
                            break
                        out.write(block)
                        written += len(block)
            except OSError as e:
                raise TransportError("cannot write %s: %s" % (tmp, e)) from None
            # A connection closed early ends the body without an error: check that every byte came.
            if expected is not None and written != expected:
                raise TransportError("download of %s was cut off: %d of %d bytes" % (info.get("name"), written, expected))
            try:
                os.replace(tmp, dest)
            except OSError as e:
                raise TransportError("cannot write %s: %s" % (dest, e)) from None
        except BaseException:
            if os.path.exists(tmp):
                os.remove(tmp)
            raise
        finally:
            res.close()
        return dest

    # --- Note frames (ADR-0123) --------------------------------------------------------------------------------

    def note_frames(self) -> Dict[str, Any]:
        """Which note fields hold a note's frame and frame range: ``{type, frame, frameEnd, startFrame}``.

        ``frame`` and ``frameEnd`` are field keys of the note type ``type`` (None when the server has no such field);
        ``startFrame`` maps a reviewed record type to its field holding the media's first frame.
        """
        return self._call("GET", "/api/review/note-mirror").get("frames", {})

    def note_frame_filter(self, first: int, last: Optional[int] = None, frames: Optional[Dict[str, Any]] = None) -> Filter:
        """A filter for notes on any frame from ``first`` to ``last`` (one frame when ``last`` is None).

        A note on one frame matches when that frame is in the span; a note on a range matches when the ranges overlap.
        Pass the result of :meth:`note_frames` as ``frames`` to save a request.
        """
        roles = frames if frames is not None else self.note_frames()
        frame, end = roles.get("frame"), roles.get("frameEnd")
        if not frame:
            raise ValueError("this server's notes have no frame field")
        last = first if last is None else last
        if last < first:
            first, last = last, first
        starts = {"field": frame, "op": "lte", "value": last}
        own = {"field": frame, "op": "gte", "value": first}
        if not end:
            return {"and": [starts, own]}
        return {"and": [starts, {"or": [{"field": end, "op": "gte", "value": first}, {"and": [{"field": end, "op": "is_null"}, own]}]}]}

    # --- Following ----------------------------------------------------------------------------------------------

    def follows(self) -> List[Dict[str, Any]]:
        """The records this user follows: ``[{type, id, display}]``."""
        return self._call("GET", "/api/follows").get("follows", [])

    def follow(self, type: str, id: int) -> None:
        """Follows a record: its changes reach this user's notifications."""
        self._call("PUT", "/api/follows/%s/%s" % (_seg(type), _seg(id)))

    def unfollow(self, type: str, id: int) -> None:
        """Stops following a record."""
        self._call("DELETE", "/api/follows/%s/%s" % (_seg(type), _seg(id)))
