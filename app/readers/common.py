"""Helpers shared by the built-in readers (builtin.py lists them).

The word and line tools come from mmt.py, the first reader; this file adds what the newer readers
share: dates written in other ways, names, airline logos, and the journey type.
"""

import base64
import io
import os
import re
from datetime import date

from mmt import MONTHS, TITLES, WEEKDAYS, INDIA, Refuse  # noqa: F401  (re-exported for the readers)

PAX_TYPE = {"ADULT": "ADT", "CHILD": "CHD", "INFANT": "INF", "ADT": "ADT", "CHD": "CHD", "INF": "INF"}


def make_date(year, mon, day, dow, what, notes):
    """A date from its parts; the printed weekday, when there is one, must match."""
    m = MONTHS.get(str(mon)[:3].upper())
    if m is None:
        raise Refuse(f"{what}: \"{mon}\" is not a month.")
    try:
        d = date(int(year), m, int(day))
    except ValueError:
        raise Refuse(f"{what}: {day} {mon} {year} is not a date.")
    if dow and dow[:3].upper() in WEEKDAYS and WEEKDAYS[d.weekday()] != dow[:3].upper():
        notes.append(f"{what}: the ticket prints {dow} for {d.isoformat()}, which is a {WEEKDAYS[d.weekday()].title()}. Check the date.")
    return d


def date_in_year_of(base, mon, day, dow, what, notes):
    """'Wed, Dec 30' printed without a year, on or after the journey's date `base`."""
    m = MONTHS.get(str(mon)[:3].upper())
    if m is None:
        raise Refuse(f"{what}: \"{mon}\" is not a month.")
    year = base.year + (1 if (m, int(day)) < (base.month, base.day) else 0)
    return make_date(year, mon, day, dow, what, notes)


def iso(d, hhmm):
    h, m = hhmm.split(":")
    return f"{d.isoformat()}T{int(h):02d}:{m}"


def split_name(tokens, notes, first_names=None):
    """['Mr', 'RAVI', 'KUMAR', 'SHARMA'] -> title, first, last.

    first_names: the given names when the document states them (a greeting such as "Dear RAVI KUMAR");
    otherwise the last word is taken as the last name, and that is noted.
    """
    title = tokens[0] if tokens and tokens[0].upper().strip(".") in TITLES else None
    names = tokens[1:] if title else list(tokens)
    if not names:
        raise Refuse("A passenger has no name.")
    full = " ".join(names)
    if first_names and full.upper().startswith(first_names.upper() + " ") and len(full) > len(first_names) + 1:
        return title, full[: len(first_names)], full[len(first_names) + 1 :]
    if len(names) == 1:
        notes.append(f"{names[0]} has a single name on the ticket; it is shown as the last name.")
        return title, None, names[0]
    first, last = " ".join(names[:-1]), names[-1]
    if len(names) > 2:
        notes.append(f"Name split as first name {first}, last name {last} (the last word is taken as the last name).")
    return title, first, last


def type_from_title(title, notes):
    """ADT for MR or MRS, CHD for MSTR (the airlines' own titles), when the document states no type."""
    t = {"MR": "ADT", "MRS": "ADT", "MSTR": "CHD", "MASTER": "CHD"}.get((title or "").upper().strip("."))
    notes.append(f"The document does not state the passenger type; {t} is taken from the title {title}." if t else "The document does not state the passenger type; it is left blank.")
    return t


def title_case(title):
    return title[:1].upper() + title[1:].lower() if title else title


def journey_type(journeys):
    first, last = journeys[0]["segments"], journeys[-1]["segments"]
    if len(journeys) == 1:
        return "AIR_ONEWAY"
    if len(journeys) == 2 and last[-1]["to"]["code"] == first[0]["from"]["code"] and last[0]["from"]["code"] == first[-1]["to"]["code"]:
        return "AIR_RETURN"
    return "AIR_MULTICITY"


def is_international(segments):
    return any(s["from"]["code"] not in INDIA or s["to"]["code"] not in INDIA for s in segments)


def number_segments(journeys):
    n = 0
    for j in journeys:
        for s in j["segments"]:
            n += 1
            s["id"] = f"S{n}"


def segment(**values):
    """A segment with every field of the job format, unknown ones null."""
    seg = {
        "airline": None, "flight": None, "operated_by": None, "aircraft": None, "from": None, "to": None,
        "dep": None, "arr": None, "duration": None, "stops": None, "via": None, "cabin": None, "rbd": None,
        "fare_basis": None, "fare_brand": None,
    }
    seg.update(values)
    return seg


# ---------------------------------------------------------------- airline logos


def crop_png(pdf_path, im):
    """PNG bytes of one image on the page, white margins trimmed; None if it cannot be drawn."""
    try:
        import pypdfium2 as pdfium
        from PIL import Image, ImageChops

        scale = 4
        doc = pdfium.PdfDocument(pdf_path)
        try:
            pil = doc[im["p"]].render(scale=scale).to_pil().convert("RGB")
        finally:
            doc.close()
        pil = pil.crop((int(im["x0"] * scale), int(im["top"] * scale), int(im["x1"] * scale), int(im["bottom"] * scale)))
        ink = ImageChops.difference(pil, Image.new("RGB", pil.size, (255, 255, 255))).convert("L").point(lambda v: 255 if v > 24 else 0)
        cols = _span(list(ink.resize((ink.width, 1), Image.BOX).getdata()))
        if not cols:
            return None
        ink, pil = ink.crop((cols[0], 0, cols[1], ink.height)), pil.crop((cols[0], 0, cols[1], pil.height))
        rows = _span(list(ink.resize((1, ink.height), Image.BOX).getdata()))
        if not rows:
            return None
        out = io.BytesIO()
        pil.crop((0, rows[0], pil.width, rows[1])).save(out, format="PNG")
        return out.getvalue()
    except Exception:  # a missing logo only means a code badge is printed instead
        return None


