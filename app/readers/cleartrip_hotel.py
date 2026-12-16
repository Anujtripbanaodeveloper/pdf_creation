"""Built-in reader for Cleartrip hotel vouchers (written from one real sample, 16 Dec 2026).

Layout: page 1 has the hotel's name and address, "Voucher Number: CT_… (Issued on …) Cleartrip
Trip ID: …", CHECK-IN and CHECK-OUT (dates without a year, weekday and hour, nights between them),
a room table (Room type | Rooms | No. of guests), a guest table (Guest name | Contact details),
Inclusions, and boxes for Cleartrip support and the hotel. Page 2 has the policies: headings, each
followed by points marked with a dot.

The voucher number and the Trip ID are Cleartrip's booking IDs, so they never print: the voucher
has no hotel confirmation number. Cleartrip's own cancellation process, refund times and anything
that names Cleartrip or speaks as it ("we", "our") are left off; the room's cancellation rule, the
no-show rule and the hotel's rules print word for word.

Only this layout is read; anything unexpected is refused. Nothing in the document is followed.
"""

import logging
import re

from common import (
    MONTHS, NO_SHOW, Refuse, clip, clock24, date_in_year_of, hotel, meal_code, occupancy, sort_rules,
    split_name, supplier_voice,
)
from mmt import between, group_lines, load_words, parse_date, phrases, pos, text_of, use

logging.getLogger("pdfminer").setLevel(logging.ERROR)

NAME = "Cleartrip hotel voucher"
SUPPLIER = ["Cleartrip"]
VOUCHER = re.compile(r"^Voucher Number:\s*(\S+)\s+\(Issued on (.+?)\)\s+Cleartrip Trip ID:\s*(\S+)$")
# Headings of page 2: rules print (less anything that names or speaks as Cleartrip); the process
# sections print only their no-show rule; "Specific Rules For <room>" is the room's cancellation rule.
RULES = {"Hotel Booking Policy", "Guest Profile", "Property Restrictions", "Food & Beverages Policy", "Custom Policy"}
PROCESS = {"Cancellation Policy": "how to cancel through Cleartrip, and its liability", "Modifications & Refunds": "Cleartrip's refund times"}


def detect(text):
    return "Voucher Number:" in text and "Cleartrip Trip ID" in text and "CHECK-IN" in text and "Room type" in text


def short_date(text):
    """'DEC 17' or '19 DEC' -> (month, day)."""
    m = re.fullmatch(r"([A-Za-z]{3})\s+(\d{1,2})|(\d{1,2})\s+([A-Za-z]{3})", text.strip())
    if not m:
        return None
    mon, day = (m.group(1), m.group(2)) if m.group(1) else (m.group(4), m.group(3))
    return (mon, day) if mon[:3].upper() in MONTHS else None


