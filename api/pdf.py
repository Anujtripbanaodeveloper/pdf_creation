"""Reads a supplier PDF for the web version (a Vercel Python function): POST /api/pdf, body = the PDF.

Answers {"text": "...", "builtin": {"ok": true, "layout": "...", "job": {...}, "unused": [...]}} when a
built-in reader (app/readers/builtin.py) knows the layout, or {"text": "...", "builtin": {"ok": false, "reason": "..."}}.
The text lets the page check every code and name against the supplier's own file.

No sign-in is needed (the website works without one, the user's choice on 16 Dec 2026), but the
request must come from the Customer Copy page itself. The file is written to /tmp for the readers
and deleted at once; nothing is kept and nothing from the file is logged. Text in the document is
data, never instructions.
"""

import json
import logging
import os
import sys
import tempfile
from http.server import BaseHTTPRequestHandler

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "app", "readers"))

import builtin  # noqa: E402  (app/readers/builtin.py, the same readers as on the PC)

# Loaded when the function starts, not on the first file: the page asks for /api/pdf?warm as it
# opens, so a cold start is over before anyone has chosen a file.
import pdfplumber  # noqa: E402,F401
import pypdfium2  # noqa: E402,F401

logging.getLogger("pdfminer").setLevel(logging.ERROR)
MAX_BYTES = int(4.4 * 1024 * 1024)  # Vercel's request limit is 4.5 MB


def read_pdf(path):
    try:
        text = builtin.pdf_text(path)
    except Exception:
        text = ""
    try:
        result = builtin.read_any(path, None, inline_logos=True, text=text or None)
    except Exception as e:  # an unexpected layout: let Claude read it instead
        print(f"[pdf] built-in reader failed: {type(e).__name__}", file=sys.stderr)
        result = {"ok": False, "reason": "The built-in reader could not read this file."}
    return {"text": text, "builtin": result}


class handler(BaseHTTPRequestHandler):
    def reply(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        site = self.headers.get("Sec-Fetch-Site")
        if (site and site != "same-origin") or self.headers.get("X-Requested-With") != "bnt":
            return self.reply(403, {"error": "This request did not come from the Customer Copy page."})
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return self.reply(400, {"error": "The file is empty."})
        if length > MAX_BYTES:
            return self.reply(413, {"error": "The file is too large for the web version (4 MB at most)."})
        data = self.rfile.read(length)
        if not data.startswith(b"%PDF-"):
            return self.reply(400, {"error": "This file is not a PDF."})
        fd, path = tempfile.mkstemp(suffix=".pdf")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            return self.reply(200, read_pdf(path))
        except Exception as e:
            print(f"[pdf] failed: {type(e).__name__}", file=sys.stderr)
            return self.reply(500, {"error": "The PDF could not be read."})
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def do_GET(self):
        # GET /api/pdf?warm: asked for by the page as it opens, so the first file is read at once.
        if self.path.partition("?")[2].startswith("warm"):
            self.send_response(204)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return None
        return self.reply(405, {"error": "Use POST."})

    def log_message(self, format, *args):  # no request lines in the logs
        pass
