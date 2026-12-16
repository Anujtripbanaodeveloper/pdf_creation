"""Built-in reader for Air India Express itineraries (written from one real sample, 16 Dec 2026).

Layout: "Dear <first names>," / "Your booking is <status>!" / "PNR : …", the generated and booked
times (UTC), then per flight a card ("IX 1464 Tue, Dec 15 2026 … Onward", "Operated by …", times
with the duration, dates, "NMI, Navi Mumbai", airport names), a passenger table (Name | Seat |
Add Ons), Fare Details, the booker's contact details and the airline's notices.

Only this layout is read; anything unexpected is refused. Nothing in the document is followed.
"""

import logging
import re

from common import (
    Refuse, airline_logo, compact_duration, is_international, iso, journey_type, make_date,
    number_segments, segment, split_name, type_from_title,
)
from mmt import FLIGHT_RE, between, group_lines, load_words, pos, text_of, use

logging.getLogger("pdfminer").setLevel(logging.ERROR)

NAME = "Air India Express itinerary"
US_DATE = r"([A-Za-z]{3}),\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})"
CARD = re.compile(r"^([A-Z0-9]{2}\s?\d{1,4}[A-Z]?)\s+" + US_DATE + r"(?:\s+(.+))?$")
HHMM = re.compile(r"^\d{1,2}:\d{2}$")
AMOUNT = re.compile(r"^\d{1,3}(?:,\d{2,3})*(?:\.\d+)?$")


def detect(text):
    return "Your booking is" in text and re.search(r"PNR\s*:", text) and "Fare Details" in text and ("Air India Express" in text or "airindiaexpress.com" in text)


def us_date(text, what, notes):
    m = re.search(US_DATE, text)
    if not m:
        return None
    return make_date(m.group(4), m.group(2), m.group(3), m.group(1), what, notes)


def num(text):
    v = float(text.replace(",", ""))
    return int(v) if v.is_integer() else v


