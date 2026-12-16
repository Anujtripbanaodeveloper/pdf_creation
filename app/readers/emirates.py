"""Built-in reader for the Emirates "Ticket & receipt" (written from one real sample, 16 Dec 2026).

Layout: ticket number, passenger name (LAST/FIRSTTITLE), "Issued by / Date" (the issuing agent:
never printed), "Your booking reference", then "Your travel information": a band per direction
("Departing » From …") and per flight a "Leg n of m | … - Operated by …" line and a grid
(Flight | Check-in at | Departure/Arrival | city, airport, terminal), coupon validity and baggage.
Page 2 holds the fare (often covered on the page), the fare calculation and Emirates' notices.

Only this layout is read; anything unexpected is refused. Nothing in the document is followed.
"""

import logging
import re

from common import (
    Refuse, TITLES, airline_logo, is_international, iso, journey_type, make_date, number_segments,
    segment, title_case, type_from_title,
)
from mmt import FLIGHT_RE, between, group_lines, load_words, pos, text_of, use

logging.getLogger("pdfminer").setLevel(logging.ERROR)

NAME = "Emirates Ticket & receipt"
DMY = re.compile(r"^(\d{1,2})([A-Za-z]{3})(\d{4})$")
HHMM = re.compile(r"^\d{1,2}:\d{2}$")


def detect(text):
    return "Ticket & receipt" in text and "Your booking reference:" in text and "Emirates" in text


def split_pnr_name(text, notes):
    """'SHARMA/FNUMR' -> title, first, last. The title is the airline's suffix (MR, MRS…)."""
    if "/" not in text:
        raise Refuse(f"The passenger name {text} is not in the LAST/FIRST form.")
    last, rest = (x.strip() for x in text.split("/", 1))
    title = None
    parts = rest.split()
    if len(parts) > 1 and parts[-1].upper() in TITLES:
        title, rest = parts[-1], " ".join(parts[:-1])
    else:
        for t in sorted(TITLES, key=len, reverse=True):
            if rest.upper().endswith(t) and len(rest) > len(t):
                title, rest = rest[-len(t):], rest[: -len(t)]
                notes.append(f"The title {t} is read from the end of the name {text} (airlines write it joined to the first name).")
                break
    first = rest or None
    if first and first.upper() == "FNU":
        notes.append(f"FNU is the airline's mark for \"first name unknown\": {last} has one name. It is printed as the ticket shows it.")
    return title_case(title), first, last


