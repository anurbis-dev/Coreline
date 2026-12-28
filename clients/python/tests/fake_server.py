"""A scripted HTTP server on a local port for the client's unit tests.

Each test sets ``server.handler``: a function ``(req) -> (status, body, headers)`` where ``req`` has ``method``,
``path``, ``query``, ``headers``, ``body`` (bytes) and ``json``. Every request is recorded in ``server.requests``.
"""

import json
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Req(object):
    def __init__(self, method, path, query, headers, body):
        self.method = method
        self.path = path
        self.query = query
        self.headers = headers
        self.body = body

    @property
    def json(self):
        return json.loads(self.body.decode("utf-8")) if self.body else None


class FakeServer(object):
    def __init__(self):
        self.requests = []
        self.handler = lambda req: (404, {"error": {"code": "not_found", "message": "no route"}}, {})
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _serve(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                parts = urllib.parse.urlsplit(self.path)
                req = Req(self.command, parts.path, dict(urllib.parse.parse_qsl(parts.query)), {k.lower(): v for k, v in self.headers.items()}, body)
                fake.requests.append(req)
                status, payload, headers = fake.handler(req)
                if isinstance(payload, bytes):
                    raw = payload
                    ctype = "application/octet-stream"
                else:
                    raw = b"" if payload is None else json.dumps(payload).encode("utf-8")
                    ctype = "application/json"
                headers = dict(headers or {})
                # A Content-Length set by the test may promise more than is sent: the connection then closes early.
                length = headers.pop("Content-Length", str(len(raw)))
                if int(length) != len(raw):
                    self.close_connection = True
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", length)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(raw)

            do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _serve

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