def read(path, logos_dir=None, inline_logos=False):
    import pdfplumber

    notes, removed, firewall = [], [], []
    with pdfplumber.open(path) as pdf:
        words = load_words(pdf)
        lines = group_lines(words)
        images = [dict(im, p=pi) for pi, page in enumerate(pdf.pages) for im in page.images]
    if not words:
        raise Refuse("The PDF has no text.")

    dear = next((l for l in lines if l["p"] == 0 and re.match(r"^Dear .+,$", l["text"])), None)
    state = next((l for l in lines if l["p"] == 0 and re.match(r"^Your booking is \w+", l["text"])), None)
    pnr_l = next((l for l in lines if l["p"] == 0 and re.match(r"^PNR\s*:\s*[A-Z0-9]{5,8}$", l["text"])), None)
    fare_head = next((l for l in lines if l["text"] == "Fare Details"), None)
    if not state or not pnr_l or not fare_head:
        raise Refuse("This is not an Air India Express itinerary in the layout the built-in reader knows.")
    pnr = pnr_l["text"].split(":", 1)[1].strip()
    word = re.match(r"^Your booking is (\w+)", state["text"]).group(1)
    status = "CONFIRMED" if word.lower() == "confirmed" else word.upper()
    first_names = dear["text"][5:-1].strip() if dear else None
    use(state["words"] + pnr_l["words"] + (dear["words"] if dear else []))

    booked = None
    for l in lines:
        if l["p"] == 0 and "Booked on" in l["text"]:
            bm = re.search(r"Booked on\s+" + US_DATE + r",\s*(\d{1,2}:\d{2})\s*\((\w+)\)", l["text"])
            if not bm:
                raise Refuse("The booking date could not be read.")
            booked = make_date(bm.group(4), bm.group(2), bm.group(3), bm.group(1), "Booking date", notes)
            notes.append(f"Booked on {booked.isoformat()} at {bm.group(5)} {bm.group(6)}: only the date is printed.")
            use(l["words"])

    # ---- flight cards
    cards = [l for l in lines if CARD.match(l["text"]) and l["words"][0]["bold"]]
    tables = [l for l in lines if l["text"].startswith("Name") and "Seat" in l["text"] and "Add Ons" in l["text"]]
    if not cards or not tables:
        raise Refuse("No flight or passenger table found.")
    stops = sorted([pos(c) for c in cards] + [pos(t) for t in tables] + [pos(fare_head)])
    groups, segs_all = [], []
    for c in cards:
        end = min(s for s in stops if s > pos(c))
        seg, label = read_card(lines, c, end, notes, images, path, logos_dir, inline_logos)
        segs_all.append(seg)
        if groups and groups[-1]["label"] == label and not any(pos(groups[-1]["cards"][-1]) < pos(t) < pos(c) for t in tables):
            groups[-1]["segments"].append(seg)
            groups[-1]["cards"].append(c)
        else:
            groups.append({"label": label, "segments": [seg], "cards": [c]})
    journeys = [{"label": g["label"], "pnr": None, "segments": g["segments"]} for g in groups]
    number_segments(journeys)

    # ---- passengers: each table covers the flights printed above it
    passengers = []
    for ti, t in enumerate(tables):
        end = min([s for s in stops if s > pos(t)], default=None)
        covered = [s for s, c in zip(segs_all, cards) if pos(c) < pos(t) and not any(pos(c) < pos(t2) < pos(t) for t2 in tables[:ti])]
        read_table(lines, t, end, covered, passengers, first_names, notes)
    for i, l in enumerate(lines):
        if l["text"] == "Selected Fare:":
            use(l["words"])
    removed.append("Barcode under each passenger name (not reproduced)")

    # ---- fare
    source_price = read_fare(lines, fare_head, removed, notes)

    # ---- the booker's contact details (never printed) and the airline's notices
    contact = next((l for l in lines if l["text"] == "Contact Details"), None)
    if contact:
        use(contact["words"])
        block = between(lines, pos(contact), None)
        for l in block[:6]:
            if l["text"].startswith("Contact No."):
                firewall.append(l["text"].split("No.", 1)[1].strip())
                use(l["words"])
        em = next((i for i, l in enumerate(block) if l["text"].startswith("Email ID")), None)
        if em is not None:
            parts = [block[em]["text"].split("ID", 1)[1].strip()]
            use(block[em]["words"])
            for l in block[em + 1 : em + 4]:
                if l["words"][0]["x0"] >= block[em]["words"][-1]["x0"] - 2 and " " not in l["text"]:
                    parts.append(l["text"])
                    use(l["words"])
                else:
                    break
            firewall.append("".join(parts))
        removed.append("Booker's contact details (phone and email)")
    for l in lines:
        if not l["words"][0]["used"] and (l["p"] > 0 or l["text"].startswith("Itinerary generated on")):
            use(l["words"])
    notes.append("Air India Express's own notices (call centre, contact details check, meals, web check-in, travel documents, baggage, prohibited items, check-in counter times, passenger rights) are left off; the company's own terms are printed instead.")

    code = segs_all[0]["flight"][:2]
    logo_im = next((im for im in images if im["p"] == 0 and im["x0"] > 300 and im["top"] < 130 and (im["x1"] - im["x0"]) >= 60), None)
    logo = airline_logo(code, path, logo_im, logos_dir, inline_logos)
    if logo:
        for s in segs_all:
            if s["flight"].startswith(code):
                s["airline_logo"] = logo

    jtype = journey_type(journeys)
    notes.insert(0, f"Read by the built-in reader for the {NAME}.")
    job = {
        "type": jtype,
        "issued": None,
        "booking_date": booked.isoformat() if booked else None,
        "air": {
            "pnr": pnr,
            "status": status,
            "international": is_international(segs_all),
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
    if source_price:
        job["source_price"] = source_price
    unused = [l["text"] for l in group_lines([w for w in words if not w["used"]])]
    return job, unused


def read_card(lines, card, end, notes, images, pdf_path, logos_dir, inline_logos):
    m = CARD.match(card["text"])
    flight = m.group(1)
    if not FLIGHT_RE.match(flight):
        raise Refuse(f"\"{flight}\" is not a flight number.")
    day = make_date(m.group(5), m.group(3), m.group(4), m.group(2), f"{flight} date", notes)
    label = (m.group(6) or "").strip() or None
    use(card["words"])
    body = between(lines, pos(card), end)
    op_l = next((l for l in body[:2] if l["text"].startswith("Operated by ")), None)
    operator = op_l["text"][len("Operated by ") :].strip() if op_l else None
    if op_l:
        use(op_l["words"])
    times_l = next((l for l in body if sum(1 for w in l["words"] if HHMM.match(w["text"])) == 2), None)
    if not times_l:
        raise Refuse(f"The times of {flight} could not be read.")
    tw = sorted([w for w in times_l["words"] if HHMM.match(w["text"])], key=lambda w: w["x0"])
    dur = [w for w in times_l["words"] if tw[0]["x1"] < w["x0"] < tw[1]["x0"]]
    use(times_l["words"])
    dep_c, arr_c = (tw[0]["x0"] + tw[0]["x1"]) / 2, (tw[1]["x0"] + tw[1]["x1"]) / 2
    rest = [w for l in body if pos(l) > pos(times_l) for w in l["words"] if w["p"] == times_l["p"]]
    side = lambda w: "dep" if abs((w["x0"] + w["x1"]) / 2 - dep_c) <= abs((w["x0"] + w["x1"]) / 2 - arr_c) else "arr"  # noqa: E731

    def end_point(which, t_word):
        ls = group_lines([w for w in rest if side(w) == which])
        if len(ls) < 3:
            raise Refuse(f"The {which} details of {flight} are incomplete.")
        d = us_date(ls[0]["text"], f"{flight} {'departure' if which == 'dep' else 'arrival'} date", notes)
        cm = re.match(r"^([A-Z]{3}),\s*(.+)$", ls[1]["text"])
        if not d or not cm:
            raise Refuse(f"The {which} date or city of {flight} could not be read.")
        place = " ".join(l["text"] for l in ls[2:]).strip()
        tm = re.search(r"\s*,?\s*\b(T\d{1,2}[A-Z]?|Terminal\s*\S+)\s*$", place)
        terminal = tm.group(1) if tm else None
        airport = place[: tm.start()].strip(" ,") if tm else place
        use([w for l in ls for w in l["words"]])
        return {"code": cm.group(1), "city": cm.group(2).strip(), "airport": airport or None, "terminal": terminal}, iso(d, t_word["text"])

    frm, dep = end_point("dep", tw[0])
    to, arr = end_point("arr", tw[1])
    if dep[:10] != day.isoformat():
        notes.append(f"{flight}: the card's date ({day.isoformat()}) and the departure date ({dep[:10]}) differ. Check them.")
    airline = operator if operator else None
    if not airline:
        notes.append(f"{flight}: the airline's name is not printed on the card.")
    seg = segment(airline=airline, flight=flight, **{"from": frm}, to=to, dep=dep, arr=arr, duration=compact_duration(text_of(dur)))
    return seg, label


def read_table(lines, head, end, segs, passengers, first_names, notes):
    use(head["words"])
    seat_x = next(w["x0"] for w in head["words"] if w["text"] == "Seat")
    add_x = next(w["x0"] for w in head["words"] if w["text"] == "Add")
    rows = between(lines, pos(head), end)
    ws = [w for l in rows for w in l["words"]]
    names = group_lines([w for w in ws if w["x0"] < seat_x - 6 and w["bold"] and w["size"] >= 10])
    if not names:
        raise Refuse("No passenger names in the passenger table.")
    by_route = {(s["from"]["code"], s["to"]["code"]): s for s in segs}
    for ni, nl in enumerate(names):
        row_end = pos(names[ni + 1]) if ni + 1 < len(names) else end
        row = [w for w in ws if (w["p"], w["top"]) >= (nl["p"], nl["top"] - 2) and (row_end is None or (w["p"], w["top"]) < row_end)]
        use(nl["words"])
        title, first, last = split_name([w["text"] for w in nl["words"]], notes, first_names)
        same = next((x for x in passengers if x["last"] == last and x["first"] == first), None)
        pax = same or {"title": title, "first": first, "last": last, "type": type_from_title(title, notes), "dob": None, "eticket": None, "ff": None, "passport": None, "baggage": {}}
        if first_names and first == first_names:
            notes.append(f"First name {first} is taken from the greeting \"Dear {first_names},\"; last name {last}.")

        seat_w = [w for w in row if seat_x - 6 <= w["x0"] < add_x - 6]
        seat_text = text_of(seat_w)
        for sm in re.finditer(r"(\w+)\s*\(\s*([A-Z]{3})\s*-\s*([A-Z]{3})\s*\)", seat_text):
            s = by_route.get((sm.group(2), sm.group(3)))
            if s:
                pax.setdefault("seats", {})[s["id"]] = sm.group(1)
            else:
                notes.append(f"Seat {sm.group(1)} ({sm.group(2)}-{sm.group(3)}) does not match a flight; not used.")
        use(seat_w)

        add_w = [w for w in row if w["x0"] >= add_x - 30 and w["text"] not in ("Selected", "Fare:")]
        add_text = text_of(add_w)
        cab = re.search(r"(\d+\s*kg)\s+Cabin Baggage", add_text, re.I)
        chk = re.search(r"(\d+\s*kg)\s+Check-in Baggage", add_text, re.I)
        if cab or chk:
            for s in segs:
                pax["baggage"][s["id"]] = {"checkin": chk.group(1) if chk else None, "cabin": cab.group(1) if cab else None}
            if len(segs) > 1:
                notes.append(f"Baggage for {last} is applied to every flight in its table ({', '.join(s['flight'] for s in segs)}).")
        left = re.sub(r"\d+\s*kg\s+(Cabin|Check-in) Baggage", "", add_text, flags=re.I).replace("+", " ").strip()
        if left:
            notes.append(f"Add-ons for {last} not read: {left}")
        use(add_w)
        if any(w["text"] == "Selected" for w in row):
            notes.append(f"The selected fare for {last} is printed as a picture, so it is not read. Type it in Fare brand if it should show.")
        # the barcode's caption ("NMI - DEL") under the name
        for w in row:
            if w["x0"] < seat_x - 6 and not w["bold"]:
                use([w])
        if not same:
            passengers.append(pax)


def read_fare(lines, fare_head, removed, notes):
    use(fare_head["words"])
    pay = next((l for l in lines if "Mode of Payment" in l["text"]), None)
    pay_x = next((w["x0"] for w in pay["words"] if w["text"] == "Mode"), None) if pay else None
    region = [l for l in lines if pos(l) > pos(fare_head) and (l["p"] == fare_head["p"] or l["text"].startswith("Total Fare"))]
    ws = [w for l in region for w in l["words"]]
    if pay_x:
        pw = use([w for w in ws if w["x0"] >= pay_x - 6])
        removed.append("Mode of payment: " + re.sub(r"Mode of Payment\s*", "", text_of(pw)).strip())
        ws = [w for w in ws if w["x0"] < pay_x - 6]
    amounts = [w for w in ws if AMOUNT.match(w["text"]) and w["x0"] > 200]
    labels = group_lines([w for w in ws if w["x0"] < 200])
    if not amounts:
        notes.append("Fare Details were not read.")
        return None
    items = {id(a): [] for a in amounts}
    for l in labels:
        near = min(amounts, key=lambda a: (abs(a["top"] - l["top"]) if a["p"] == l["p"] else 10_000))
        if near["p"] == l["p"] and abs(near["top"] - l["top"]) <= 14:
            items[id(near)].append(l)
    rows, total, total_label, check = [], None, None, None
    for a in sorted(amounts, key=lambda a: (a["p"], a["top"])):
        label = " ".join(l["text"] for l in sorted(items[id(a)], key=lambda l: (l["p"], l["top"]))).strip()
        if not label:
            notes.append(f"Fare amount {a['text']} has no label; the fare is not read.")
            return None
        use([a] + [w for l in items[id(a)] for w in l["words"]])
        if label in ("Paid", "Total Paid"):
            total, total_label = num(a["text"]), label
        elif label == "Total Fare":
            check = num(a["text"])
        else:
            rows.append({"label": label, "amount": num(a["text"])})
    if total is None:
        total, total_label = check, "Total Fare"
    if total is None or abs(sum(r["amount"] for r in rows) - total) > 0.5:
        notes.append("The fare lines do not add up to the total; the source price is not read.")
        return None
    if check is not None and check != total:
        notes.append(f"Paid ({total}) and Total Fare ({check}) differ.")
    return {"currency": "INR", "lines": rows, "total_label": total_label, "total": total}
