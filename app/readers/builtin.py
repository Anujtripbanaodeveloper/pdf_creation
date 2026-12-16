"""The built-in readers (free, no Claude): one per supplier layout this project knows.

    python -I app/readers/builtin.py <ticket.pdf> [--logos assets/airlines | --inline-logos]

Prints {"ok": true, "layout": "...", "job": {...}, "unused": [...]} or {"ok": false, "reason": "..."}.

Each reader knows one layout from real samples and refuses anything unexpected, so a file it does not
know is typed in by hand instead (or read by Claude, when it is connected). To add a layout: write a module with NAME, detect(text) and
read(path, logos_dir, inline_logos) -> (job, unused), and add it to READERS.
"""

import argparse
import json
import logging
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I leaves the script's folder off sys.path

import aix  # noqa: E402
import cleartrip_hotel  # noqa: E402
import emirates  # noqa: E402
import flightticket  # noqa: E402
import mmt  # noqa: E402
import tripbanao_hotel  # noqa: E402
from mmt import Refuse  # noqa: E402

logging.getLogger("pdfminer").setLevel(logging.ERROR)


class _MMT:
    NAME = "MakeMyTrip e-ticket"
    detect = staticmethod(lambda text: "E-Ticket" in text and "Booking Time" in text and "Airline PNR" in text)
    read = staticmethod(mmt.read)


READERS = [_MMT, flightticket, emirates, aix, cleartrip_hotel, tripbanao_hotel]
KNOWN = (
    "MakeMyTrip e-tickets, the agency portal's \"Flight Ticket\", Emirates \"Ticket & receipt\", Air India Express "
    "itineraries, and Cleartrip and TripBanao hotel vouchers"
)


def pdf_text(path):
    import pdfplumber

    with pdfplumber.open(path) as pdf:
        return "\n".join((p.extract_text() or "") for p in pdf.pages)


def read_any(path, logos_dir=None, inline_logos=False, text=None):
    """{"ok": True, "layout", "job", "unused"} from the first reader that knows the file, else {"ok": False, "reason"}."""
    if text is None:
        try:
            text = pdf_text(path)
        except Exception:
            return {"ok": False, "reason": "The PDF could not be opened."}
    if len(text.strip()) < 20:
        return {"ok": False, "reason": "The PDF has no text (it is a scan or a photo). The built-in readers need the PDF as the supplier sent it."}
    for r in READERS:
        try:
            if not r.detect(text):
                continue
        except Exception:
            continue
        try:
            job, unused = r.read(path, logos_dir, inline_logos)
        except Refuse as e:
            return {"ok": False, "reason": f"It looks like a {r.NAME}, but: {e}"}
        except Exception as e:  # an unexpected variant of the layout: let Claude read it instead
            print(f"[builtin] {r.NAME} reader failed: {type(e).__name__}: {e}", file=sys.stderr)
            return {"ok": False, "reason": f"It looks like a {r.NAME}, but the built-in reader could not read this variant."}
        for p in (job.get("air") or {}).get("passengers") or []:
            for k in [k for k in p if k.startswith("_")]:
                p.pop(k)
        return {"ok": True, "layout": r.NAME, "job": job, "unused": unused}
    return {"ok": False, "reason": f"The free built-in reader knows only {KNOWN}, and this file is none of them."}


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("pdf")
    ap.add_argument("--logos", help="folder for airline logos found on the ticket (assets/airlines)")
    ap.add_argument("--inline-logos", action="store_true", help="put airline logos into the job as data: URIs instead")
    args = ap.parse_args()
    out = read_any(args.pdf, args.logos, args.inline_logos)
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
