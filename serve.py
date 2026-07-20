import os, sys
from pathlib import Path

os.chdir(Path(__file__).resolve().parent)
import http.server, socketserver
PORT = int(os.environ.get('PORT', 8741))
handler = http.server.SimpleHTTPRequestHandler
handler.log_message = lambda *a: None
with socketserver.TCPServer(('', PORT), handler) as s:
    s.serve_forever()
