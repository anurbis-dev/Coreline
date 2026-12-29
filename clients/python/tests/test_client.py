"""Unit tests of the Coreline Python client against a fake HTTP server (ADR-0105)."""

import ast
import hashlib
import json
import os
import socket
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import coreline_api  # noqa: E402
from coreline_api import (  # noqa: E402
    AuthenticationError,
    ConflictError,
    Coreline,
    CorelineError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    ServerError,
    TransportError,
    ValidationError,
    link,
    ops,
    sort_spec,
)
from fake_server import FakeServer  # noqa: E402

PACKAGE = os.path.join(os.path.dirname(HERE), "coreline_api")
REPO = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))


def rec(i, type="shot", version=1, **fields):
    return {"type": type, "id": i, "version": version, "projectId": 1, "deleted": False, "fields": fields}


class Base(unittest.TestCase):
    def setUp(self):
        self.srv = FakeServer()
        self.cl = Coreline(self.srv.url, api_key="ctk_test", timeout=5)

    def tearDown(self):
        self.srv.close()

    def route(self, table):
        """Serves ``{(method, path): answer}``, where an answer is a tuple or a function of the request."""

        def handler(req):
            answer = table.get((req.method, req.path))
            if answer is None:
                return 404, {"error": {"code": "not_found", "message": "no route %s %s" % (req.method, req.path)}}, {}
            return answer(req) if callable(answer) else answer

        self.srv.handler = handler


class TestRequests(Base):
    def test_sends_the_key_and_a_user_agent(self):
        self.route({("GET", "/api/auth/me"): (200, {"user": {"login": "ann"}, "via": "api_key"}, {})})
        self.assertEqual(self.cl.whoami()["via"], "api_key")
        req = self.srv.requests[0]
        self.assertEqual(req.headers["authorization"], "Bearer ctk_test")
        self.assertTrue(req.headers["user-agent"].startswith("coreline-api-python/" + coreline_api.__version__))

    def test_trailing_slash_and_raw_request_with_query(self):
        cl = Coreline(self.srv.url + "/", api_key="k")
        self.route({("GET", "/api/search"): (200, {"results": [{"type": "shot", "records": []}]}, {})})
        self.assertEqual(cl.search("sh 010", project=3, types=["shot", "asset"]), [{"type": "shot", "records": []}])
        self.assertEqual(self.srv.requests[0].query, {"q": "sh 010", "project": "3", "types": "shot,asset"})
        self.assertEqual(cl.request("GET", "/api/search", query={"q": "x", "limit": None, "flag": True}), {"results": [{"type": "shot", "records": []}]})
        self.assertEqual(self.srv.requests[1].query, {"q": "x", "flag": "true"})

    def test_needs_server_and_key(self):
        with self.assertRaises(ValueError):
            Coreline("", "k")
        with self.assertRaises(ValueError):
            Coreline("http://x", "")