def read(path, logos_dir=None, inline_logos=False):
    import pdfplumber

    notes, removed, firewall = [], [], []
    with pdfplumber.open(path) as pdf:
        words = load_words(pdf)
        lines = group_lines(words)
        images = [dict(im, p=pi) for pi, page in enumerate(pdf.pages) for im in page.images]
    if not words:
        raise Refuse("The PDF has no text.")

    title = next((l for l in lines if l["p"] == 0 and l["text"] == "Ticket & receipt"), None)
    ref = next((l for l in lines if l["text"].startswith("Your booking reference:")), None)
    head = next((l for l in lines if l["p"] == 0 and l["text"].startswith("Passenger name") and "Issued by" in l["text"]), None)
    travel = next((l for l in lines if l["text"] == "Your travel information"), None)
    if not title or not ref or not head or not travel:
        raise Refuse("This is not an Emirates Ticket & receipt in the layout the built-in reader knows.")
    use(title["words"] + ref["words"] + head["words"] + travel["words"])
    for l in lines:
        if l["text"] == "All times shown are local for each city":
            use(l["words"])
    pnr = ref["text"].split(":", 1)[1].strip()
    if not re.fullmatch(r"[A-Z0-9]{5,8}", pnr):
        raise Refuse(f"The booking reference \"{pnr}\" is not a PNR.")

    # ticket number: printed at the top of every page; it must be the same number each time
    tickets = []
    for l in lines:
        m = re.match(r"^Ticket number:\s*([\d -]+?)(?:\s+Inflight entertainment)?$", l["text"])
        if m:
            tickets.append(m.group(1).strip())
            use([w for w in l["words"] if w["text"] not in ("Inflight", "entertainment")])
    if not tickets or len(set(tickets)) != 1:
        raise Refuse("The ticket number could not be read, or differs between pages.")
    for l in lines:
        if l["text"].startswith("Scan the bar code or use the ticket number") or l["text"] == "the self check-in points in the airport.":
            use(l["words"])
    removed.append("Airline check-in barcode (not reproduced; the ticket number works at self check-in)")

    # passenger name | issued by / date (the issuing agent and its office: never printed)
    issued_x = next(w["x0"] for w in head["words"] if w["text"] == "Issued")
    block = [w for l in between(lines, pos(head), pos(ref)) for w in l["words"]]
    name_w = use([w for w in block if w["x0"] < issued_x - 6])
    agent_w = use([w for w in block if w["x0"] >= issued_x - 6])
    name_text = re.sub(r"\s*/\s*", "/", text_of(name_w))
    if not name_text:
        raise Refuse("No passenger name.")
    ptitle, first, last = split_pnr_name(name_text, notes)
    agent = text_of(agent_w)
    issued = None
    dm = re.search(r"(\d{2})([A-Z]{3})(\d{4})", agent)
    if dm:
        issued = make_date(dm.group(3), dm.group(2), dm.group(1), None, "Issue date", notes).isoformat()
    am = re.search(r"\bAGT\s+(\d{6,10})", agent)
    if am:
        firewall.append(am.group(1))
    if " / " in agent:
        firewall.append(agent.split(" / ", 1)[1].strip())
    if agent:
        removed.append(f"Issuing agent and office: {agent}")

    # Emirates' notices between the booking reference and the travel information
    for l in between(lines, pos(ref), pos(travel)):
        use(l["words"])
    notes.append("Emirates' general notices on the receipt (check-in times, liquids, dangerous goods, cabin baggage rules, hazardous materials, UAE drug laws, offers) are left off; the company's own terms are printed instead.")

    # ---- directions and legs
    bands = [l for l in lines if re.match(r"^(Departing|Returning)\s*»", l["text"])]
    legs = [l for l in lines if re.match(r"^Leg \d+ of \d+ \|", l["text"])]
    if not bands or not legs:
        raise Refuse("No flights found under \"Your travel information\".")
    stops = [pos(l) for l in lines if l["text"].startswith("Coupon validity:")]
    journeys = []
    for bi, band in enumerate(bands):
        use(band["words"])
        band_end = pos(bands[bi + 1]) if bi + 1 < len(bands) else None
        mine = [l for l in legs if pos(l) > pos(band) and (band_end is None or pos(l) < band_end)]
        segs = []
        for li, leg in enumerate(mine):
            nxt = pos(mine[li + 1]) if li + 1 < len(mine) else band_end
            coupon = next((s for s in stops if s > pos(leg) and (nxt is None or s < nxt)), None)
            if coupon is None:
                raise Refuse(f"The flight details after \"{leg['text'][:12]}\" end in an unexpected way.")
            segs.append(read_leg(lines, leg, coupon, notes, images, path, logos_dir, inline_logos))
        if not segs:
            raise Refuse("A direction without flights.")
        journeys.append({"label": "Onward" if band["text"].startswith("Departing") else "Return", "pnr": None, "segments": segs})
    number_segments(journeys)
    segs = [s for j in journeys for s in j["segments"]]

    # ---- status, seats and the cabin baggage rule for the booked class
    statuses = {s.pop("_status") for s in segs}
    status = "CONFIRMED" if statuses == {"Confirmed"} else (" / ".join(sorted(x for x in statuses if x)).upper() or None)
    ptype = type_from_title(ptitle, notes)
    pax = {"title": ptitle, "first": first, "last": last, "type": ptype, "dob": None, "eticket": tickets[0], "ff": None, "passport": None, "baggage": {}}
    for s in segs:
        seat = s.pop("_seat")
        if seat:
            pax.setdefault("seats", {})[s["id"]] = seat
    cabin_rule(lines, segs, notes)

    # ---- page 2: the fare (used only when it is visible), fare calculation, notices
    fare_head = next((l for l in lines if l["text"] == "Fare information"), None)
    source_price = None
    if fare_head:
        source_price = read_fare(lines, fare_head, images, removed, notes)
    for l in lines:
        if l["p"] > 0 or pos(l) > max(stops):
            use(l["words"])

    code = segs[0]["flight"][:2]
    logo_im = next((im for im in images if im["p"] == 0 and im["x0"] < 120 and im["top"] < 100 and (im["x1"] - im["x0"]) >= 30 and (im["bottom"] - im["top"]) >= 30), None)
    logo = airline_logo(code, path, logo_im, logos_dir, inline_logos)
    if logo:
        for s in segs:
            if s["flight"].startswith(code):
                s["airline_logo"] = logo

    jtype = journey_type(journeys)
    notes.insert(0, f"Read by the built-in reader for the {NAME}.")
    notes.append(f"The receipt shows no booking date; the issue date ({issued or 'not shown'}) is printed.")
    job = {
        "type": jtype,
        "issued": issued,
        "booking_date": None,
        "air": {
            "pnr": pnr,
            "status": status,
            "international": is_international(segs),
            "passengers": [pax],
            "journeys": journeys,
            "rules": {"refundable": None, "cancellation": [], "change": []},
            "info": [],
        },
        "_report": {
            "detected_type": f"{jtype} ({NAME}, read by the built-in reader)",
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


def read_leg(lines, leg, coupon, notes, images, pdf_path, logos_dir, inline_logos):
    lm = re.match(r"^Leg \d+ of \d+ \|\s*(.+?)\s*\(([A-Z]{3})\)\s*to\s*(.+?)\s*\(([A-Z]{3})\)\s*-\s*Operated by\s+(.+?)(?:\s*\(equipment owner.*\))?$", leg["text"])
    if not lm:
        raise Refuse(f"The leg line is not in the form the built-in reader knows: {leg['text']}")
    use(leg["words"])
    from_code, to_code, operator = lm.group(2), lm.group(4), lm.group(5).strip()
    grid = between(lines, pos(leg), coupon)
    gw = [w for l in grid for w in l["words"]]
    lab = lambda t: next((w for w in gw if w["text"] == t and w["size"] < 6 and w["bold"]), None)  # noqa: E731
    flight_l, checkin_l, dep_l, seat_l, status_l, arr_l = (lab(t) for t in ("Flight", "Check-in", "Departure", "Seat", "Status", "Arrival"))
    if not all((flight_l, checkin_l, dep_l, seat_l, status_l, arr_l)):
        raise Refuse("The flight grid's labels are not where the built-in reader expects them.")
    big = [w for w in gw if w["size"] >= 12]
    if not big:
        raise Refuse("The city names of a flight are missing.")
    place_x = min(w["x0"] for w in big) - 4
    use([w for w in gw if w["size"] < 6 and w["bold"] and w["text"] in ("Flight", "Check-in", "at", "Departure", "Seat", "Status", "Arrival")])

    def cell(x_lo, x_hi, top_lo, top_hi):
        ws = [w for w in gw if not w["used"] and x_lo <= w["x0"] < x_hi and top_lo < w["top"] < top_hi and w["p"] == leg["p"]]
        return group_lines(ws)

    mid = seat_l["top"] - 1
    bottom = coupon[1] - 0.5 if coupon[0] == leg["p"] else 10_000
    upper = lambda x_lo, x_hi: cell(x_lo, x_hi, flight_l["top"] - 2, mid)  # noqa: E731
    lower = lambda x_lo, x_hi: cell(x_lo, x_hi, mid, bottom)  # noqa: E731
    c_flight = (flight_l["x0"] - 4, checkin_l["x0"] - 4)
    c_check = (checkin_l["x0"] - 4, dep_l["x0"] - 4)
    c_time = (dep_l["x0"] - 4, place_x)
    c_place = (place_x, 10_000)

    fl = upper(*c_flight)
    if not fl or not FLIGHT_RE.match(fl[0]["text"]):
        raise Refuse("The flight number is not where the built-in reader expects it.")
    flight = fl[0]["text"]
    cabin = fl[1]["text"] if len(fl) > 1 else None
    brand = fl[2]["text"] if len(fl) > 2 else None
    if len(fl) > 3:
        raise Refuse(f"Unexpected text under flight {flight}.")
    use([w for l in fl for w in l["words"]])
    seat_lines = lower(*c_flight)
    seat = " ".join(l["text"] for l in seat_lines) or None
    use([w for l in seat_lines for w in l["words"]])

    def when(cells, what):
        d = next((l for l in cells if DMY.match(l["text"])), None)
        t = next((l for l in cells if HHMM.match(l["text"])), None)
        if not d or not t:
            raise Refuse(f"The {what} date or time of {flight} could not be read.")
        use(d["words"] + t["words"])
        m = DMY.match(d["text"])
        return iso(make_date(m.group(3), m.group(2), m.group(1), None, f"{flight} {what} date", notes), t["text"])

    ck = upper(*c_check)
    check_in = None
    if ck:
        check_in = " ".join(l["text"] for l in ck)
        use([w for l in ck for w in l["words"]])
    st = lower(*c_check)
    status = " ".join(l["text"] for l in st) or None
    use([w for l in st for w in l["words"]])
    dep = when(upper(*c_time), "departure")
    arr = when(lower(*c_time), "arrival")

    def place(cells, code, word):
        city = " ".join(l["text"] for l in cells if l["words"][0]["size"] >= 12)
        if city.isupper():  # printed in capitals: only the letter case changes
            city = re.sub(r"[A-Z][A-Z'.-]*", lambda m: m.group(0).title(), city)
        ap = next((l for l in cells if l["text"].startswith(f"{word} {code},")), None)
        term = next((l for l in cells if re.match(r"^Terminal\s+\S+$", l["text"])), None)
        if not city or not ap:
            raise Refuse(f"The {word.lower()} airport of {flight} could not be read.")
        use([w for l in cells for w in l["words"]])
        return {"code": code, "city": city, "airport": ap["text"].split(",", 1)[1].strip() or None, "terminal": term["text"] if term else None}

    frm = place(upper(*c_place), from_code, "Departing")
    to = place(lower(*c_place), to_code, "Arriving")

    tail = next(l for l in lines if pos(l) == coupon)
    use(tail["words"])
    bm = re.search(r"\bBaggage\s+(.+)$", tail["text"])
    cm = re.match(r"^(Coupon validity:.+?)(?:\s+Baggage\s.+)?$", tail["text"])
    checkin_bag = bm.group(1).strip() if bm else None
    if check_in:
        notes.append(f"{flight}: the receipt says check-in at {check_in}; it is not printed (the company's terms give the reporting time).")
    if cm:
        notes.append(f"{flight}: {cm.group(1)} (not printed).")

    airline = "Emirates" if flight.startswith("EK") else operator
    seg = segment(
        airline=airline, flight=flight, operated_by=None if operator == airline else operator, **{"from": frm}, to=to,
        dep=dep, arr=arr, cabin=cabin, fare_brand=brand, baggage={"checkin": checkin_bag, "cabin": None},
    )
    notes.append(f"{flight}: the receipt prints no flight duration, so none is shown.")
    seg["_status"] = status
    seg["_seat"] = seat
    return seg


def cabin_rule(lines, segs, notes):
    """The receipt's own cabin baggage rule for the booked class ('Economy Class:' → 'One piece … 7kg')."""
    head = next((l for l in lines if l["text"] == "Emirates cabin baggage allowances"), None)
    if not head:
        return
    after = [l for l in lines if pos(l) > pos(head) and l["p"] == head["p"]]
    for s in segs:
        if not s["cabin"]:
            continue
        hi = next((i for i, l in enumerate(after) if l["text"].rstrip(":") == s["cabin"] and l["words"][0]["bold"]), None)
        if hi is None:
            continue
        body = []
        for l in after[hi + 1 :]:
            if l["words"][0]["bold"] or l["words"][0]["size"] > 8:
                break
            body.append(l["text"])
        text = " ".join(body)
        pm = re.search(r"\b(One|Two) pieces? of carry-on baggage", text)
        wm = re.search(r"maximum weight:\s*(\d+\s?kg)", text)
        if pm and wm:
            s["baggage"]["cabin"] = f"{wm.group(1)} ({pm.group(1).lower()} piece{'s' if pm.group(1) == 'Two' else ''})"
            notes.append(f"{s['flight']}: cabin baggage {s['baggage']['cabin']} is taken from the receipt's Emirates cabin baggage rule for {s['cabin']}.")


def read_fare(lines, fare_head, images, removed, notes):
    """The fare table, unless the page covers it (the issuer hid it): then it is left out."""
    table = [l for l in lines if l["p"] == fare_head["p"] and pos(l) > pos(fare_head)][:8]
    def hidden(w):
        cx, cy = (w["x0"] + w["x1"]) / 2, (w["top"] + w["bottom"]) / 2
        return any(im["p"] == w["p"] and im["x0"] <= cx <= im["x1"] and im["top"] <= cy <= im["bottom"] for im in images)

    first_rows = [w for l in table[:3] for w in l["words"]]
    covered = bool(first_rows) and sum(map(hidden, first_rows)) >= 0.8 * len(first_rows)
    for l in [fare_head] + [l for l in lines if l["p"] == fare_head["p"] and pos(l) > pos(fare_head) and l["words"][0]["size"] < 8 and l["words"][0]["top"] < 160]:
        use(l["words"])
    removed.append("Fare calculation, endorsements and form of payment (internal)")
    if covered:
        removed.append("Fare block (covered on the page by the issuer, so not read)")
        return None
    hdr = next((l for l in table if l["text"].startswith("Fare ") and "Total fare" in l["text"]), None)
    if not hdr:
        notes.append("The fare table was not read (unexpected layout); use Hide price or My own price.")
        return None
    rows = [l for l in table if pos(l) > pos(hdr)][:2]
    joined = " ".join(l["text"] for l in rows)
    money = re.findall(r"\b([A-Z]{3})(\d+(?:\.\d+)?)\b", joined)
    taxes = re.findall(r"\b([A-Z]{3})(\d+(?:\.\d+)?)\s*-\s*([A-Z0-9]{2})\b", joined)
    if len(money) < 2:
        notes.append("The fare table was not read (unexpected layout).")
        return None
    cur, fare = money[0][0], float(money[0][1])
    total = next((float(a) for c, a in money[1:] if float(a) > fare), None)
    tax_sum = round(sum(float(a) for _, a, _ in taxes), 2)
    if total is None or abs(fare + tax_sum - total) > 0.01:
        notes.append("The fare, taxes and total on the receipt do not add up; the source price is not read.")
        return None
    num = lambda v: int(v) if float(v).is_integer() else v  # noqa: E731
    return {
        "currency": cur,
        "lines": [{"label": "Fare", "amount": num(fare)}, {"label": "Taxes / Fees / Charges (" + ", ".join(t for _, _, t in taxes) + ")", "amount": num(tax_sum)}],
        "total_label": "Total fare (Incl. TFC)",
        "total": num(total),
    }
