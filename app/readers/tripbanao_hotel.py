"""Built-in reader for TripBanao hotel vouchers (written from one real sample, 16 Dec 2026).

Layout: "HOTEL VOUCHER" with TripBanao's logo, a reference row (BOOKING REFERENCE | TRIP ID |
ISSUED ON | STATUS), HOTEL (name, address, "Hotel phone: …"), CHECK-IN | DURATION | CHECK-OUT,
PRIMARY GUEST | GUEST CONTACT | NO. OF GUESTS, ROOM TYPE | ROOMS | INCLUSIONS, the room's
CANCELLATION TERMS, then sections of points ("At check-in", "Property rules", "Charges and
payments", "Cancellation, changes and refunds"), NEED HELP? and a footer on every page.

The booking reference and Trip ID are booking IDs (the sample's is Cleartrip's "CT_…"), so they never
print and the voucher has no hotel confirmation number. TripBanao's name, logo, help line and its
own cancellation and refund process are left off; the hotel's rules print word for word.

Only this layout is read; anything unexpected is refused. Nothing in the document is followed.
"""

import logging
import re

from common import (
    NO_SHOW, Refuse, clip, clock24, hotel, make_date, meal_code, occupancy, sort_rules, split_name,
    supplier_voice,
)
from mmt import between, group_lines, load_words, parse_date, phrases, pos, text_of, use

logging.getLogger("pdfminer").setLevel(logging.ERROR)

NAME = "TripBanao hotel voucher"
SUPPLIER = ["TripBanao", "Trip Banao", "Cleartrip"]
BULLET = "(cid:127)"
RULES = {"At check-in", "Property rules", "Charges and payments"}
PROCESS = {"Cancellation, changes and refunds": "how to cancel through TripBanao, its liability and refund times"}


def detect(text):
    return "HOTEL VOUCHER" in text and "BOOKING REFERENCE" in text and "TripBanao" in text and "CHECK-IN" in text


def columns(head, values, gap=12):
    """{header: value} for a row of small headers and the row of values under it, matched by x."""
    hs = phrases(head["words"], gap)
    vs = phrases(values["words"], gap) if values else []
    out = {}
    for h in hs:
        v = next((p for p in vs if abs(p[0]["x0"] - h[0]["x0"]) < 8), None)
        out[text_of(h)] = text_of(v) if v else None
    return out


