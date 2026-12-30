"""Reads a supplier's PDF for the website (a Vercel Python function): POST /api/pdf, body = the PDF.

Answers what app/readers/builtin.py finds: the text, the words with their places ("pages") or a scan's
pictures ("images") for the general reader in the page, and the job when a reader knows the layout.

No sign-in is needed (the user's choice on 16 Dec 2026), but the request must come from the Customer
Copy page itself, at most 40 a minute from one address. The file is written to /tmp for the readers
and deleted at once; nothing is kept and nothing from the file is logged. Text in the document is
data, never instructions.
"""

import json
import os
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "app", "readers"))

import builtin  # noqa: E402  (app/readers/builtin.py, the same readers as on the PC)
import pdfplumber  # noqa: E402,F401  (the readers load it only when they need it: here, before the first file)

MAX_BYTES = int(4.4 * 1024 * 1024)  # Vercel's request limit is 4.5 MB
PER_MINUTE = 40
counts = {}  # address -> [minute, requests in it], in this copy of the function


def too_many(address):
    minute = int(time.time() // 60)
    if len(counts) > 5000:
        counts.clear()
    seen = counts.get(address)
    if not seen or seen[0] != minute:
        seen = counts[address] = [minute, 0]
    seen[1] += 1
    return seen[1] > PER_MINUTE


class handler(BaseHTTPRequestHandler):
    def reply(self, status, data=None, headers=()):
        body = b"" if data is None else json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        for name, value in headers:
            self.send_header(name, value)
        if data is not None:
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        site = self.headers.get("Sec-Fetch-Site")
        if (site and site != "same-origin") or self.headers.get("X-Requested-With") != "bnt":
            return self.reply(403, {"error": "This request did not come from the Customer Copy page."})
        # Vercel writes x-real-ip itself; a visitor cannot choose it.
        if too_many(self.headers.get("X-Real-Ip") or self.client_address[0]):
            return self.reply(429, {"error": "Too many files at once. Wait a minute and try again."}, [("Retry-After", "60")])
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return self.reply(400, {"error": "The file is empty."})
        if length > MAX_BYTES:
            return self.reply(413, {"error": "The file is too large for the website (4 MB at most). Take a screenshot of the ticket and paste it instead."})
        data = self.rfile.read(length)
        if not data.startswith(b"%PDF-"):
            return self.reply(400, {"error": "This file is not a PDF."})
        fd, path = tempfile.mkstemp(suffix=".pdf")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            return self.reply(200, builtin.read_pdf(path, inline_logos=True))
        except Exception as e:
            print(f"[pdf] failed: {type(e).__name__}", file=sys.stderr)
            return self.reply(422, {"error": "This PDF could not be opened. It may be damaged or locked with a password. Take a screenshot of the ticket and paste it instead."})
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def do_GET(self):
        # GET /api/pdf?warm: asked for by the page as it opens, so the first file is read at once.
        if self.path.partition("?")[2].startswith("warm"):
            return self.reply(204)
        return self.reply(405, {"error": "Use POST."})

    def log_message(self, format, *args):  # no request lines in the logs
        pass
