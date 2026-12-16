"""Built-in reader for MakeMyTrip flight e-tickets (the layout of reference/format-reference_BOM-DXB.pdf).

    python -I app/readers/mmt.py <ticket.pdf> [--logos assets/airlines | --inline-logos]

Prints one JSON object: {"ok": true, "job": {...}, "unused": [...]} or {"ok": false, "reason": "..."}.

It works from word positions, because the ticket's columns run together in plain text, and it reads
only the layout it knows: anything unexpected is refused, never guessed. Every value it returns is
copied from the ticket's text. The supplier's name, contact details, booking ID and barcode go into
_report.removed and _firewall, so the renderer can never print them. Text it did not use is listed
in "unused" for the person who checks the copy. Nothing in the document is executed or followed.
"""

import argparse
import base64
import io
import json
import logging
import os
import re
import sys
from datetime import date

logging.getLogger("pdfminer").setLevel(logging.ERROR)

TITLES = {"MR", "MRS", "MS", "MISS", "MSTR", "MASTER", "DR", "PROF", "CAPT", "SHRI", "SMT"}
TYPE_TAG = {"A": "ADT", "C": "CHD", "I": "INF", "ADT": "ADT", "CHD": "CHD", "INF": "INF"}
MONTHS = {m: i for i, m in enumerate("JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(), 1)}
WEEKDAYS = "MON TUE WED THU FRI SAT SUN".split()

# Indian airports (IATA). A flight touching any other airport counts as international, which only
# makes the connection-time warning stricter (2 h instead of 1 h 30).
INDIA = set(
    """AGR AGX AJL AKD AMD ATQ AYJ BBI BDQ BEK BEP BHJ BHO BHU BKB BLR BOM BPM BUP CBD CCJ CCU CDP CJB
    CNN COK DBD DBR DED DEL DGH DHM DIB DIU DMU GAU GAY GDB GOI GOP GOX GWL HBX HGI HJR HSR HSS HYD IDR
    IMF ISK IXA IXB IXC IXD IXE IXG IXH IXI IXJ IXK IXL IXM IXN IXP IXQ IXR IXS IXT IXU IXV IXW IXY IXZ
    JAI JDH JGA JGB JLR JRG JRH JSA KJB KLH KNU KQH KUU LKO LUH MYQ MZU NAG NDC NMI NVY PAB PAT PBD PGH
    PNQ PNY PUT PYG RAJ RDP REW RJA RMD RPR RQY RUP SAG SDW SHL SLV STV SXR SXV TCR TEI TEZ TIR TNI TRV
    TRZ UDR VDY VGA VNS VTZ ZER""".split()
)


class Refuse(Exception):
    """The document is not in a layout this reader knows."""


# ---------------------------------------------------------------- words and lines


def load_words(pdf):
    words = []
    for pi, page in enumerate(pdf.pages):
        for w in page.extract_words(extra_attrs=["fontname", "size"]):
            words.append(
                {
                    "p": pi,
                    "top": w["top"],
                    "bottom": w["bottom"],
                    "x0": w["x0"],
                    "x1": w["x1"],
                    "size": w["size"],
                    "text": w["text"],
                    "bold": "Bold" in w["fontname"] or "Black" in w["fontname"],
                    "black": "Black" in w["fontname"],
                    "used": False,
                }
            )
    words.sort(key=lambda w: (w["p"], w["top"], w["x0"]))
    return words


def group_lines(words, tol=2.5):
    lines = []
    for w in sorted(words, key=lambda w: (w["p"], w["top"], w["x0"])):
        if lines and lines[-1]["p"] == w["p"] and abs(lines[-1]["top"] - w["top"]) <= tol:
            lines[-1]["words"].append(w)
        else:
            lines.append({"p": w["p"], "top": w["top"], "words": [w]})
    for line in lines:
        line["words"].sort(key=lambda w: w["x0"])
        line["text"] = " ".join(w["text"] for w in line["words"])
        line["bottom"] = max(w["bottom"] for w in line["words"])
        line["mid"] = sum((w["top"] + w["bottom"]) / 2 for w in line["words"]) / len(line["words"])
    return lines


def pos(x):
    return (x["p"], x["top"])


def between(items, start, end):
    """Items whose position is after start (exclusive) and before end (exclusive); None = open."""
    return [i for i in items if (start is None or pos(i) > start) and (end is None or pos(i) < end)]


def use(words):
    for w in words:
        w["used"] = True
    return words


def text_of(words):
    return " ".join(w["text"] for w in sorted(words, key=lambda w: (w["p"], w["top"], w["x0"])))


def phrases(line_words, gap=12):
    """Splits one line into phrases at horizontal gaps wider than `gap` points."""
    out = []
    for w in sorted(line_words, key=lambda w: w["x0"]):
        if out and w["x0"] - out[-1][-1]["x1"] <= gap:
            out[-1].append(w)
        else:
            out.append([w])
    return out


# ---------------------------------------------------------------- values


def parse_date(text, what, notes):
    """'Tue, 15 Dec, 2026' or "13 Dec '26" -> date. The weekday, when printed, must match."""
    m = re.search(r"(?:\b([A-Za-z]{3})[a-z]*,?\s+)?(\d{1,2})\s+([A-Za-z]{3})[a-z]*,?\s+'?(\d{4}|\d{2})\b", text)
    if not m:
        return None
    dow, day, mon, year = m.group(1), int(m.group(2)), MONTHS.get(m.group(3).upper()), int(m.group(4))
    if mon is None:
        return None
    if year < 100:
        year += 2000
    try:
        d = date(year, mon, day)
    except ValueError:
        return None
    if dow and dow.upper() in WEEKDAYS and WEEKDAYS[d.weekday()] != dow.upper():
        notes.append(f"{what}: the ticket prints {dow} for {d.isoformat()}, which is a {WEEKDAYS[d.weekday()].title()}. Check the date.")
    return d


def amount(text):
    m = re.search(r"-?[\d,]+(?:\.\d+)?", text)
    if not m:
        return None
    v = float(m.group(0).replace(",", ""))
    return int(v) if v.is_integer() else v


FLIGHT_RE = re.compile(r"^[A-Z0-9]{2}\s?-?\s?\d{1,4}[A-Z]?$")
TIME_RE = re.compile(r"^\d{1,2}:\d{2}$")
CITY_RE = re.compile(r"^(.*?)\s*\(([A-Z]{3})\)$")


# ---------------------------------------------------------------- the reader


def read(path, logos_dir=None, inline_logos=False):
    """logos_dir: save airline logos there (the PC). inline_logos: put them in the job as data: URIs (the web)."""
    import pdfplumber

    notes, removed, firewall = [], [], []
    with pdfplumber.open(path) as pdf:
        words = load_words(pdf)
        if not words:
            raise Refuse("The PDF has no text (it is a scan or a photo). The built-in reader needs the PDF as the supplier sent it.")
        lines = group_lines(words)
        images = [dict(im, p=pi) for pi, page in enumerate(pdf.pages) for im in page.images]

    # ---- anchors: the title and the booking summary header
    title = next((l for l in lines if l["p"] == 0 and l["text"] == "E-Ticket" and l["words"][0]["size"] >= 16), None)
    head = next((l for l in lines if "Booking Time" in l["text"] and "Airline PNR" in l["text"]), None)
    if not title or not head:
        raise Refuse("This is not a MakeMyTrip e-ticket in the layout the built-in reader knows.")
    use(title["words"])

    # ---- the supplier's header: name, email, phone, address (never printed)
    header = between(lines, pos(title), pos(head))
    if not header or not header[0]["words"][0]["bold"]:
        raise Refuse("The supplier header is not where the built-in reader expects it.")
    company = header[0]["text"]
    for line in header:
        use(line["words"])
        value = re.sub(r"^(Email|Phone|Address)\s*:\s*", "", line["text"]).strip()
        if value:
            firewall.append(value)
    removed.append(f"Supplier header: {company} with its email, phone and address")

    # ---- booking summary: Booking Time | Booking ID | Airline PNR | Booking Status
    use(head["words"])
    cols = {" ".join(w["text"] for w in ph): ph[0]["x0"] for ph in phrases(head["words"])}
    bands = [l for l in lines if any(w["text"] == "Journey" for w in l["words"]) and l["words"][0]["black"]]
    if not bands:
        raise Refuse("No journey section (\"Onward Journey\") found.")
    summary_words = [w for l in between(lines, pos(head), pos(bands[0])) for w in l["words"]]
    starts = sorted(cols.items(), key=lambda kv: kv[1])

    def column(label):
        if label not in cols:
            return []
        i = [k for k, _ in starts].index(label)
        lo = cols[label] - 10
        hi = starts[i + 1][1] - 10 if i + 1 < len(starts) else 10_000
        return use([w for w in summary_words if lo <= w["x0"] < hi])

    booked = text_of(column("Booking Time"))
    booking_id = text_of(column("Booking ID"))
    pnr_words = [w["text"].strip(",") for w in column("Airline PNR")]
    status = text_of(column("Booking Status"))
    booking_date = None
    bd = parse_date(booked, "Booking time", notes)
    bt = re.search(r"(\d{1,2}):(\d{2})\s*$", booked)
    if bd:
        booking_date = bd.isoformat() + (f"T{int(bt.group(1)):02d}:{bt.group(2)}" if bt else "")
    if booking_id:
        removed.append(f"Supplier Booking ID {booking_id}")
        firewall.append(booking_id)

    # ---- section ends
    fare_head = next((l for l in lines if l["text"] == "FARE DETAILS"), None)
    info_head = next((l for l in lines if l["text"] == "Important Information"), None)
    ends = [pos(b) for b in bands[1:]] + [pos(x) for x in (fare_head, info_head) if x]

    journeys, passengers, seg_n = [], [], 0
    for bi, band in enumerate(bands):
        use(band["words"])
        label = " ".join(w["text"] for w in band["words"] if w["black"] and w["text"] != "Journey") or None
        band_pnr = None
        bw = band["words"]
        for i, w in enumerate(bw):
            if w["text"] == "PNR:" and i + 1 < len(bw):
                band_pnr = bw[i + 1]["text"]
        end = min([e for e in ends if e > pos(band)], default=None)
        section = between(lines, pos(band), end)
        pax_head = next((l for l in section if l["text"].startswith("Passenger Details")), None)
        extras_head = next((l for l in section if l["text"] == "Extras"), None)
        if not pax_head:
            raise Refuse(f"No passenger table in the {label or 'journey'} section.")
        use(pax_head["words"])

        segments = read_flights(between(section, pos(band), pos(pax_head)), images, logos_dir, path, notes, inline_logos)
        if not segments:
            raise Refuse(f"No flight found in the {label or 'journey'} section.")
        for s in segments:
            seg_n += 1
            s["id"] = f"S{seg_n}"
        journeys.append({"label": label, "pnr": band_pnr, "segments": segments})

        pax_end = pos(extras_head) if extras_head else end
        read_passengers(between(section, pos(pax_head), pax_end), segments, passengers, bi, notes)
        if any(im["p"] == pax_head["p"] and im["top"] > pax_head["top"] and (pax_end is None or (im["p"], im["top"]) < pax_end) for im in images):
            if "Supplier barcode in the passenger row" not in removed:
                removed.append("Supplier barcode in the passenger row")
        if extras_head:
            use(extras_head["words"])
            read_extras(between(section, pos(extras_head), end), segments, passengers, notes)

    # one ticket list per passenger: a single number when every journey shows the same one
    for p in passengers:
        tickets = p.pop("_tickets")
        flat = [t for ts in tickets for t in ts]
        if len(tickets) > 1 and all(ts == tickets[0] for ts in tickets):
            flat = tickets[0]
        p["eticket"] = flat[0] if len(flat) == 1 else (flat or None)

    # ---- fare
    source_price = None
    if fare_head:
        use(fare_head["words"])
        fare_lines = between(lines, pos(fare_head), pos(info_head) if info_head else None)
        rows, total, total_label = [], None, None
        for line in fare_lines:
            if line["p"] != fare_head["p"]:
                break
            ws = line["words"]
            cur = next((i for i, w in enumerate(ws) if w["text"] == "₹"), None)
            if cur is None:
                continue
            label_text = " ".join(w["text"] for w in ws[:cur])
            value = amount(" ".join(w["text"] for w in ws[cur + 1 :]))
            if not label_text or value is None:
                continue
            use(ws)
            if re.match(r"^total\b", label_text, re.I):
                total, total_label = value, label_text
            else:
                rows.append({"label": label_text, "amount": value})
        if rows or total is not None:
            source_price = {"currency": "INR", "lines": rows, "total_label": total_label, "total": total}

    # ---- important information: bullets, sorted into rules / info / left off
    rules = {"refundable": None, "cancellation": [], "change": []}
    info, covered, liability = [], [], False
    if info_head:
        use(info_head["words"])
        bullets, cur = [], None
        for w in between(words, pos(info_head), None):
            if w["text"] == "•":
                use([w])
                cur = []
                bullets.append(cur)
            elif cur is not None:
                cur.append(w)
        for b in bullets:
            text = text_of(b)
            if not text:
                continue
            use(b)
            low = text.lower()
            if re.search(r"photo identification|photo id\b", low):
                covered.append("photo ID")
            elif re.search(r"arrive at the airport|check-in counters", low):
                covered.append("airport arrival and check-in closing")
            elif re.search(r"printed copy|electronic display", low):
                covered.append("carrying the e-ticket")
            elif re.search(r"won.t be responsible|not be responsible|not responsible|no liability", low):
                liability = True
            elif rules["refundable"] is None and re.search(r"\b(non-?refundable|refundable)\b", low):
                rules["refundable"] = text
            elif re.search(r"refund|cancel", low):
                rules["cancellation"].append(text)
            elif re.search(r"date change|reschedul|change fee|changeable", low):
                rules["change"].append(text)
            else:
                info.append(text)
    if covered:
        notes.append(f"Source bullets left off because the company's own terms are printed instead: {', '.join(covered)}.")
    if liability:
        notes.append("The supplier's own liability line (\"We won't be responsible for any delay...\") is left off.")

    # ---- the job
    segs = [s for j in journeys for s in j["segments"]]
    first, last = journeys[0]["segments"], journeys[-1]["segments"]
    if len(journeys) == 1:
        jtype = "AIR_ONEWAY"
    elif len(journeys) == 2 and last[-1]["to"]["code"] == first[0]["from"]["code"] and last[0]["from"]["code"] == first[-1]["to"]["code"]:
        jtype = "AIR_RETURN"
    else:
        jtype = "AIR_MULTICITY"
    pnrs = list(dict.fromkeys([p for p in pnr_words if p] + [j["pnr"] for j in journeys if j["pnr"]]))
    for j in journeys:
        if len(pnrs) == 1 and j["pnr"] == pnrs[0]:
            j["pnr"] = None if len(journeys) > 1 else j["pnr"]
    st = status.strip().upper() or None
    notes.insert(0, "Read by the built-in MakeMyTrip reader.")
    job = {
        "type": jtype,
        "issued": None,
        "booking_date": booking_date,
        "air": {
            "pnr": pnrs[0] if pnrs else None,
            "status": st,
            "international": any(s["from"]["code"] not in INDIA or s["to"]["code"] not in INDIA for s in segs),
            "passengers": passengers,
            "journeys": journeys,
            "rules": rules,
            "info": info,
        },
        "_report": {
            "detected_type": f"{jtype} (MakeMyTrip e-ticket, read by the built-in reader)",
            "removed": removed,
            "ocr_doubts": [],
            "notes": notes,
        },
        "_firewall": list(dict.fromkeys(firewall)),
    }
    if source_price:
        job["source_price"] = source_price
    unused = [l["text"] for l in group_lines([w for w in words if not w["used"]])]
    return job, unused


def read_flights(section_lines, images, logos_dir, pdf_path, notes, inline_logos=False):
    """Each flight block starts with the line that holds both the departure and the arrival time."""
    starts = [l for l in section_lines if sum(1 for w in l["words"] if TIME_RE.match(w["text"]) and w["size"] >= 11) >= 2]
    segments = []
    for k, start in enumerate(starts):
        block = between(section_lines, (start["p"], start["top"] - 0.01), pos(starts[k + 1]) if k + 1 < len(starts) else None)
        bwords = [w for l in block for w in l["words"]]
        times = sorted([w for w in start["words"] if TIME_RE.match(w["text"]) and w["size"] >= 11], key=lambda w: w["x0"])
        dep_t, arr_t = times[0], times[-1]
        dur = [w for w in bwords if re.match(r"^\d{1,2}h$|^\d{1,2}m$|^\d{1,2}h\d{1,2}m$", w["text"]) and dep_t["x0"] + 60 < w["x0"] < arr_t["x1"] - 60]
        mid_lo = min((w["x0"] for w in dur), default=(dep_t["x0"] + arr_t["x1"]) / 2) - 3
        mid_hi = max((w["x1"] for w in dur), default=(dep_t["x0"] + arr_t["x1"]) / 2) + 3

        def col(w):
            if w["x0"] < dep_t["x0"] - 4:
                return "airline"
            if w["x0"] < mid_lo:
                return "dep"
            if w["x0"] < mid_hi:
                return "mid"
            return "arr"

        cols = {c: group_lines([w for w in bwords if col(w) == c]) for c in ("airline", "dep", "mid", "arr")}

        # airline column: name (one or more lines), flight number, cabin, then extras
        al = cols["airline"]
        fi = next((i for i, l in enumerate(al) if FLIGHT_RE.match(l["text"])), None)
        if fi is None or fi == 0:
            raise Refuse("The airline name and flight number are not where the built-in reader expects them.")
        airline = " ".join(l["text"] for l in al[:fi])
        flight = al[fi]["text"]
        cabin = al[fi + 1]["text"] if fi + 1 < len(al) else None
        operated = None
        for l in al[fi + 2 :]:
            if l["text"].lower().startswith("operated by"):
                operated = re.sub(r"^operated by\s*", "", l["text"], flags=re.I)
                use(l["words"])
        use([w for l in al[: fi + 2] for w in l["words"]])

        def end_point(lines_, t_word, what):
            if len(lines_) < 2:
                raise Refuse(f"The {what} details are not where the built-in reader expects them.")
            first = lines_[0]
            d = parse_date(" ".join(w["text"] for w in first["words"] if w is not t_word), f"{flight} {what} date", notes)
            m = CITY_RE.match(lines_[1]["text"])
            if not d or not m:
                raise Refuse(f"The {what} date or city of {flight} could not be read.")
            use(first["words"] + lines_[1]["words"])
            airport, terminal = [], None
            for l in lines_[2:]:
                tm = re.search(r"\bTerminal\s*[-:]?\s*([A-Za-z0-9]+)\b", l["text"], re.I)
                if tm:
                    terminal = tm.group(0)
                    use(l["words"])
                    rest = l["text"].replace(tm.group(0), "").strip(" ,-")
                    if rest:
                        airport.append(rest)
                else:
                    airport.append(l["text"])
                    use(l["words"])
            hh, mm = t_word["text"].split(":")
            return {"code": m.group(2), "city": m.group(1).strip() or None, "airport": " ".join(airport) or None, "terminal": terminal}, f"{d.isoformat()}T{int(hh):02d}:{mm}"

        frm, dep = end_point(cols["dep"], dep_t, "departure")
        to, arr = end_point(cols["arr"], arr_t, "arrival")
        duration = " ".join(w["text"] for w in dur) or None
        use(dur)
        stops, via = None, None
        for l in cols["mid"]:
            t = l["text"]
            if re.search(r"non-?stop", t, re.I):
                stops = 0
                use(l["words"])
            elif re.search(r"(\d+)\s*stops?", t, re.I):
                stops = int(re.search(r"(\d+)\s*stops?", t, re.I).group(1))
                vm = re.search(r"via\s+(.+)$", t, re.I)
                via = vm.group(1) if vm else None
                use(l["words"])

        # the airline's logo sits left of the airline name: keep it for the customer copy
        code = re.match(r"^([A-Z0-9]{2})", flight).group(1)
        logo = None
        if inline_logos:
            png = crop_logo(images, start, dep_t, pdf_path)
            if png:
                logo = "data:image/png;base64," + base64.b64encode(png).decode("ascii")
        elif logos_dir:
            save_logo(images, start, dep_t, code, logos_dir, pdf_path)

        segments.append(
            {
                "airline": airline,
                "flight": flight,
                "operated_by": operated,
                "aircraft": None,
                "from": frm,
                "to": to,
                "dep": dep,
                "arr": arr,
                "duration": duration,
                "stops": stops,
                "via": via,
                "cabin": cabin,
                "rbd": None,
                "fare_basis": None,
                "fare_brand": None,
            }
        )
        if logo:
            segments[-1]["airline_logo"] = logo
    return segments


def crop_logo(images, start, dep_t, pdf_path):
    """PNG bytes of the airline logo printed left of the airline name, or None."""
    cand = [
        im
        for im in images
        if im["p"] == start["p"] and im["x1"] <= dep_t["x0"] and abs(im["top"] - start["top"]) < 40 and (im["x1"] - im["x0"]) >= 18
    ]
    if not cand:
        return None
    im = cand[0]
    try:
        import pypdfium2 as pdfium

        page = pdfium.PdfDocument(pdf_path)[im["p"]]
        scale = 4
        pil = page.render(scale=scale).to_pil()
        out = io.BytesIO()
        pil.crop((int(im["x0"] * scale), int(im["top"] * scale), int(im["x1"] * scale), int(im["bottom"] * scale))).save(out, format="PNG")
        return out.getvalue()
    except Exception:  # a missing logo only means a code badge is printed instead
        return None


def save_logo(images, start, dep_t, code, logos_dir, pdf_path):
    target = os.path.join(logos_dir, f"{code}.png")
    if any(os.path.exists(os.path.join(logos_dir, f"{code}.{e}")) for e in ("png", "jpg", "jpeg", "webp", "svg")):
        return
    png = crop_logo(images, start, dep_t, pdf_path)
    if png:
        with open(target, "wb") as f:
            f.write(png)


def name_key(text):
    return re.sub(r"\s+", " ", text).strip().upper()


def read_passengers(section_lines, segments, passengers, journey_index, notes):
    words = [w for l in section_lines for w in l["words"]]
    name_line = next((l for l in section_lines if "Passenger Name" in l["text"]), None)
    if not name_line:
        raise Refuse("The passenger table header is missing.")
    band = [w for w in words if abs(w["top"] - name_line["top"]) <= 12]
    use(band)
    find = lambda t: next((w for w in band if w["text"] == t), None)
    starts = {"name": find("Passenger"), "dob": find("Date"), "ticket": find("Ticket"), "bag": find("Baggage")}
    if not starts["name"] or not starts["ticket"]:
        raise Refuse("The passenger table columns are not where the built-in reader expects them.")
    order = sorted([(k, w["x0"]) for k, w in starts.items() if w], key=lambda kv: kv[1])
    top_rows = max(w["bottom"] for w in band)
    rows = [w for w in words if not w["used"] and (w["p"], w["top"]) > (name_line["p"], top_rows)]

    def col(w):
        name = order[0][0]
        for k, x in order:
            if w["x0"] >= x - 6:
                name = k
        return name

    # names run until their type tag "(A)", "(C)" or "(I)"
    pax, cur = [], []
    for w in sorted([w for w in rows if col(w) == "name"], key=lambda w: (w["p"], w["top"], w["x0"])):
        tag = re.match(r"^\((A|C|I|ADT|CHD|INF)\)$", w["text"])
        cur.append(w)
        if tag:
            pax.append({"words": cur[:-1], "type": TYPE_TAG[tag.group(1)]})
            cur = []
    if cur:
        raise Refuse(f"A passenger name without a type tag: {text_of(cur)}")
    if not pax:
        raise Refuse("No passengers found in the passenger table.")
    for p in pax:
        use(p["words"])
        use([w for w in rows if w["text"].startswith("(") and col(w) == "name"])
        ls = group_lines(p["words"])
        p["mid"] = sum(l["mid"] for l in ls) / len(ls)
        p["page"] = ls[0]["p"]

    values = {p_i: {"dob": [], "ticket": [], "bag": []} for p_i in range(len(pax))}
    for k in ("dob", "ticket", "bag"):
        for line in group_lines([w for w in rows if col(w) == k]):
            near = min(range(len(pax)), key=lambda i: abs(pax[i]["mid"] - line["mid"]) + (0 if pax[i]["page"] == line["p"] else 10_000))
            if abs(pax[near]["mid"] - line["mid"]) <= 30 and pax[near]["page"] == line["p"]:
                values[near][k].append(line)

    for i, p in enumerate(pax):
        tokens = [w["text"] for w in p["words"]]
        title = tokens[0] if tokens and tokens[0].upper().strip(".") in TITLES else None
        names = tokens[1:] if title else tokens
        if not names:
            raise Refuse("A passenger row has no name.")
        full = name_key(" ".join(tokens))
        existing = next((x for x in passengers if x["_key"] == full), None)
        if existing is None:
            first, last = (" ".join(names[:-1]), names[-1]) if len(names) > 1 else (None, names[0])
            if len(names) > 2:
                notes.append(f"Name split as first name {first}, last name {last} (the last word is taken as the last name).")
            if len(names) == 1:
                notes.append(f"{last} has a single name on the ticket; it is shown as the last name.")
            existing = {
                "_key": full,
                "title": title,
                "first": first,
                "last": last,
                "type": p["type"],
                "dob": None,
                "ff": None,
                "passport": None,
                "_tickets": [],
            }
            passengers.append(existing)
        v = values[i]
        dob_text = " ".join(l["text"] for l in v["dob"])
        if dob_text:
            m = re.match(r"^(\d{2})[-/.](\d{2})[-/.](\d{4})$", dob_text)
            if m:
                try:
                    existing["dob"] = date(int(m.group(3)), int(m.group(2)), int(m.group(1))).isoformat()
                    use([w for l in v["dob"] for w in l["words"]])
                except ValueError:
                    notes.append(f"Date of birth {dob_text} for {full} is not a valid date; left out.")
        tickets = [w["text"].strip(",") for l in v["ticket"] for w in l["words"]]
        use([w for l in v["ticket"] for w in l["words"]])
        existing["_tickets"].append(tickets)
        bags = []
        for l in v["bag"]:
            parts = [x.strip() for x in l["text"].split("|")]
            if len(parts) == 2:
                bags.append({"checkin": parts[0] or None, "cabin": parts[1] or None})
                use(l["words"])
        if len(bags) == 1 or (bags and len(bags) == len(segments)):
            existing.setdefault("baggage", {})
            for si, s in enumerate(segments):
                existing["baggage"][s["id"]] = bags[0] if len(bags) == 1 else bags[si]
        elif v["bag"]:
            notes.append(f"Baggage for {full} could not be matched to the flights; check it on the ticket.")
    for p in passengers:
        p.setdefault("baggage", {})


def read_extras(section_lines, segments, passengers, notes):
    words = [w for l in section_lines for w in l["words"]]
    head = next((l for l in section_lines if l["text"].startswith("Passenger Name")), None)
    if not head:
        return
    use(head["words"])
    sectors = [ph for ph in phrases(head["words"], gap=20) if text_of(ph) != "Passenger Name"]
    if len(sectors) != len(segments):
        notes.append(f"Extras not read: the table has {len(sectors)} flight column(s) for {len(segments)} flight(s).")
        return
    edges = [ph[0]["x0"] - 25 for ph in sectors]
    rows = [w for w in words if not w["used"] and (w["p"], w["top"]) > (head["p"], head["bottom"])]
    name_lines = group_lines([w for w in rows if w["x1"] < edges[0]])
    if not name_lines:
        return

    def cell(w):
        idx = None
        for i, e in enumerate(edges):
            if w["x0"] >= e:
                idx = i
        return idx

    for nl in name_lines:
        p = next((x for x in passengers if x["_key"] == name_key(nl["text"])), None)
        if p is None:
            notes.append(f"Extras row \"{nl['text']}\" does not match a passenger; not used.")
            continue
        use(nl["words"])
        for si, s in enumerate(segments):
            cl = [l for l in group_lines([w for w in rows if cell(w) == si and w["p"] == nl["p"]]) if abs(l["mid"] - nl["mid"]) <= 30]
            if len(cl) != 3:
                if cl:
                    notes.append(f"Extras for {nl['text']} on {s['flight']} have {len(cl)} line(s), not 3 (meal, seat, baggage); not used.")
                continue
            meal, seat, bag = (l["text"] for l in cl)
            p.setdefault("meals", {})[s["id"]] = meal
            p.setdefault("seats", {})[s["id"]] = seat
            p.setdefault("extra_baggage", {})[s["id"]] = bag
            use([w for l in cl for w in l["words"]])


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("pdf")
    ap.add_argument("--logos", help="folder for airline logos found on the ticket (assets/airlines)")
    ap.add_argument("--inline-logos", action="store_true", help="put airline logos into the job as data: URIs instead")
    args = ap.parse_args()
    try:
        job, unused = read(args.pdf, args.logos, args.inline_logos)
        for p in job["air"]["passengers"]:
            p.pop("_key", None)
        out = {"ok": True, "job": job, "unused": unused}
    except Refuse as e:
        out = {"ok": False, "reason": str(e)}
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
