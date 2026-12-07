"""Localhost stand-in for the agent. No network except 127.0.0.1."""

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

from coreline_common.client import AgentClient


class FakeAgent:
    def __init__(self, responder):
        self.responder = responder
        self.seen = []
        # X-Cuetrack-Agent-Token of each request: clients send it too, for an agent from before the rename.
        self.legacy_tokens = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                outer._serve(self)

            def do_POST(self):
                outer._serve(self)

            def do_PUT(self):
                outer._serve(self)

            def do_DELETE(self):
                outer._serve(self)

            def log_message(self, *args):
                pass

        self.httpd = HTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def _serve(self, req):
        length = int(req.headers.get("Content-Length", "0") or "0")
        raw = req.rfile.read(length) if length else b""
        body = json.loads(raw.decode("utf-8")) if raw else None
        self.seen.append((req.command, req.path, req.headers.get("X-Coreline-Agent-Token"), body))
        self.legacy_tokens.append(req.headers.get("X-Cuetrack-Agent-Token"))
        status, payload = self.responder(req.command, req.path, body)
        data = json.dumps(payload).encode("utf-8")
        try:
            req.send_response(status)
            req.send_header("Content-Type", "application/json")
            req.send_header("Content-Length", str(len(data)))
            req.end_headers()
            req.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            # The client gave up first (timeout tests).
            pass

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.httpd.server_port

    def client(self, token="tok"):
        return AgentClient(url=self.url, token=token, timeout=2)

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)