class TestFind(Base):
    def setUp(self):
        Base.setUp(self)
        self.all = [rec(i, code="sh%04d" % i) for i in range(1, 2501)]

        def query(req):
            body = req.json
            start = int(body.get("cursor") or 0)
            page = self.all[start:start + body["limit"]]
            end = start + len(page)
            return 200, {"records": page, "nextCursor": str(end) if end < len(self.all) else None}, {}

        self.route({("POST", "/api/query"): query, ("POST", "/api/count"): (200, {"count": 2500}, {})})

    def test_follows_every_page(self):
        flt = {"and": [{"field": "status", "op": "is", "value": "ip"}, {"field": "project", "op": "is", "value": {"type": "project", "id": 1}}]}
        found = self.cl.find("shot", flt, sort="code,-due")
        self.assertEqual(len(found), 2500)
        self.assertEqual([r.json["limit"] for r in self.srv.requests], [1000, 1000, 1000])
        first = self.srv.requests[0].json
        self.assertEqual(first["filter"], flt, "the filter tree is passed through untouched")
        self.assertEqual(first["sort"], [{"field": "code"}, {"field": "due", "dir": "desc"}])
        self.assertNotIn("cursor", first)
        self.assertEqual(self.srv.requests[1].json["cursor"], "1000")

    def test_limit_caps_the_records_and_the_page_size(self):
        self.assertEqual([r["id"] for r in self.cl.find("shot", limit=3)], [1, 2, 3])
        self.assertEqual(self.srv.requests[0].json["limit"], 3)
        self.assertEqual(len(self.cl.find("shot", limit=1500)), 1500)
        self.assertEqual([r.json["limit"] for r in self.srv.requests[1:]], [1000, 500])
        self.assertEqual(self.cl.find("shot", limit=0), [])

    def test_iter_find_is_lazy(self):
        it = self.cl.iter_find("shot", page_size=10)
        self.assertEqual(next(it)["id"], 1)
        self.assertEqual(len(self.srv.requests), 1)

    def test_options_find_one_and_count(self):
        self.cl.find("shot", limit=1, columns=[{"thumbnail": True}], include_deleted=True, time_zone="Europe/Berlin")
        body = self.srv.requests[0].json
        self.assertEqual((body["columns"], body["includeDeleted"], body["timeZone"]), ([{"thumbnail": True}], True, "Europe/Berlin"))
        self.assertEqual(self.cl.find_one("shot")["id"], 1)
        self.assertEqual(self.cl.count("shot", {"field": "id", "op": "gt", "value": 0}), 2500)
        self.assertEqual(self.srv.requests[-1].json, {"type": "shot", "filter": {"field": "id", "op": "gt", "value": 0}})

    def test_sort_spec(self):
        self.assertIsNone(sort_spec(None))
        self.assertEqual(sort_spec(["entity:shot.code", "-name", {"field": "due", "dir": "desc"}]), [{"field": "entity:shot.code"}, {"field": "name", "dir": "desc"}, {"field": "due", "dir": "desc"}])