def _span(ink):
    """First and last index of the inked runs, leaving out specks (runs with under 0.5% of the ink)."""
    runs, start = [], None
    for i, v in enumerate(ink + [0]):
        if v and start is None:
            start = i
        elif not v and start is not None:
            runs.append((start, i))
            start = None
    total = sum(ink)
    keep = [r for r in runs if sum(ink[r[0] : r[1]]) >= 0.005 * total]
    return (keep[0][0], keep[-1][1]) if keep else None


def airline_logo(code, pdf_path, im, logos_dir=None, inline=False):
    """The web gets the logo as a data: URI in the job; the PC saves it once to assets/airlines/<code>.png."""
    if not im or not code:
        return None
    if inline:
        png = crop_png(pdf_path, im)
        return "data:image/png;base64," + base64.b64encode(png).decode("ascii") if png else None
    if logos_dir and not any(os.path.exists(os.path.join(logos_dir, f"{code}.{e}")) for e in ("png", "jpg", "jpeg", "webp", "svg")):
        png = crop_png(pdf_path, im)
        if png:
            with open(os.path.join(logos_dir, f"{code}.png"), "wb") as f:
                f.write(png)
    return None


def compact_duration(text):
    """'10 h 10 m' -> '10h 10m' (spacing only; the numbers are the ticket's)."""
    return re.sub(r"(\d+)\s+([hm])\b", r"\1\2", text).strip() or None


# ---------------------------------------------------------------- hotels

def hotel(**values):
    """A hotel with every field of the job format, unknown ones empty."""
    h = {
        "confirmation_no": None, "status": None, "name": None, "stars": None, "address": None, "phone": None,
        "email": None, "landmark": None, "checkin": {"date": None, "time": None},
        "checkout": {"date": None, "time": None}, "nights": None, "rooms": [], "inclusions": [],
        "special_requests": [], "payment": {"mode": None, "pay_at_hotel": []},
        "policies": {"cancellation": [], "id": [], "other": []},
    }
    h.update(values)
    return h


def clock24(text):
    """'02 PM', '2:00 PM', '10 AM' or '14:00' -> 'HH:MM' (the same time, written in 24 hours); else None."""
    t = re.sub(r"\.", "", str(text or "")).strip().upper()
    m = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?\s*([AP])M", t)
    if m and 1 <= int(m.group(1)) <= 12 and (m.group(2) is None or int(m.group(2)) < 60):
        return f"{int(m.group(1)) % 12 + (12 if m.group(3) == 'P' else 0):02d}:{m.group(2) or '00'}"
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", t)
    if m and int(m.group(1)) < 24 and int(m.group(2)) < 60:
        return f"{int(m.group(1)):02d}:{m.group(2)}"
    return None


# The meal plan's code, only for the usual ways of writing it; the source's own words are always kept.
MEAL_CODES = [
    (r"room\s*only|no meals?|without meals?", "EP"),
    (r"(?:with |free )?breakfast(?: included)?|room with breakfast|bed and breakfast", "CP"),
    (r"breakfast (?:and|&|\+) (?:lunch|dinner)|half board", "MAP"),
    (r"all meals(?: included)?|full board|breakfast,? lunch (?:and|&) dinner", "AP"),
]


def meal_code(words):
    t = re.sub(r"\s+", " ", str(words or "")).strip(" .")
    return next((code for rx, code in MEAL_CODES if re.fullmatch(rx, t, re.I)), None)


def occupancy(text):
    """'1 adult', '2 adults, 1 child' -> (adults, children); None when the text says something else."""
    t = str(text or "").strip()
    m = re.fullmatch(r"(\d+)\s+adults?(?:\s*(?:,|and|&|\+)\s*(\d+)\s+(?:child|children|kids?))?", t, re.I)
    return (int(m.group(1)), int(m.group(2) or 0)) if m else None


def plain_number(code, what):
    """(number, note) where a voucher has no hotel confirmation number: the supplier's own number without
    the letters in front of it (CT_1234567890 -> 1234567890), as the agency prints it. The general reader does the
    same (confirmationOf in app/ui/reader/hotel.js). (None, note) when the code is of another kind."""
    m = re.fullmatch(r"[A-Z]{0,4}[_-]?(\d{6,})", str(code or ""))
    if not m:
        return None, "The voucher shows no hotel confirmation number. Type it under Confirmation no. if you have it."
    return m.group(1), f"The voucher shows no hotel confirmation number: the {what} is printed in its place, without the supplier's letters."


ID_RULE = re.compile(r"\b(?:ID|identification|identity|photo|passports?|visas?|couples?|residents?|nationals?|nationality)\b", re.I)
SUPPLIER_VOICE = re.compile(r"\b(?:[Ww]e|us|[Oo]ur|ours|[Oo]urselves)\b")
NO_SHOW = re.compile(r"\bno[- ]show\b|\bdon'?t show up\b|\bdo not show up\b|\bfail(?:s|ed)? to (?:show|arrive)\b", re.I)


def supplier_voice(text, names):
    """True when a hotel rule names the supplier or speaks as the supplier (we, us, our)."""
    if any(re.search(rf"(?<![A-Za-z]){re.escape(n)}(?![A-Za-z])", text, re.I) for n in names):
        return True
    return bool(SUPPLIER_VOICE.search(text))


def sort_rules(items, policies):
    """Hotel rules into policies: ID and guest-profile rules under "id", the rest under "other"."""
    for t in items:
        policies["id" if ID_RULE.search(t) else "other"].append(t)


def clip(text, n=90):
    return text if len(text) <= n else text[: n - 1].rstrip() + "…"