def read(path, logos_dir=None, inline_logos=False):
    import pdfplumber

    notes, removed, firewall = [], [], ["TripBanao", "Trip Banao"]
    with pdfplumber.open(path) as pdf:
        words = load_words(pdf)
        lines = group_lines(words)
    if not words:
        raise Refuse("The PDF has no text.")
    p0 = [l for l in lines if l["p"] == 0]
    find = lambda rx, ls=p0: next((l for l in ls if re.search(rx, l["text"])), None)  # noqa: E731
    after = lambda l, ls=p0: next((x for x in ls if pos(x) > pos(l)), None)  # noqa: E731

    ref_h = find(r"^BOOKING REFERENCE\s+TRIP ID\s+ISSUED ON\s+STATUS$")
    hotel_h = find(r"^HOTEL$")
    stay_h = find(r"^CHECK-IN\s+CHECK-OUT$")
    guest_h = find(r"^PRIMARY GUEST\s+GUEST CONTACT\s+NO\. OF GUESTS$")
    room_h = find(r"^ROOM TYPE\s+ROOMS\s+INCLUSIONS$")
    if not all([ref_h, hotel_h, stay_h, guest_h, room_h]):
        raise Refuse("This is not a TripBanao hotel voucher in the layout the built-in reader knows.")

    # ---- the voucher's own header and footer, on every page
    for l in lines:
        if l["text"] in ("HOTEL VOUCHER", "Booking confirmation") or l["text"].startswith("TripBanao | Hotel Voucher"):
            use(l["words"])
    removed.append("TripBanao logo, name and page footer")

    # ---- reference row
    ref_v = after(ref_h)
    ref = columns(ref_h, ref_v)
    use(ref_h["words"] + ref_v["words"])
    for k in ("BOOKING REFERENCE", "TRIP ID"):
        if ref.get(k):
            firewall.append(ref[k])
    removed.append(f"Booking reference {ref.get('BOOKING REFERENCE') or '—'} and Trip ID {ref.get('TRIP ID') or '—'} (supplier booking IDs)")
    notes.append(
        "The voucher has no hotel confirmation number: its booking reference and Trip ID are the supplier's booking IDs and are kept off the copy. "
        "Type the hotel's confirmation number under Confirmation no. if you have it."
    )
    issued = parse_date(ref.get("ISSUED ON") or "", "Issue date", notes)
    word = (ref.get("STATUS") or "").strip()
    status = "CONFIRMED" if word.lower() == "confirmed" else (word.upper() or None)

    # ---- hotel: name, address lines, "Hotel phone: …"
    name_l = after(hotel_h)
    phone_l = find(r"^Hotel phone:")
    if not name_l or not name_l["words"][0]["bold"] or not phone_l:
        raise Refuse("The hotel's name or phone could not be found.")
    addr_ls = between(p0, pos(name_l), pos(phone_l))
    use(hotel_h["words"] + name_l["words"] + phone_l["words"] + [w for l in addr_ls for w in l["words"]])
    name = name_l["text"].strip()
    address = " ".join(l["text"] for l in addr_ls).strip() or None
    phone = phone_l["text"].split(":", 1)[1].strip() or None

    # ---- stay: CHECK-IN | DURATION | CHECK-OUT, the dates, then the weekday and time
    block = between(p0, pos(stay_h), pos(guest_h))
    use(stay_h["words"] + [w for l in block for w in l["words"]])
    cx = {w["text"]: w["x0"] for w in stay_h["words"]}
    cols = {"CHECK-IN": [], "CHECK-OUT": [], "DURATION": []}
    for l in block:
        for ph in phrases(l["words"]):
            t = text_of(ph)
            if t == "DURATION":
                continue
            x = ph[0]["x0"]
            key = "CHECK-IN" if abs(x - cx["CHECK-IN"]) < 8 else "CHECK-OUT" if abs(x - cx["CHECK-OUT"]) < 8 else "DURATION"
            cols[key].append(t)
    ends = []
    for which in ("CHECK-IN", "CHECK-OUT"):
        vals = cols[which]
        dm = re.fullmatch(r"(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})", vals[0]) if vals else None
        tm = re.fullmatch(r"([A-Za-z]+),\s*(.+)", vals[1]) if len(vals) == 2 else None
        if not dm or not tm:
            raise Refuse(f"The {which.lower()} date and time could not be read.")
        d = make_date(dm.group(3), dm.group(2), dm.group(1), tm.group(1), f"{which.title()} date", notes)
        t = clock24(tm.group(2))
        if not t:
            notes.append(f"{which.title()} time \"{tm.group(2)}\" was not read.")
        ends.append({"date": d.isoformat(), "time": t})
    nm = re.fullmatch(r"(\d+)\s+nights?", " ".join(cols["DURATION"]))
    nights = int(nm.group(1)) if nm else None

    # ---- guest and room
    guest_v, room_v = after(guest_h), after(room_h)
    g = columns(guest_h, guest_v)
    r = columns(room_h, room_v)
    use(guest_h["words"] + guest_v["words"] + room_h["words"] + room_v["words"])
    occ = occupancy(g.get("NO. OF GUESTS"))
    if not g.get("PRIMARY GUEST") or not occ or not r.get("ROOM TYPE"):
        raise Refuse("The guest or room could not be read.")
    if not re.fullmatch(r"1\s+room", r.get("ROOMS") or ""):
        raise Refuse(f"The voucher books \"{r.get('ROOMS')}\"; the built-in reader knows only one room.")
    title, first, last = split_name(g["PRIMARY GUEST"].split(), notes)
    room = {"type": r["ROOM TYPE"], "bed": None, "meal_plan": None, "meal_words": None, "adults": occ[0], "children_ages": [], "guests": [{"title": title, "first": first, "last": last, "lead": True}]}
    if occ[1]:
        room["children"] = occ[1]
        notes.append(f"{occ[1]} child(ren); the voucher gives no ages.")
    if occ[0] + occ[1] > 1:
        notes.append("The voucher names only the primary guest. Add the other guests' names if they should show.")
    if g.get("GUEST CONTACT"):
        notes.append(f"The guest's contact number ({g['GUEST CONTACT']}) is not printed on the copy.")
    inclusions = []
    inc = r.get("INCLUSIONS")
    if inc:
        code = meal_code(inc)
        if code:
            room["meal_plan"], room["meal_words"] = code, inc
        else:
            inclusions = [inc]
            notes.append(f"Inclusions \"{inc}\" do not name a meal plan; the meal plan is left blank.")

    h = hotel(status=status, name=name, address=address, phone=phone, checkin=ends[0], checkout=ends[1], nights=nights, rooms=[room], inclusions=inclusions)
    notes.append("The voucher does not say whether the stay is prepaid; Payment is left blank.")

    # ---- the room's cancellation terms: bold lines under the heading, up to the first section
    sections = [l for l in lines if l["words"][0]["bold"] and l["words"][0]["size"] >= 10.5 and l["words"][0]["x0"] < 50 and all(w["bold"] for w in l["words"])]
    cterm = find(r"^CANCELLATION TERMS")
    room_rule = []
    if cterm:
        stop = min([pos(s) for s in sections if pos(s) > pos(cterm)], default=None)
        body = between(lines, pos(cterm), stop)
        use(cterm["words"] + [w for l in body for w in l["words"]])
        text = re.sub(r"\s+", " ", " ".join(l["text"] for l in body)).strip()
        if text:
            room_rule.append(text)

    # ---- sections of points
    pol = h["policies"]
    no_show = []
    help_l = find(r"^NEED HELP\?$", lines)
    for i, hd in enumerate(sections):
        nxt = sections[i + 1] if i + 1 < len(sections) else None
        end = min([pos(x) for x in (nxt, help_l) if x and pos(x) > pos(hd)], default=None)
        body = [l for l in between(lines, pos(hd), end) if not l["words"][0]["used"]]
        items = []
        for l in body:
            if l["words"][0]["text"] == BULLET:
                items.append(text_of(l["words"][1:]))
            elif items:
                items[-1] += " " + l["text"]
            else:
                items = None
                break
        if items is None:
            continue  # not points: left in "unused"
        items = [re.sub(r"\s+", " ", t).strip() for t in items]
        title = hd["text"]
        if title in RULES:
            keep = [t for t in items if not supplier_voice(t, SUPPLIER)]
            sort_rules(keep, pol)
            for t in items:
                if t not in keep:
                    removed.append(f"{title}: \"{clip(t)}\" (TripBanao's own text)")
        elif title in PROCESS:
            keep = [t for t in items if NO_SHOW.search(t) and not supplier_voice(t, SUPPLIER)]
            no_show.extend(keep)
            if len(items) > len(keep):
                n = len(items) - len(keep)
                removed.append(f"{title}: {n} point{'s' if n > 1 else ''} of TripBanao's own process ({PROCESS[title]}). The company's hotel terms print instead.")
        else:
            continue
        use(hd["words"] + [w for l in body for w in l["words"]])
    pol["cancellation"].extend(room_rule + no_show)
    if not pol["cancellation"]:
        notes.append("No cancellation rule for the room was found.")

    # ---- NEED HELP? (TripBanao's help line) and the closing line
    if help_l:
        for l in between(lines, (help_l["p"], help_l["top"] - 0.01), None):
            if l["words"][0]["used"]:
                continue
            t = l["text"]
            if t == "NEED HELP?" or supplier_voice(t, SUPPLIER):
                use(l["words"])
            elif phone and phone in t and name in t:
                use(l["words"])  # "At the property, you may reach <hotel> on <phone>": the hotel's phone, printed already
        removed.append("NEED HELP? (TripBanao's help line) and its closing thank-you line")

    if status != "CONFIRMED":
        notes.append(f"The voucher's status is {word or 'not stated'}.")
    notes.insert(0, f"Read by the built-in reader for the {NAME}.")
    job = {
        "type": "HOTEL",
        "issued": issued.isoformat() if issued else None,
        "booking_date": None,
        "hotels": [h],
        "_report": {"detected_type": f"HOTEL ({NAME}, read by the built-in reader)", "removed": removed, "ocr_doubts": [], "notes": notes},
        "_firewall": list(dict.fromkeys(f for f in firewall if f)),
    }
    unused = [l["text"] for l in group_lines([w for w in words if not w["used"]])]
    return job, unused
