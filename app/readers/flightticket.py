"""Built-in reader for the agency portal's "Flight Ticket (One Way)" e-ticket (written from one real
sample, 16 Dec 2026).

Layout: title "Flight Ticket (…)", "Booking ID: …, (Booked on …)", the booking agency's block, a
journey barcode, then BOOKING DETAILS: per journey a title ("Bengaluru-Paris") and a summary line,
and per flight a card (airline, flight, PNR | departure | duration | arrival), a fare row and a
traveller table (TRAVELLER | SEAT | MEAL | BAGGAGE | E-TICKET NO).

Only this layout is read; anything unexpected is refused. Nothing in the document is followed.
"""

import logging
import re

from common import (
    PAX_TYPE, Refuse, compact_duration, date_in_year_of, airline_logo, is_international, iso,
    journey_type, number_segments, segment, split_name,
)
from mmt import FLIGHT_RE, between, group_lines, load_words, parse_date, phrases, pos, text_of, use

logging.getLogger("pdfminer").setLevel(logging.ERROR)

NAME = "Flight Ticket (agency portal)"
TIME_HRS = re.compile(r"^\d{1,2}:\d{2}$")
SHORT_DATE = re.compile(r"^([A-Za-z]{3}),?\s+([A-Za-z]{3})\s+(\d{1,2})$")


def detect(text):
    # Not "BOOKING DETAILS": pdfium's text (builtin.pdf_text) does not have that heading. read() still
    # refuses anything that is not this layout.
    return bool(re.search(r"^Flight Ticket \(", text, re.M)) and "Booking ID:" in text and "E-TICKET NO" in text