class TestWrites(Base):
    def test_get_create_update_with_version(self):
        def batch(req):
            op = req.json["ops"][0]
            if op["op"] == "update" and op["version"] != 2:
                return 409, {"error": {"code": "conflict", "message": "shot 7 changed", "index": 0, "current": rec(7, version=2, status="ip")}}, {}
            return 200, {"seq": {"first": 1, "last": 1}, "records": [rec(op.get("id", 7), version=op.get("version", 0) + 1, **op["fields"])]}, {}

        self.route({("POST", "/api/batch"): batch, ("GET", "/api/records/shot/7"): (200, rec(7, version=2), {})})
        self.assertEqual(self.cl.get("shot", 7)["version"], 2)
        created = self.cl.create("shot", {"project": link("project", 1), "code": "sh010"}, time_zone="UTC")
        self.assertEqual(created["fields"]["code"], "sh010")
        self.assertEqual(self.srv.requests[-1].json, {"ops": [{"op": "create", "type": "shot", "fields": {"project": {"type": "project", "id": 1}, "code": "sh010"}}], "timeZone": "UTC"})

        self.assertEqual(self.cl.update("shot", 7, {"status": "fin"}, version=2)["version"], 3)
        with self.assertRaises(ConflictError) as ctx:
            self.cl.update("shot", 7, {"status": "fin"}, version=1)
        self.assertEqual(ctx.exception.current["version"], 2)
        self.assertEqual(ctx.exception.index, 0)
        self.assertEqual(ctx.exception.status, 409)

        n = len(self.srv.requests)
        self.assertEqual(self.cl.update("shot", 7, {"status": "fin"})["version"], 3, "version=None reads the current version first")
        self.assertEqual([r.method + " " + r.path for r in self.srv.requests[n:]], ["GET /api/records/shot/7", "POST /api/batch"])

    def test_batch_with_ops(self):
        self.route({("POST", "/api/batch"): lambda req: (200, {"seq": None, "records": []}, {})})
        self.cl.batch([
            ops.create("shot", {"code": "a"}, ref="s1"),
            ops.create("task", {"entity": link("shot", ref="s1")}),
            ops.update("task", 4, 2, {"status": "ip"}),
            ops.delete("task", 5, 1),
            ops.restore("task", 5, 2),
        ])
        self.assertEqual(self.srv.requests[0].json["ops"], [
            {"op": "create", "type": "shot", "fields": {"code": "a"}, "ref": "s1"},
            {"op": "create", "type": "task", "fields": {"entity": {"type": "shot", "ref": "s1"}}},
            {"op": "update", "type": "task", "id": 4, "version": 2, "fields": {"status": "ip"}},
            {"op": "delete", "type": "task", "id": 5, "version": 1},
            {"op": "restore", "type": "task", "id": 5, "version": 2},
        ])
        with self.assertRaises(ValueError):
            link("shot")
        with self.assertRaises(ValueError):
            link("shot", 1, "s1")

    def test_trash_bulk_and_undo(self):
        answer = (200, {"tx": 9, "matched": 1, "changed": 2}, {})
        self.route({("POST", "/api/bulk/delete"): answer, ("POST", "/api/bulk/restore"): answer, ("POST", "/api/bulk/update"): answer, ("POST", "/api/undo"): (200, {"tx": 10, "undone": 2, "conflicts": []}, {})})
        self.assertEqual(self.cl.delete("shot", 3)["tx"], 9)
        self.assertEqual(self.srv.requests[-1].json, {"type": "shot", "ids": [3]})
        self.cl.restore_many("shot", [3, 4], expected_count=2)
        self.assertEqual(self.srv.requests[-1].json, {"type": "shot", "ids": [3, 4], "expectedCount": 2})
        self.cl.restore("shot", 3)
        self.cl.bulk_update("task", filter={"field": "status", "op": "is", "value": "wtg"}, set={"status": "ip"}, compute={"cost": {"add": 1}}, expected_count=5)
        self.assertEqual(self.srv.requests[-1].json, {"type": "task", "filter": {"field": "status", "op": "is", "value": "wtg"}, "set": {"status": "ip"}, "compute": {"cost": {"add": 1}}, "expectedCount": 5})
        with self.assertRaises(ValueError):
            self.cl.bulk_update("task", set={"status": "ip"})
        self.assertEqual(self.cl.undo(9, partial=True)["undone"], 2)
        self.assertEqual(self.srv.requests[-1].json, {"tx": 9, "partial": True})

    def test_note_frames(self):
        roles = {"type": "note", "frame": "frame", "frameEnd": "frame_end", "startFrame": {"version": "first_frame"}}
        self.route({("GET", "/api/review/note-mirror"): (200, {"active": True, "frames": roles}, {})})
        self.assertEqual(self.cl.note_frames(), roles)
        self.assertEqual(self.cl.note_frame_filter(1020, 1010), {"and": [
            {"field": "frame", "op": "lte", "value": 1020},
            {"or": [{"field": "frame_end", "op": "gte", "value": 1010}, {"and": [{"field": "frame_end", "op": "is_null"}, {"field": "frame", "op": "gte", "value": 1010}]}]},
        ]})
        single = self.cl.note_frame_filter(5, frames={"frame": "f", "frameEnd": None})
        self.assertEqual(single, {"and": [{"field": "f", "op": "lte", "value": 5}, {"field": "f", "op": "gte", "value": 5}]})
        with self.assertRaises(ValueError):
            self.cl.note_frame_filter(1, frames={"frame": None})

    def test_history_schema_and_follows(self):
        schema = {"version": 3, "entityTypes": [{"key": "shot", "fields": [{"key": "code", "type": "text"}, {"key": "status", "type": "status"}]}]}
        self.route({
            ("GET", "/api/records/shot/7/history"): (200, {"entries": [{"seq": 5, "op": "update", "changes": {"status": ["wtg", "ip"]}}]}, {}),
            ("GET", "/api/schema"): (200, schema, {}),
            ("GET", "/api/follows"): (200, {"follows": [{"type": "shot", "id": 7, "display": "sh010"}]}, {}),
            ("PUT", "/api/follows/shot/7"): (204, None, {}),
            ("DELETE", "/api/follows/shot/7"): (204, None, {}),
        })
        self.assertEqual(self.cl.history("shot", 7, limit=10)[0]["seq"], 5)
        self.assertEqual(self.srv.requests[-1].query, {"limit": "10"})
        self.assertEqual(self.cl.schema(project=2)["version"], 3)
        self.assertEqual(self.srv.requests[-1].query, {"project": "2"})
        self.assertEqual(sorted(self.cl.fields("shot")), ["code", "status"])
        with self.assertRaises(NotFoundError):
            self.cl.entity_type("asset")
        self.assertIsNone(self.cl.follow("shot", 7))
        self.assertIsNone(self.cl.unfollow("shot", 7))
        self.assertEqual(self.cl.follows()[0]["display"], "sh010")

    def test_path_segments_are_quoted(self):
        self.route({})
        with self.assertRaises(NotFoundError):
            self.cl.get("shot/../x", 1)
        self.assertEqual(self.srv.requests[0].path, "/api/records/shot%2F..%2Fx/1")