def read(path, logos_dir=None, inline_logos=False):
    import pdfplumber

    notes, removed, firewall = [], [], []
    with pdfplumber.open(path) as pdf:
        words = load_words(pdf)
        lines = group_lines(words)
        dots = [
            {"p": pi, "x1": c["x1"], "mid": (c["top"] + c["bottom"]) / 2}
            for pi, page in enumerate(pdf.pages)
            for c in page.curves
            if c["x1"] - c["x0"] < 4 and c["bottom"] - c["top"] < 4
        ]
    if not words:
        raise Refuse("The PDF has no text.")
    p0 = [l for l in lines if l["p"] == 0]
    find = lambda rx, ls=p0: next((l for l in ls if re.search(rx, l["text"])), None)  # noqa: E731

    vline = find(r"^Voucher Number:")
    head_dates = find(r"^CHECK-IN\s+CHECK-OUT$")
    room_head = find(r"^Room type\s+Rooms\s+No\. of guests$")
    guest_head = find(r"^Guest name\s+Contact details$")
    if not vline or not head_dates or not room_head or not guest_head:
        raise Refuse("This is not a Cleartrip hotel voucher in the layout the built-in reader knows.")
    vm = VOUCHER.match(vline["text"])
    if not vm:
        raise Refuse("The Voucher Number line is not in the form the built-in reader knows.")
    use(vline["words"])
    firewall += [vm.group(1), vm.group(3)]
    removed.append(f"Cleartrip voucher number {vm.group(1)} and Cleartrip Trip ID {vm.group(3)} (supplier booking IDs)")
    issued = parse_date(vm.group(2), "Issue date", notes)
    if not issued:
        raise Refuse("The issue date could not be read, so the year of the stay is unknown.")
    notes.append(
        "The voucher has no hotel confirmation number: its voucher number is Cleartrip's booking ID and is kept off the copy. "
        "Type the hotel's confirmation number under Confirmation no. if you have it."
    )

    # ---- the hotel: its name (large, bold) and the address under it
    top = between(p0, None, pos(vline))
    name_l = next((l for l in top if l["words"][0]["bold"] and l["words"][0]["size"] >= 12), None)
    if not name_l:
        raise Refuse("The hotel's name could not be found.")
    addr_ls = [l for l in top if pos(l) > pos(name_l)]
    use(name_l["words"] + [w for l in addr_ls for w in l["words"]])
    name = name_l["text"].strip()
    address = " ".join(l["text"] for l in addr_ls).strip()
    junk = re.search(r"\s*\bCompare prices\b.*$", address)
    if junk:
        notes.append(f"The address ends with \"{junk.group(0).strip()}\" (a link on Cleartrip's page); it is left off.")
        address = address[: junk.start()].strip(" ,")

    # ---- check-in and check-out: dates on one line, weekday and hour (and the nights) on the next
    stay = between(p0, pos(head_dates), pos(room_head))
    if len(stay) != 2:
        raise Refuse("The check-in and check-out block is not in the form the built-in reader knows.")
    date_ph = [text_of(p) for p in phrases(stay[0]["words"])]
    rest = [text_of(p) for p in phrases(stay[1]["words"])]
    nights_t = [t for t in rest if re.fullmatch(r"\d+\s+nights?", t)]
    day_ph = [t for t in rest if t not in nights_t]
    if len(date_ph) != 2 or len(day_ph) != 2 or len(nights_t) > 1:
        raise Refuse("The check-in and check-out dates could not be read.")
    use(head_dates["words"] + stay[0]["words"] + stay[1]["words"])
    ends = []
    base = issued
    for which, dt, dh in zip(("Check-in", "Check-out"), date_ph, day_ph):
        md = short_date(dt)
        hm = re.fullmatch(r"([A-Za-z]{3}),\s*(.+)", dh)
        if not md or not hm:
            raise Refuse(f"{which}: \"{dt}\" / \"{dh}\" is not a date and a time the built-in reader knows.")
        d = date_in_year_of(base, md[0], md[1], hm.group(1), f"{which} date", notes)
        t = clock24(hm.group(2))
        if not t:
            notes.append(f"{which} time \"{hm.group(2)}\" was not read.")
        ends.append({"date": d.isoformat(), "time": t})
        base = d
    notes.append(f"The voucher prints the stay without a year; {ends[0]['date'][:4]} is taken from the issue date ({issued.isoformat()}).")
    nights = int(nights_t[0].split()[0]) if nights_t else None

    # ---- rooms: Room type | Rooms | No. of guests
    rooms_x = next(w["x0"] for w in room_head["words"] if w["text"] == "Rooms")
    guests_x = next(w["x0"] for w in room_head["words"] if w["text"] == "No.")
    use(room_head["words"])
    rooms = []
    for l in between(p0, pos(room_head), pos(guest_head)):
        rtype = text_of([w for w in l["words"] if w["x0"] < rooms_x - 6])
        rno = text_of([w for w in l["words"] if rooms_x - 6 <= w["x0"] < guests_x - 6])
        occ_t = text_of([w for w in l["words"] if w["x0"] >= guests_x - 6])
        if not re.fullmatch(r"Room\s*\d+", rno):
            raise Refuse(f"The room line \"{l['text']}\" is not in the form the built-in reader knows.")
        occ = occupancy(occ_t)
        if not rtype or not occ:
            raise Refuse(f"The room line \"{l['text']}\" could not be read.")
        use(l["words"])
        room = {"type": rtype, "bed": None, "meal_plan": None, "meal_words": None, "adults": occ[0], "children_ages": [], "guests": []}
        if occ[1]:
            room["children"] = occ[1]
            notes.append(f"{rno}: {occ[1]} child(ren); the voucher gives no ages.")
        rooms.append(room)
    if not rooms:
        raise Refuse("No room found.")

    # ---- guests: Guest name (Primary guest) | Contact details
    contact_x = next(w["x0"] for w in guest_head["words"] if w["text"] == "Contact")
    inc_head = find(r"^Inclusions$")
    use(guest_head["words"])
    contacts = []
    for l in between(p0, pos(guest_head), pos(inc_head) if inc_head else None):
        if any(w["text"] == "support" for w in l["words"]):
            break
        name_t = text_of([w for w in l["words"] if w["x0"] < contact_x - 6])
        contact = text_of([w for w in l["words"] if w["x0"] >= contact_x - 6])
        lead = "(Primary guest)" in name_t
        tokens = name_t.replace("(Primary guest)", "").split()
        if not tokens:
            raise Refuse(f"The guest line \"{l['text']}\" could not be read.")
        title, first, last = split_name(tokens, notes)
        rooms[0]["guests"].append({"title": title, "first": first, "last": last, "lead": lead})
        if contact:
            contacts.append(contact)
        use(l["words"])
    if not rooms[0]["guests"]:
        raise Refuse("No guest found.")
    if len(rooms) > 1:
        notes.append("The voucher does not say which guest stays in which room; all guests are listed under the first room.")
    if contacts:
        notes.append(f"The guest's contact number ({', '.join(contacts)}) is not printed on the copy.")

    # ---- inclusions: the meal plan goes to the room, anything else to the hotel's inclusions
    inclusions = []
    support = find(r"\bsupport\b")
    if inc_head:
        use(inc_head["words"])
        for l in between(p0, pos(inc_head), pos(support) if support else None):
            use(l["words"])
            code = meal_code(l["text"])
            if code and rooms[0]["meal_words"] is None:
                for r in rooms:
                    r["meal_plan"], r["meal_words"] = code, l["text"]
            else:
                inclusions.append(l["text"])

    # ---- the boxes at the foot of page 1: Cleartrip support (never printed) and the hotel's phone
    phone = None
    if support:
        values = next((l for l in p0 if pos(l) > pos(support)), None)
        heads = phrases(support["words"], gap=8)
        vals = phrases(values["words"], gap=8) if values else []
        use(support["words"] + (values["words"] if values else []))
        for hd in heads:
            v = next((text_of(p) for p in vals if abs(p[0]["x0"] - hd[0]["x0"]) < 6), None)
            if "Cleartrip" in text_of(hd):
                if v:
                    firewall.append(v)
                    firewall.extend(re.findall(r"[A-Za-z0-9.-]+\.(?:com|in)\b", v))
                    digits = re.sub(r"\D", "", v)
                    if len(digits) >= 10:
                        firewall.append(digits[-10:])
                        firewall.append(f"{digits[-10:-6]} {digits[-6:-3]} {digits[-3:]}")
            elif text_of(hd) == name and v:
                phone = v
        removed.append("Cleartrip support box (helpline and web address)")
    removed.append("Cleartrip logo")

    h = hotel(name=name, address=address or None, phone=phone, checkin=ends[0], checkout=ends[1], nights=nights, rooms=rooms, inclusions=inclusions)
    notes.append("The voucher does not say whether the stay is prepaid; Payment is left blank.")

    # ---- page 2: the policies
    read_policies([l for l in lines if l["p"] > 0], dots, h, rooms, removed, notes)
    if not h["policies"]["cancellation"]:
        notes.append("No cancellation rule for the room was found.")
    h["status"] = None
    notes.append("The voucher shows no booking status. Set Status to CONFIRMED if the booking is confirmed; until then the copy carries a NOT CONFIRMED watermark.")

    notes.insert(0, f"Read by the built-in reader for the {NAME}.")
    job = {
        "type": "HOTEL",
        "issued": issued.isoformat(),
        "booking_date": None,
        "hotels": [h],
        "_report": {"detected_type": f"HOTEL ({NAME}, read by the built-in reader)", "removed": removed, "ocr_doubts": [], "notes": notes},
        "_firewall": list(dict.fromkeys(f for f in firewall if f)),
    }
    unused = [l["text"] for l in group_lines([w for w in words if not w["used"]])]
    return job, unused


