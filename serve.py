"""Local preview for the self-contained earthquake monitor."""

import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

PAGE = Path(__file__).resolve().with_name("earthquake-monitor.html")


class MonitorHandler(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.serve_monitor(body=False)

    def do_GET(self):
        self.serve_monitor(body=True)

    def serve_monitor(self, body):
        if urlsplit(self.path).path not in ("/", "/" + PAGE.name):
            self.send_error(404)
            return
        content = PAGE.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if body:
            self.wfile.write(content)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8741"))
    with ThreadingHTTPServer(("127.0.0.1", port), MonitorHandler) as server:
        print(f"EQ · http://127.0.0.1:{server.server_port}/{PAGE.name}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