class TestErrors(Base):
    def check(self, status, cls, code, headers=None):
        self.route({("GET", "/api/auth/me"): (status, {"error": {"code": code, "message": "nope"}}, headers or {})})
        with self.assertRaises(cls) as ctx:
            self.cl.whoami()
        self.assertEqual((ctx.exception.status, ctx.exception.code, ctx.exception.message), (status, code, "nope"))
        self.assertIsInstance(ctx.exception, CorelineError)
        return ctx.exception

    def test_status_mapping(self):
        self.check(400, ValidationError, "invalid")
        self.check(413, ValidationError, "too_large")
        self.check(401, AuthenticationError, "unauthorized")
        self.check(403, PermissionDeniedError, "forbidden")
        self.check(403, PermissionDeniedError, "password_change_required")
        self.check(404, NotFoundError, "not_found")
        self.check(409, ConflictError, "conflict")
        self.check(500, ServerError, "internal")
        self.check(503, ServerError, "unavailable")
        e = self.check(429, RateLimitError, "too_many_attempts", {"Retry-After": "30"})
        self.assertEqual(e.retry_after, 30.0)
        self.assertEqual(str(e), "429 too_many_attempts: nope")

    def test_extra_details_are_kept(self):
        self.route({("PUT", "/api/uploads/u"): (409, {"error": {"code": "conflict", "message": "out of step", "details": {"received": 5}}}, {})})
        with self.assertRaises(ConflictError) as ctx:
            self.cl.request("PUT", "/api/uploads/u", {})
        self.assertEqual(ctx.exception.details["details"], {"received": 5})
        self.assertIsNone(ctx.exception.current)

    def test_bodies_that_are_not_json(self):
        self.srv.handler = lambda req: (502, b"<html>bad gateway</html>", {})
        with self.assertRaises(ServerError) as ctx:
            self.cl.whoami()
        self.assertEqual((ctx.exception.status, ctx.exception.code, ctx.exception.message), (502, None, "HTTP 502"))
        self.srv.handler = lambda req: (200, b"not json", {})
        with self.assertRaises(CorelineError):
            self.cl.whoami()

    def test_unreachable_server(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        with self.assertRaises(TransportError) as ctx:
            Coreline("http://127.0.0.1:%d" % port, "k", timeout=2).whoami()
        self.assertIsNone(ctx.exception.status)


class TestFiles(Base):
    def setUp(self):
        Base.setUp(self)
        self.received = bytearray()
        self.fail_next_put = None  # "drop" (server keeps the chunk) or "refuse" (it does not)
        self.status_polls = 0

        def put(req):
            start, rest = req.headers["content-range"][len("bytes "):].split("-")
            end, total = rest.split("/")
            self.assertEqual(int(start), len(self.received))
            self.assertEqual(int(end) - int(start) + 1, len(req.body))
            self.assertEqual(req.headers["content-type"], "application/octet-stream")
            if self.fail_next_put == "refuse_always":
                return 503, {"error": {"code": "unavailable", "message": "busy"}}, {}
            if self.fail_next_put == "refuse":
                self.fail_next_put = None
                return 503, {"error": {"code": "unavailable", "message": "busy"}}, {}
            self.received.extend(req.body)
            if self.fail_next_put == "drop":
                self.fail_next_put = None
                return 500, {"error": {"code": "internal", "message": "lost the answer"}}, {}
            return 200, {"received": len(self.received)}, {}

        def complete(req):
            ok = req.json["sha256"] == hashlib.sha256(bytes(self.received)).hexdigest()
            return 200, {"id": 41, "name": "plate.mov", "status": "processing" if ok else "bad", "urls": {}}, {}

        def poll(req):
            self.status_polls += 1
            return 200, {"id": 41, "status": "ready" if self.status_polls >= 2 else "processing"}, {}

        self.route({
            ("POST", "/api/uploads"): lambda req: (200, {"id": "u1", "received": 0, "size": req.json["size"], "chunkSize": 4}, {}),
            ("PUT", "/api/uploads/u1"): put,
            ("GET", "/api/uploads/u1"): lambda req: (200, {"received": len(self.received), "size": 10}, {}),
            ("POST", "/api/uploads/u1/complete"): complete,
            ("GET", "/api/files/41"): poll,
            ("POST", "/api/batch"): lambda req: (200, {"records": [rec(7, type="version", version=4, **req.json["ops"][0]["fields"])]}, {}),
            ("GET", "/api/records/version/7"): (200, rec(7, type="version", version=3), {}),
        })
        fd, self.path = tempfile.mkstemp(suffix=".mov")
        os.write(fd, b"0123456789")
        os.close(fd)
        self.addCleanup(os.remove, self.path)

    def test_chunked_upload_with_checksum(self):
        file = self.cl.upload(self.path, chunk_size=1024)
        self.assertEqual(file["status"], "processing", "the server's chunk size wins and the SHA-256 matches")
        self.assertEqual(bytes(self.received), b"0123456789")
        create = self.srv.requests[0].json
        self.assertEqual((create["size"], create["mime"], create["name"]), (10, "video/quicktime", os.path.basename(self.path)))
        self.assertEqual([r.headers.get("content-range") for r in self.srv.requests if r.method == "PUT"], ["bytes 0-3/10", "bytes 4-7/10", "bytes 8-9/10"])

    def test_resumes_when_the_server_kept_a_chunk(self):
        self.fail_next_put = "drop"
        self.assertEqual(self.cl.upload(self.path)["status"], "processing")
        self.assertEqual(bytes(self.received), b"0123456789")

    def test_sends_a_dropped_chunk_again(self):
        self.fail_next_put = "refuse"
        self.assertEqual(self.cl.upload(self.path)["status"], "processing")
        self.assertEqual(bytes(self.received), b"0123456789")
        puts = [r.headers["content-range"] for r in self.srv.requests if r.method == "PUT"]
        self.assertEqual(puts, ["bytes 0-3/10", "bytes 0-3/10", "bytes 4-7/10", "bytes 8-9/10"])

    def test_gives_up_after_the_retries(self):
        self.fail_next_put = "refuse_always"
        with self.assertRaises(ServerError):
            self.cl.upload(self.path, chunk_retries=2)
        self.assertEqual(len([r for r in self.srv.requests if r.method == "PUT"]), 3)

    def test_wait_gives_up_after_the_timeout(self):
        self.status_polls = -1000
        with self.assertRaises(CorelineError) as ctx:
            self.cl.upload(self.path, wait=True, poll=0.01, wait_timeout=0.05)
        self.assertEqual(ctx.exception.code, "processing_timeout")

    def test_upload_to_waits_and_attaches(self):
        updated = self.cl.upload_to("version", 7, "movie", self.path, version=3, wait=True)
        self.assertEqual(updated["fields"]["movie"], {"id": 41})
        self.assertEqual(self.status_polls, 2)
        self.assertEqual(self.srv.requests[-1].json["ops"][0], {"op": "update", "type": "version", "id": 7, "version": 3, "fields": {"movie": {"id": 41}}})

    def test_download_keeps_the_token_on_the_server(self):
        other = FakeServer()
        self.addCleanup(other.close)
        other.handler = lambda req: (200, b"from object storage", {})
        signed = other.url + "/bucket/plate.mov?X-Sig=abc"
        self.route({
            ("GET", "/api/records/version/7/files/movie"): (200, {"id": 41, "name": "../plate.mov", "urls": {"original": "/api/media/41/original?exp=1&sig=s", "web": signed}}, {}),
            ("GET", "/api/media/41/original"): (200, b"original bytes", {}),
        })
        folder = tempfile.mkdtemp()
        path = self.cl.download("version", 7, "movie", folder)
        self.assertEqual(path, os.path.join(folder, "plate.mov"), "the file name cannot leave the folder")
        with open(path, "rb") as fh:
            self.assertEqual(fh.read(), b"original bytes")
        self.assertEqual(self.srv.requests[-1].query, {"exp": "1", "sig": "s"})

        web = self.cl.download("version", 7, "movie", os.path.join(folder, "web.mp4"), rendition="web")
        with open(web, "rb") as fh:
            self.assertEqual(fh.read(), b"from object storage")
        self.assertNotIn("authorization", other.requests[0].headers, "the token never goes to another origin")
        with self.assertRaises(NotFoundError):
            self.cl.download("version", 7, "movie", folder, rendition="poster")
        self.assertEqual(sorted(os.listdir(folder)), ["plate.mov", "web.mp4"])
        for name, expected in (("..", "file-41"), ("a\\..\\b.mov", "b.mov"), (None, "file-41")):
            self.route({("GET", "/api/media/41/original"): (200, b"x", {})})
            got = self.cl.download_file({"id": 41, "name": name, "urls": {"original": "/api/media/41/original"}}, folder)
            self.assertEqual(got, os.path.join(folder, expected))

    def test_a_cut_off_download_is_an_error(self):
        self.route({("GET", "/api/media/1/original"): (200, b"only part", {"Content-Length": "1000"})})
        folder = tempfile.mkdtemp()
        with self.assertRaises(TransportError):
            self.cl.download_file({"id": 1, "name": "a.bin", "urls": {"original": "/api/media/1/original"}}, folder)
        self.assertEqual(os.listdir(folder), [], "neither the file nor its .part is left")

    def test_no_token_along_a_redirect(self):
        other = FakeServer()
        self.addCleanup(other.close)
        other.handler = lambda req: (200, b"bytes", {})
        self.route({("GET", "/api/media/1/original"): (302, None, {"Location": other.url + "/x"})})
        folder = tempfile.mkdtemp()
        self.cl.download_file({"id": 1, "name": "a.bin", "urls": {"original": "/api/media/1/original"}}, folder)
        self.assertEqual(self.srv.requests[0].headers["authorization"], "Bearer ctk_test")
        self.assertNotIn("authorization", other.requests[0].headers)


class TestConstruction(Base):
    def test_from_env_and_cli_config(self):
        folder = tempfile.mkdtemp()
        config = os.path.join(folder, "cli.json")
        with open(config, "w") as fh:
            json.dump({"server": "http://from-config", "token": "cfg"}, fh)
        with mock.patch.dict(os.environ, {"CORELINE_SERVER": "", "CORELINE_TOKEN": ""}):
            cl = Coreline.from_env(config_path=config)
            self.assertEqual((cl.server, cl._token), ("http://from-config", "cfg"))
            with self.assertRaises(AuthenticationError):
                Coreline.from_env(config_path=os.path.join(folder, "missing.json"))
        with mock.patch.dict(os.environ, {"CORELINE_SERVER": self.srv.url, "CORELINE_TOKEN": "env", "CUETRACK_TOKEN": "old"}):
            cl = Coreline.from_env(config_path=config)
            self.assertEqual((cl.server, cl._token), (self.srv.url, "env"))
        # The CLI's own rules: CORELINE_CONFIG, and the names from before the rename (ADR-0035).
        clean = {k: v for k, v in os.environ.items() if not k.startswith(("CORELINE_", "CUETRACK_"))}
        with mock.patch.dict(os.environ, dict(clean, CORELINE_CONFIG=config), clear=True):
            self.assertEqual(Coreline.from_env()._token, "cfg")
        with mock.patch.dict(os.environ, dict(clean, CUETRACK_SERVER="http://old", CUETRACK_TOKEN="old", HOME=folder, USERPROFILE=folder), clear=True):
            self.assertEqual((Coreline.from_env().server, Coreline.from_env()._token), ("http://old", "old"))
        os.makedirs(os.path.join(folder, ".cuetrack"))
        with open(os.path.join(folder, ".cuetrack", "cli.json"), "w") as fh:
            json.dump({"server": "http://legacy", "token": "legacy"}, fh)
        with mock.patch.dict(os.environ, dict(clean, HOME=folder, USERPROFILE=folder), clear=True):
            self.assertEqual(Coreline.from_env()._token, "legacy", "a CLI that has not moved ~/.cuetrack yet")

    def test_login(self):
        self.route({("POST", "/api/auth/login"): lambda req: (200, {"user": {}, "token": "sess_1"}, {}) if req.json == {"login": "ann", "password": "pw", "returnToken": True} else (401, {"error": {"code": "unauthorized", "message": "wrong"}}, {})})
        cl = Coreline.login(self.srv.url, "ann", "pw")
        self.assertEqual(cl._token, "sess_1")
        self.assertNotIn("authorization", self.srv.requests[0].headers)
        with self.assertRaises(AuthenticationError):
            Coreline.login(self.srv.url, "ann", "bad")

    def test_server_info(self):
        self.route({("GET", "/health"): (200, {"status": "ok", "version": "0.1.0"}, {})})
        self.assertEqual(self.cl.server_info()["version"], "0.1.0")


class TestPackage(unittest.TestCase):
    def modules(self):
        return [os.path.join(PACKAGE, n) for n in sorted(os.listdir(PACKAGE)) if n.endswith(".py")]

    def test_version_is_the_coreline_release(self):
        with open(os.path.join(REPO, "package.json")) as fh:
            self.assertEqual(coreline_api.__version__, json.load(fh)["version"])
        with open(os.path.join(os.path.dirname(HERE), "pyproject.toml")) as fh:
            self.assertIn('version = "%s"' % coreline_api.__version__, fh.read())

    def test_parses_as_python_3_9(self):
        for path in self.modules():
            with open(path, encoding="utf-8") as fh:
                ast.parse(fh.read(), path, feature_version=(3, 9))

    @unittest.skipIf(not hasattr(sys, "stdlib_module_names"), "needs Python 3.10+ to list the standard library")
    def test_imports_only_the_standard_library(self):
        for path in self.modules():
            with open(path, encoding="utf-8") as fh:
                tree = ast.parse(fh.read())
            for node in ast.walk(tree):
                names = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module] if isinstance(node, ast.ImportFrom) and node.level == 0 else []
                for name in names:
                    self.assertIn(name.split(".")[0], sys.stdlib_module_names, "%s imports %s" % (path, name))


if __name__ == "__main__":
    unittest.main()