def read_policies(lines, dots, h, rooms, removed, notes):
    """Headings (bold, at the left margin) and their points (a dot before each one)."""
    pol = h["policies"]
    room_rule, no_show = [], []
    heads = [l for l in lines if all(w["bold"] for w in l["words"]) and l["words"][0]["x0"] < 60 and not has_dot(l, dots)]
    for i, hd in enumerate(heads):
        end = pos(heads[i + 1]) if i + 1 < len(heads) else None
        body = between(lines, pos(hd), end)
        title = hd["text"].strip()
        items = points(body, dots)
        if title in RULES:
            keep = [t for t in items if not supplier_voice(t, SUPPLIER)]
            gone = [t for t in items if t not in keep]
            sort_rules(keep, pol)
            for t in gone:
                removed.append(f"{title}: \"{clip(t)}\" (Cleartrip's own text)")
        elif title in PROCESS:
            keep = [t for t in items if NO_SHOW.search(t) and not supplier_voice(t, SUPPLIER)]
            no_show.extend(keep)
            if len(items) > len(keep):
                n = len(items) - len(keep)
                removed.append(f"{title}: {n} point{'s' if n > 1 else ''} of Cleartrip's own process ({PROCESS[title]}). The company's hotel terms print instead.")
        elif title.startswith("Specific Rules For "):
            room = title[len("Specific Rules For ") :].strip()
            if room not in {r["type"] for r in rooms}:
                notes.append(f"The cancellation rule is for \"{room}\", which is not the room type on page 1. Check it.")
            room_rule.extend(items)
        else:
            continue  # an unknown section: left in "unused" for the person checking the copy
        use(hd["words"] + [w for l in body for w in l["words"]])
    pol["cancellation"].extend(room_rule + no_show)


def has_dot(line, dots):
    return any(d["p"] == line["p"] and d["x1"] <= line["words"][0]["x0"] and abs(d["mid"] - line["mid"]) < 3 for d in dots)


def points(body, dots):
    """The points of one section: a dot starts a point, other lines continue it. Without dots, the
    section is one paragraph."""
    items = []
    for l in body:
        if has_dot(l, dots) or not items:
            items.append(l["text"])
        else:
            items[-1] += " " + l["text"]
    return [re.sub(r"\s+", " ", t).strip() for t in items if t.strip()]