def read(path, logos_dir=None, inline_logos=False):
    import pdfplumber

    notes, removed, firewall = [], [], []
    with pdfplumber.open(path) as pdf:
        words = load_words(pdf)
        lines = group_lines(words)
        images = [dict(im, p=pi) for pi, page in enumerate(pdf.pages) for im in page.images]
    if not words:
        raise Refuse("The PDF has no text.")

    title = next((l for l in lines if l["p"] == 0 and re.match(r"^Flight Ticket \((.+)\)$", l["text"])), None)
    bid = next((l for l in lines if l["text"].startswith("Booking ID:")), None)
    details = next((l for l in lines if l["text"] == "BOOKING DETAILS"), None)
    if not title or not bid or not details:
        raise Refuse("This is not a \"Flight Ticket\" in the layout the built-in reader knows.")
    use(title["words"] + details["words"])
    trip = re.match(r"^Flight Ticket \((.+)\)$", title["text"]).group(1)

    m = re.match(r"^Booking ID:\s*(\S+?),?\s*\(Booked on (.+)\)$", bid["text"])
    if not m:
        raise Refuse("The Booking ID line is not in the form the built-in reader knows.")
    use(bid["words"])
    removed.append(f"Supplier Booking ID {m.group(1)}")
    firewall.append(m.group(1))
    booked = parse_date(m.group(2), "Booking date", notes)

    # the booking agency's block, and the journey barcode with its passenger labels (never printed)
    barcode = next((l for l in lines if l["text"].startswith("Barcode(s) for your journey")), None)
    agency = between(lines, pos(bid), pos(barcode) if barcode else pos(details))
    if agency:
        for l in agency:
            use(l["words"])
            for w in l["words"]:
                t = w["text"].strip(",;")
                if "@" in t or re.fullmatch(r"\+?[\d\s()-]{8,}", t):
                    firewall.append(t)
        removed.append("Booking agency block: " + ", ".join(l["text"].strip(" ,") for l in agency))
    if barcode:
        for l in between(lines, (barcode["p"], barcode["top"] - 0.01), pos(details)):
            use(l["words"])
        removed.append(barcode["text"].replace("Barcode(s) for your journey", "Journey barcode").strip() + " (not reproduced)")

    # ---- journeys: a large bold title, then a summary line with the date
    info = next((l for l in lines if l["text"] == "IMPORTANT INFORMATION"), None)
    titles = [l for l in between(lines, pos(details), pos(info) if info else None) if l["words"][0]["size"] >= 12 and l["words"][0]["bold"]]
    if not titles:
        raise Refuse("No journey found under BOOKING DETAILS.")
    labels = {"One Way": ["Onward"], "Round Trip": ["Onward", "Return"]}.get(trip, [])
    journeys, passengers, cabin_notes = [], [], set()
    for ji, jt in enumerate(titles):
        end = pos(titles[ji + 1]) if ji + 1 < len(titles) else (pos(info) if info else None)
        section = between(lines, pos(jt), end)
        if not section:
            raise Refuse(f"The {jt['text']} journey has no flights.")
        summary = section[0]
        base = parse_date(summary["text"], f"{jt['text']} date", notes)
        if not base:
            raise Refuse(f"The date of the {jt['text']} journey could not be read.")
        use(jt["words"] + summary["words"])
        flights = [l for l in section if sum(1 for w in l["words"] if TIME_HRS.match(w["text"]) and w["size"] >= 10) >= 2]
        if not flights:
            raise Refuse(f"No flight found in the {jt['text']} journey.")
        segs = []
        for k, fl in enumerate(flights):
            city_line = next((l for l in reversed(between(section, None, pos(fl))) if l["p"] == fl["p"] and fl["top"] - l["top"] < 20), None)
            if not city_line:
                raise Refuse("The airline and city names above a flight are missing.")
            block_end = None
            if k + 1 < len(flights):
                nxt = next((l for l in reversed(between(section, None, pos(flights[k + 1]))) if l["p"] == flights[k + 1]["p"] and flights[k + 1]["top"] - l["top"] < 20), None)
                block_end = pos(nxt) if nxt else pos(flights[k + 1])
            block = [l for l in section if pos(l) >= pos(city_line) and (block_end is None or pos(l) < block_end)]
            seg = read_flight(block, city_line, fl, base, notes, images, path, logos_dir, inline_logos, cabin_notes)
            segs.append(seg)
        label = labels[ji] if ji < len(labels) else jt["text"]
        journeys.append({"label": label, "pnr": None, "segments": segs})
        if len(segs) == 1:
            sm = re.search(r"(\d+)\s*stops?|non-?stop", summary["text"], re.I)
            if sm:
                segs[0]["stops"] = int(sm.group(1)) if sm.group(1) else 0
    number_segments(journeys)

    # ---- travellers, one table per flight
    for j in journeys:
        for s in j["segments"]:
            read_travellers(s.pop("_table"), s, passengers, notes)
    for p in passengers:
        tickets = p.pop("_tickets")
        uniq = list(dict.fromkeys(t for t in tickets if t))
        p["eticket"] = uniq[0] if len(uniq) == 1 else (uniq or None)

    seg_pnr = {s["id"]: s.pop("_pnr") for j in journeys for s in j["segments"]}
    pnrs = list(dict.fromkeys(p for p in seg_pnr.values() if p))
    if len(pnrs) > 1:
        for j in journeys:
            first = seg_pnr[j["segments"][0]["id"]]
            j["pnr"] = first if first != pnrs[0] else None
        notes.append(f"The flights have different PNRs: {', '.join(pnrs)}.")
    for p in passengers:
        for t in [p["eticket"]] if isinstance(p["eticket"], str) else (p["eticket"] or []):
            if t in pnrs:
                notes.append(f"The ticket's E-TICKET NO for {p['first'] or ''} {p['last']} is {t}, the same as the PNR, not a 13-digit ticket number. It is printed as the ticket shows it.".replace("  ", " "))
    if cabin_notes:
        notes.append("The fare row also shows " + ", ".join(f'"{c}"' for c in sorted(cabin_notes)) + " (likely the fare type); it is not printed.")

    if info:
        use(info["words"])
        for l in between(lines, pos(info), None):
            if l["text"].startswith("For a convenient travel"):
                use(l["words"])
    for l in lines:
        if re.search(r"\blayover\b", l["text"]) or l["text"] == "Change of planes":
            use(l["words"])

    segs = [s for j in journeys for s in j["segments"]]
    jtype = journey_type(journeys)
    if trip == "One Way" and jtype != "AIR_ONEWAY":
        notes.append(f"The title says One Way but the ticket has {len(journeys)} journeys.")
    notes.insert(0, f"Read by the built-in reader for the {NAME} layout.")
    job = {
        "type": jtype,
        "issued": None,
        "booking_date": booked.isoformat() if booked else None,
        "air": {
            "pnr": pnrs[0] if pnrs else None,
            "status": None,
            "international": is_international(segs),
            "passengers": passengers,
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
    unused = [l["text"] for l in group_lines([w for w in words if not w["used"]])]
    return job, unused


def read_flight(block, city_line, fl, base, notes, images, pdf_path, logos_dir, inline_logos, cabin_notes):
    times = sorted([w for w in fl["words"] if TIME_HRS.match(w["text"]) and w["size"] >= 10], key=lambda w: w["x0"])
    dep_t, arr_t = times[0], times[-1]
    fw = fl["words"]
    di = fw.index(dep_t)
    ai = fw.index(arr_t)
    if di == 0:
        raise Refuse("The departure airport code is not where the built-in reader expects it.")
    dep_code = fw[di - 1]
    after_arr = [w for w in fw[ai + 1 :] if w["text"] != "hrs"]
    if not after_arr or not re.fullmatch(r"[A-Z]{3}", after_arr[0]["text"]) or not re.fullmatch(r"[A-Z]{3}", dep_code["text"]):
        raise Refuse("The airport codes of a flight could not be read.")
    arr_code = after_arr[0]
    dep_hrs = fw[di + 1] if di + 1 < len(fw) and fw[di + 1]["text"] == "hrs" else dep_t
    dur = [w for w in fw if dep_hrs["x1"] < w["x0"] < arr_t["x0"]]
    if not dur:
        raise Refuse("The flight duration is missing.")
    a_edge = dep_code["x0"] - 4
    mid_lo = min(w["x0"] for w in dur) - 3
    mid_hi = max(w["x1"] for w in dur) + 3

    # the card runs until the fare row, the line before the traveller table
    head = next((l for l in block if "TRAVELLER" in l["text"] and "E-TICKET" in l["text"]), None)
    if not head:
        raise Refuse(f"No traveller table for the flight at {dep_t['text']}.")
    before = [l for l in block if pos(l) < pos(head)]
    icons = lambda l: [im for im in images if im["p"] == l["p"] and abs(im["top"] - l["top"]) < 8 and (im["x1"] - im["x0"]) <= 20]  # noqa: E731
    fare_row = before[-1] if len(before) >= 2 and before[-1] is not fl and len(icons(before[-1])) >= 2 else None
    card = [l for l in before if l is not fare_row]

    def col(w):
        if w["x0"] < a_edge:
            return "airline"
        if w["x0"] < mid_lo:
            return "dep"
        if w["x0"] <= mid_hi:
            return "mid"
        return "arr"

    cw = [w for l in card for w in l["words"]]
    cols = {c: group_lines([w for w in cw if col(w) == c]) for c in ("airline", "dep", "mid", "arr")}

    # airline column: name, flight number, "(Operated By …)", "PNR: …"
    al = cols["airline"]
    name_l = next((l for l in al if abs(l["top"] - city_line["top"]) < 3), None)
    flight_l = next((l for l in al if abs(l["top"] - fl["top"]) < 3), None)
    if not name_l or not flight_l or not FLIGHT_RE.match(flight_l["text"]):
        raise Refuse("The airline name and flight number are not where the built-in reader expects them.")
    use(name_l["words"] + flight_l["words"])
    pnr, operated = None, []
    for l in al:
        if l in (name_l, flight_l):
            continue
        pm = re.match(r"^PNR:\s*(\S+)$", l["text"])
        if pm:
            pnr = pm.group(1)
        else:
            operated.append(l["text"])
        use(l["words"])
    op = None
    if operated:
        om = re.match(r"^\(Operated By\s+(.+)\)$", " ".join(operated), re.I)
        if not om:
            raise Refuse(f"Unexpected text under the flight number: {' '.join(operated)}")
        op = om.group(1)
    if not pnr:
        raise Refuse(f"No PNR for flight {flight_l['text']}.")

    def end(lines_, code_w, t_word, what):
        city = next((l for l in lines_ if abs(l["top"] - city_line["top"]) < 3), None)
        dl = next((l for l in lines_ if SHORT_DATE.match(l["text"])), None)
        if not city or not dl:
            raise Refuse(f"The {what} city or date of {flight_l['text']} could not be read.")
        dm = SHORT_DATE.match(dl["text"])
        d = date_in_year_of(base, dm.group(2), dm.group(3), dm.group(1), f"{flight_l['text']} {what} date", notes)
        rest = [l for l in lines_ if pos(l) > pos(dl)]
        place = " ".join(l["text"] for l in rest).strip()
        tm = re.search(r"\s*\bTerminal\s+(\S+)\s*$", place)
        terminal = tm.group(1) if tm else None
        airport = place[: tm.start()].strip() if tm else place
        use([w for l in lines_ for w in l["words"] if abs(l["top"] - fl["top"]) >= 3] + [code_w, t_word])
        return {"code": code_w["text"], "city": city["text"], "airport": airport or None, "terminal": terminal}, iso(d, t_word["text"])

    frm, dep = end(cols["dep"], dep_code, dep_t, "departure")
    to, arr = end(cols["arr"], arr_code, arr_t, "arrival")
    use([w for w in fw if w["text"] == "hrs"] + dur)

    cabin, brand = None, None
    if fare_row:
        parts = [text_of(ph) for ph in phrases(fare_row["words"], gap=20)]
        if len(parts) == 3:
            brand, cabin = parts[0], parts[2]
            cabin_notes.add(parts[1])
            use(fare_row["words"])
        else:
            notes.append(f"The fare row of {flight_l['text']} was not read: {fare_row['text']}")

    code = re.match(r"^([A-Z0-9]{2})", flight_l["text"]).group(1)
    logo_im = next((im for im in images if im["p"] == fl["p"] and im["x1"] <= a_edge + 30 and im["x1"] < flight_l["words"][0]["x0"] and abs(im["top"] - city_line["top"]) < 30 and (im["x1"] - im["x0"]) >= 15), None)
    logo = airline_logo(code, pdf_path, logo_im, logos_dir, inline_logos)
    seg = segment(
        airline=name_l["text"], flight=flight_l["text"], operated_by=op, **{"from": frm}, to=to, dep=dep, arr=arr,
        duration=compact_duration(text_of(dur)), cabin=cabin, fare_brand=brand,
    )
    if logo:
        seg["airline_logo"] = logo
    seg["_pnr"] = pnr
    seg["_table"] = [l for l in block if pos(l) >= pos(head)]
    return seg


def read_travellers(table, seg, passengers, notes):
    head = table[0]
    use(head["words"])
    starts = {w["text"]: w["x0"] for w in head["words"]}
    need = ("TRAVELLER", "SEAT", "MEAL", "BAGGAGE", "E-TICKET")
    if any(k not in starts for k in need):
        raise Refuse("The traveller table columns are not where the built-in reader expects them.")
    order = sorted((starts[k], k) for k in need)
    rows = []
    for l in table[1:]:
        if re.search(r"\blayover\b", l["text"]):
            break
        rows.append(l)
    words = [w for l in rows for w in l["words"]]

    def col(w):
        name = order[0][1]
        for x, k in order:
            if w["x0"] >= x - 6:
                name = k
        return name

    pax, cur = [], []
    for w in sorted([w for w in words if col(w) == "TRAVELLER"], key=lambda w: (w["p"], w["top"], w["x0"])):
        tag = re.match(r"^\((ADULT|CHILD|INFANT)\)$", w["text"])
        if tag:
            pax.append({"words": cur, "type": PAX_TYPE[tag.group(1)], "tag": w})
            cur = []
        else:
            cur.append(w)
    if cur:
        raise Refuse(f"A traveller without a type such as (ADULT): {text_of(cur)}")
    if not pax:
        raise Refuse(f"No travellers under flight {seg['flight']}.")
    for p in pax:
        use(p["words"] + [p["tag"]])
        ls = group_lines(p["words"])
        p["mid"] = ls[0]["mid"]
        p["page"] = ls[0]["p"]

    vals = [{k: [] for k in need[1:]} for _ in pax]
    for k in need[1:]:
        for line in group_lines([w for w in words if col(w) == k]):
            near = min(range(len(pax)), key=lambda i: abs(pax[i]["mid"] - line["mid"]) + (0 if pax[i]["page"] == line["p"] else 10_000))
            if pax[near]["page"] == line["p"] and abs(pax[near]["mid"] - line["mid"]) <= 30:
                vals[near][k].append(line["text"])
                use(line["words"])

    sid = seg["id"]
    for i, p in enumerate(pax):
        tokens = [w["text"] for w in p["words"]]
        key = " ".join(tokens).upper()
        found = next((x for x in passengers if x["_key"] == key), None)
        if not found:
            title, first, last = split_name(tokens, notes)
            found = {"_key": key, "title": title, "first": first, "last": last, "type": p["type"], "dob": None, "ff": None, "passport": None, "_tickets": [], "baggage": {}}
            passengers.append(found)
        v = {k: " ".join(x).strip() for k, x in vals[i].items()}
        clean = lambda s: None if s in ("", "-", "--", "NA", "N/A") else s  # noqa: E731
        if clean(v["SEAT"]):
            found.setdefault("seats", {})[sid] = v["SEAT"]
        if clean(v["MEAL"]):
            found.setdefault("meals", {})[sid] = v["MEAL"]
        if clean(v["BAGGAGE"]):
            found["baggage"][sid] = {"checkin": v["BAGGAGE"], "cabin": None}
            notes.append(f"Baggage for {key} on {seg['flight']} read from the traveller table as check-in baggage: {v['BAGGAGE']}.")
        found["_tickets"].append(clean(v["E-TICKET"]))
