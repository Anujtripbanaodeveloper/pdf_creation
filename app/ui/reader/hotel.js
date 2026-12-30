// Hotel vouchers: the hotel, the stay, its confirmation numbers, the guests, and the rules as printed.
// The rooms are rooms.js's part.
import { isPayReminder } from '../check.js';
import { blank, cellText, columnOf, confAt, findValue, findValues, inColumn, labelled, linesOf, paragraphs, squash, tablesIn, uniq } from './layout.js';
import { BULLET, alikeAsOne, everybody, given, inEachRoom, itemsOf, kindOf, mealOf, newRoom, peopleInAll, readRooms, total } from './rooms.js';
import { HARD, LOW, addDays, amountIn, datesIn, isoOf, nameKey, namesIn, timesIn, weekdayFits, withYear } from './values.js';

const NAME_LABEL = /^(?:your\s+)?(?:hotel|property|accommodation)(?:\s+name)?\s*:?(?=$|\s*:)/i;
const HOTEL_WORD = /\b(?:hotels?|resorts?|inn|suites?|palace|residency|villas?|lodge|homestay|retreat|hilton|marriott|hyatt|taj|oberoi|itc|radisson|sheraton|novotel|ibis|lemon\s+tree|treebo|fabhotel|fairmont|four\s+points|courtyard|crowne|westin|meridien|ritz|leela|trident|vivanta|ginger|sarovar|fortune|regency|plaza|haveli|camp|cottages?|guest\s*house|hostel|apartments?)\b/i;
const NOT_HOTEL = /\b(?:voucher|booking|confirm(?:ed|ation)|e-?ticket|invoice|receipt|itinerary|details?|policy|policies|information|amenities|facilities|check[\s-]*(?:in|out)|guests?|rooms?|inclusions?|payment|cancellation|important|summary|address|contact|phone|email|dear|thank|support|department|issued?|stay)\b|^(?:at|in|from|to|about|your|our)\s+(?:the\s+)?(?:hotel|property|resort)\b/i;
const PHONE = /(?:\(?\+\d{1,3}\)?[\s-]?)?\d[\d\s-]{6,}\d/;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

// ---------------------------------------------------------------- the stay

/**
 * Check-in or check-out: the date by its label, and the time printed with it ("09:00 AM - 12:00 PM": out by 12:00).
 * "20 Dec" beside "23 Dec" is no 2023: a date stands in one cell, or in one that goes on to the next line.
 */
function stamp(rows, label, ref, leaving) {
  const dayIn = ({ text, parts }) => withYear(parts.map((t) => datesIn(t)[0]).find(Boolean) ?? datesIn(text)[0], ref);
  // "20 Dec", and under it "Sunday, 20 Dec 2026": the year is printed.
  const inFull = (day, at) => rows.slice(at, at + 8).filter((r) => r.p === rows[at].p).flatMap((r) => r.cells).flatMap((c) => datesIn(c.t)).find((o) => o.y && o.d === day.d && o.m === day.m);
  for (const place of labelled(rows, label)) {
    const dated = place.texts.map((t) => ({ ...t, day: dayIn(t) })).filter((t) => t.day);
    if (!dated.length) continue;
    const timeOf = (t) => {
      const text = t.text.replace(/\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/, ' ');
      const [from, to] = timesIn(text);
      const range = to && /^\s*(?:-|to|till|until)\s*$/i.test(text.slice(from.index + from.length, to.index));
      return (leaving && range ? to : from)?.hm;
    };
    const withTime = dated.find(timeOf);
    const [{ day: first, conf }] = dated;
    const day = (first.yearAdded && inFull(first, place.row)) || first;
    return { date: isoOf(day), time: withTime ? timeOf(withTime) : null, day, sure: conf >= LOW && weekdayFits(day), row: place.row };
  }
  return null;
}

// ---------------------------------------------------------------- the hotel

const starsIn = (t) => [...t.matchAll(/[★⭐]/g)].length || null;
const unstarred = (t) => squash(t.replace(/[★☆⭐]/g, ' '));
const middle = (c) => (c.x0 + c.x1) / 2;

/** The hotel's name: by its label, else the largest text on that page that reads like a hotel. { t, first, k, cell }: its rows, and its last line's cell. */
function findName(rows, isSupplier, page) {
  const fits = (t) => t.length >= 4 && t.length <= 80 && /[A-Za-z]{3}/.test(t) && !NOT_HOTEL.test(t) && !isSupplier(t) && !/@|https?:|www\.|\d{4,}|[.!?]$/.test(t) && !datesIn(t).length && !namesIn(t).length;
  const top = rows.findIndex((r) => r.p === page);
  const cells = rows.flatMap((r, k) => (r.p === page && k < top + 60 ? r.cells.map((cell) => ({ t: unstarred(cell.t), k, cell })) : []));
  // "Four Points … Road" / "Hotel": the second line of a name is no label. A label is not larger than its value.
  const named = findValues(rows, NAME_LABEL, (t) => (fits(unstarred(t)) ? unstarred(t) : null))
    .map((v) => ({ ...v, at: cells.find((c) => c.k === v.row && c.t === v.value) }))
    .find((v) => !v.at || v.label.h <= 1.2 * v.at.cell.h);
  if (named && !named.at) return { t: named.value, first: named.row, k: named.row, cell: null };
  let best = named?.at;
  if (!best) {
    const tallest = Math.max(1, ...cells.map((c) => c.cell.h));
    const score = (c) => (2 * c.cell.h) / tallest + (HOTEL_WORD.test(c.t) ? 2 : 0) - (c.k - top) / 60 + (addressUnder(rows, c, isSupplier) ? 1 : 0);
    best = cells.filter((c) => fits(c.t)).sort((a, b) => score(b) - score(a))[0];
    if (!best || (!HOTEL_WORD.test(best.t) && !addressUnder(rows, best, isSupplier))) return null;
  }
  // A long name in large type takes two lines or three: "Fairmont Udaipur" / "Palace".
  const lines = [best];
  const bodyText = [...rows].map((r) => r.h).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
  const same = rows[best.k].ocr ? 0.3 : 0.12;
  const nextTo = ({ k, cell }, step) => {
    // A stamp beside the name, or a picture's stray marks, make rows of their own between its lines.
    for (let j = k + step; Math.abs(j - k) <= 6 && rows[j]?.p === rows[k].p; j += step) {
      const gap = (c) => (step > 0 ? c.y0 - cell.y1 : cell.y0 - c.y1);
      const c = rows[j].cells.find((o) => Math.abs(o.h - cell.h) < same * cell.h && gap(o) < 0.6 * cell.h && (Math.abs(o.x0 - cell.x0) < 0.3 * cell.h || Math.abs(middle(o) - middle(cell)) < 0.4 * cell.h));
      if (c) return fits(unstarred(c.t)) ? { t: unstarred(c.t), k: j, cell: c } : null;
    }
    return null;
  };
  if (best.cell.h > 1.4 * bodyText) {
    for (let more = nextTo(best, 1); more && lines.length < 3; more = nextTo(more, 1)) lines.push(more);
    for (let more = nextTo(best, -1); more && lines.length < 3; more = nextTo(more, -1)) lines.unshift(more);
  }
  const { k, cell } = lines.at(-1);
  return { t: lines.map((l) => l.t).join(' '), first: lines[0].k, k, cell };
}

/** Its stars: beside the name, or in a line of their own right under it. */
function starsOf(rows, name) {
  if (!name) return null;
  const last = rows[name.k];
  for (let k = name.first; k < name.k + 4 && rows[k]?.p === last.p; k += 1) {
    if (k > name.k && rows[k].y0 - last.y1 > 2 * last.h) break;
    const n = rows[k].cells.filter((c) => k <= name.k || /^[\s★☆⭐]+$/.test(c.t)).map((c) => starsIn(c.t)).find(Boolean);
    if (n) return n;
  }
  return null;
}

/** The address: the first line under the name with commas in it, and the lines it wraps to. */
function addressUnder(rows, { k, cell }, isSupplier) {
  const isAddress = (t) => /,/.test(t) && /[A-Za-z]{3}/.test(t) && t.length > 12 && !EMAIL.test(t) && !datesIn(t).length && !isSupplier(t) && !/\s\|\s|\b(?:check|guests?|adults?|rooms?|nights?|booking|tel|phone)\b/i.test(t);
  const under = (c, o, far) => Math.abs(c.x0 - o.x0) < far || Math.abs(middle(c) - middle(o)) < 0.5 * o.h;
  const near = (r, max) => r && r.p === rows[k].p && r.y0 - cell.y1 < max * Math.max(r.h, 1) ? r.cells.find((c) => under(c, cell, 2.5 * cell.h)) : null;
  // A photo beside the text gives a picture stray rows, so there it looks a little further down.
  for (let i = k + 1; i <= k + (rows[k].ocr ? 14 : 4); i += 1) {
    const line = near(rows[i], 10);
    if (!line || !isAddress(line.t)) continue;
    const out = [line.t];
    let bottom = line.y1;
    for (let j = i + 1; j <= i + 3; j += 1) {
      const more = rows[j]?.cells.find((c) => under(c, line, 0.5 * line.h));
      if (!more) continue;
      if (more.y0 - bottom > 0.6 * line.h || PHONE.test(more.t) || EMAIL.test(more.t) || !(/,$/.test(out.at(-1)) || isAddress(more.t))) break;
      out.push(more.t);
      bottom = more.y1;
    }
    return squash(out.join(' ')).replace(/\s*Compare prices.*$/i, '').replace(/(?:\s*,)+/g, ',');
  }
  return null;
}

/** The phone numbers in a text that starts with one: two at most, and none twice ("+91832…, 0832…"). */
function phoneIn(text, codes) {
  const rest = text.replace(/^(?:hotel\s+)?(?:tel(?:ephone)?|phone|ph|mob(?:ile)?)\b[\s.:]*(?:no\.?\s*:?)?/i, '');
  if (!(PHONE.exec(rest)?.index < 5) || /,.*[a-z]/i.test(rest.replace(EMAIL, ''))) return null;
  const digits = (p) => p.replace(/\D/g, '');
  const all = [...rest.matchAll(new RegExp(PHONE, 'g'))].map((m) => m[0].trim()).filter((p) => !codes.includes(p));
  const other = all.find((p) => !digits(p).includes(digits(all[0])) && !digits(all[0]).includes(digits(p)));
  return [all[0], other].filter(Boolean).join(', ') || null;
}

/** The email the hotel takes bookings with, from a list that may break in the middle of one ("…,resv." / "goa@hotel.com"). */
function emailIn(lines, isSupplier) {
  let text = '';
  for (const t of lines) {
    const open = /[-._@,]$/.test(text) || /^[.@]/.test(t) || !text.split(',').at(-1).includes('@');
    if (t.includes('@') || (text && open && /^[\w.-]+$/.test(t))) text += open ? t : `,${t}`;
  }
  const all = [...text.matchAll(new RegExp(EMAIL, 'g'))].map((m) => m[0]).filter((e) => !isSupplier(e));
  return all.find((e) => /reserv|resv|rsvn|front|info|stay/i.test(e.split('@')[0])) ?? all[0] ?? null;
}

/** The hotel's own phone and email. codes: the confirmation numbers, which are no phone numbers. */
function contactOf(rows, name, stay, isSupplier, codes) {
  const NOT_OURS = /\b(?:guest|contact\s+details|support|booking|address|conf\w*|pnr|voucher|gst\w*)\b/i;
  const read = (cells) => ({ phone: cells.map((c) => phoneIn(c.t, codes)).find(Boolean) ?? null, email: emailIn(cells.map((c) => c.t), isSupplier) });
  // In the lines under its name, down to the stay.
  const under = rows.slice(name.k + 1, Math.min(name.k + (rows[name.k].ocr ? 16 : 9), stay > name.k ? stay : Infinity))
    .flatMap((r) => r.cells.filter((c, i) => !NOT_OURS.test(c.t) && !NOT_OURS.test(r.cells[i - 1]?.t ?? '') && !isSupplier(c.t)));
  const out = read(under);
  // Under a heading of their own: "Hotel contact", or "Address … / Phone … / Email …".
  rows.forEach((r, k) => {
    const head = (!out.phone || !out.email) && r.cells.find((c) => /^hotel\s+(?:contact|details)\b|^address(?=$|\s*:)/i.test(c.t));
    if (!head) return;
    const near = rows.slice(k + 1, k + 7).filter((o) => o.p === r.p && !/\b(?:guest|mobile|support)\b/i.test(o.text));
    const found = read(near.flatMap((o) => inColumn(o, columnOf(r, head))));
    out.phone ??= found.phone;
    out.email ??= found.email;
  });
  // Or under its name printed again, among the contacts.
  rows.forEach((r, k) => {
    const again = k !== name.k && r.cells.find((c) => c.t.endsWith(name.t) && c.t.length < name.t.length + 6);
    const line = again && rows[k + 1]?.cells.find((c) => Math.abs(c.x0 - again.x0) < 2 * c.h);
    if (line) out.phone ??= phoneIn(line.t, codes);
  });
  return out;
}

// ---------------------------------------------------------------- guests

/** A name without a title, or null: "Rohan Sharma," */
const bareName = (t, more) => {
  const words = t.replace(/[,;\s]+$/, '').trim();
  const [n] = namesIn(words, { bare: true });
  return n ? { title: n.title, first: n.first, last: n.last, lead: false, split: n.split, conf: 100, ...more } : null;
};

/** The names listed under the primary guest, over as many lines as they take: "A B C, D E" / "F, G H I". */
function listedUnder(rows, k, cell, start = '') {
  let text = start;
  let bottom = cell.y1;
  for (let j = k + 1; j < rows.length && j <= k + 8 && rows[j].p === rows[k].p; j += 1) {
    const c = rows[j].cells.find((o) => Math.abs(o.x0 - cell.x0) < 0.5 * cell.h);
    if (!c) continue;
    if (c.y0 - bottom > 1.1 * c.h || !/^[A-Za-z][A-Za-z .,'-]*$/.test(c.t)) break;
    text += ` ${c.t}`;
    bottom = c.y1;
  }
  return text.split(',').map(squash).filter(Boolean).map((t) => bareName(t) ?? (/^[A-Za-z]{3,}$/.test(t) ? { title: null, first: null, last: t, lead: false, split: 'one-word', conf: 100 } : null)).filter(Boolean);
}

const ALL_NAMES = /^(?:names?\s+on\s+(?:the\s+)?booking|(?:other|all)\s+guests?)\s*:\s*/i;

function guestsIn(rows, stay) {
  const guests = [];
  const add = (g) => {
    const key = nameKey(g);
    if (!guests.some((o) => nameKey(o).includes(key) || key.includes(nameKey(o)))) guests.push(g);
  };
  rows.forEach((row, k) => {
    if (row.p !== rows[stay].p || /\b(?:dear|regards|agent|booked\s+by|support)\b/i.test(row.text)) return;
    const all = row.cells.find((c) => ALL_NAMES.test(c.t));
    if (all) return listedUnder(rows, k, all, all.t.replace(ALL_NAMES, '')).forEach(add);
    for (const n of namesIn(row.text)) {
      const lead = /^\W*(?:primary|lead)\b/i.test(row.text.slice(n.index + n.length));
      add({ title: n.title, first: n.first, last: n.last, lead, split: n.split, conf: confAt(row, n.index, n.index + n.length) });
      if (!lead) continue;
      // One name under it is the same person again, spelled as in the profile.
      const listed = listedUnder(rows, k, row.cells.findLast((c) => c.at <= n.index));
      if (listed.length > 1) listed.forEach(add);
    }
    // "4 Guests   Rohan Sharma,": beside the number of guests, without a title.
    const count = row.cells.findIndex((c) => /^\d{1,2}\s+guests?$/i.test(c.t));
    const beside = count >= 0 && !guests.length && row.cells[count + 1];
    const first = beside && bareName(beside.t, { lead: true, conf: confAt(row, beside.at, beside.at + beside.t.length) });
    if (first) add(first);
  });
  if (!guests.length) {
    const bare = findValue(rows, /^(?:(?:primary|lead)\s+)?guest(?:\s*name)?(?=$|\s*:)|^name\s+of\s+(?:the\s+)?guest/i, (t) => namesIn(t, { bare: true })[0]);
    if (bare) guests.push({ title: bare.value.title, first: bare.value.first, last: bare.value.last, lead: true, split: bare.value.split, conf: bare.conf });
  }
  if (guests.length && !guests.some((g) => g.lead)) guests[0].lead = true;
  return guests.sort((a, b) => Number(b.lead) - Number(a.lead));
}

// ---------------------------------------------------------------- rules and payment

/** The hotel's rules word for word, sorted: what it costs to cancel, ID, and the rest. */
function policiesIn(rows, isSupplier) {
  const out = { cancellation: [], id: [], other: [] };
  const add = (list, t) => !list.includes(t) && list.push(t);
  let under = false; // a "Cancellation policy" heading: its lines need not say "cancel" themselves
  for (const { t } of paragraphs(rows)) {
    if (/^cancell?ation(?:\s+(?:policy|policies|rules?|charges?|terms))?\s*:?$/i.test(t)) {
      under = true;
      continue;
    }
    // The supplier's own voice and process, and lists of amenities, are not the hotel's rules.
    if (t.length < 14 || t.length > 420 || isSupplier(t) || isPayReminder(t) || /\b(?:we|our|us)\b|click\s+here|gift\s+card|^your\s+bank\b|\bsaved\b|^thank\b|:$/i.test(t)) continue;
    const words = t.split(' ').length;
    if (t.split(',').length > 4 && !/\b(?:must|may|might|is|are|will|be)\b/i.test(t)) continue;
    under &&= words >= 4 && (datesIn(t).length > 0 || /\b(?:charge[ds]?|fees?|penalty)\b|%.*\b(?:before|after|within|prior)\b/i.test(t));
    if (under || /\b(?:cancel\w*|refund\w*|no[\s-]?shows?)\b/i.test(t)) {
      if (datesIn(t).length || /\b(?:free|charge[ds]?|not?|nights?|penalty)\b|%|non[\s-]?refundable/i.test(t)) add(out.cancellation, t);
    } else if (/\b(?:id\s+proof|photo\s+id|identification|passport|aadhaa?r|government[\s-]+issued)\b/i.test(t) && words >= 6) add(out.id, t);
    else if (out.other.length < 12 && words >= 3 && /\b(?:check[\s-]*(?:in|out)|early|extra|child(?:ren)?|pets?|smoking|alcohol|couples?|unmarried|deposit|surcharge|tax(?:es)?|food|special\s+requests?|admission|property)\b/i.test(t) && /\b(?:must|may|might|is|are|will|allowed|available|permitted|required|payable|charged?|subject|reserves?|free|off)\b/i.test(t)) add(out.other, t);
  }
  const charges = chargesIn(rows, isSupplier);
  if (charges) out.other = [charges, ...out.other.filter((t) => !charges.startsWith(t))];
  return out;
}

/** What costs extra, listed under a heading, in one line: "Charges payable at the hotel: City tax (mandatory): AZN 1.10 per person; …" */
function chargesIn(rows, isSupplier) {
  for (const [k, row] of rows.entries()) {
    const cell = row.cells.find((c) => /^(?:(?:optional\s+|mandatory\s+|extra\s+)?charges\s+payable\s+at\s+(?:the\s+)?(?:hotel|property)|available\s+(?:at|on|for)\s+(?:an?\s+)?extra\s+(?:charges?|cost|payment))\s*:?$/i.test(c.t));
    if (!cell) continue;
    const pairs = rows.slice(k + 1).findIndex((r) => r.p !== row.p || r.cells.length !== 2);
    const lines = row.cells.length === 1 && pairs > 0 ? rows.slice(k + 1, k + 1 + pairs).map((r) => r.cells.map((c) => c.t).join(': ')) : linesOf(listUnder(rows, k, cell, isSupplier)).map((t) => t.replace(BULLET, ''));
    if (lines.length) return `${cell.t.replace(/\s*:$/, '')}: ${lines.join('; ')}`;
  }
  return null;
}

/** A guest table with each room's number: [the guests of room 1, of room 2, …], or null. */
function guestsByRoom(rows, count) {
  const COLUMNS = [['room', /^room(?:\s*(?:no\.?|#))?$/i], ['name', /^guests?\s*names?(?:\(s\))?$/i], ['other', /^(?:adults?|child(?:ren)?(?:\s*\(ages?\))?)$/i]];
  for (const { records } of tablesIn(rows, COLUMNS, 'name')) {
    const rooms = records.map((r) => ({ n: Number(/^(?:room\s*)?(\d{1,2})$/i.exec(cellText(r.cells.room))?.[1]), guests: (r.cells.name ?? []).flatMap((c) => namesIn(c.t)) }));
    if (rooms.length === count && rooms.every((r, i) => r.n === i + 1 && r.guests.length)) return rooms.map((r) => r.guests);
  }
  return null;
}

/** "Pay the remaining amount … before Sat, 09" / "Jan … to avoid auto cancellation", in one line or two. */
const wantsPayment = (rows) => rows.some((r, k) => isPayReminder(r.text) || isPayReminder(`${r.text} ${rows[k + 1]?.text ?? ''}`));

function paymentIn(rows) {
  const lines = rows.flatMap((r) => r.cells.map((c) => c.t));
  const short = lines.filter((t) => t.length <= 80);
  // "Charges payable at the hotel" are extras, not the booking's price.
  const atHotel = /^(?!.*\bcharges?\b).*\bpay(?:able|ment)?\s+at\s+(?:the\s+)?(?:hotel|property)\b/i;
  if (short.some((t) => atHotel.test(t))) {
    // Dates and phone numbers stand near a "Pay at hotel" badge: a bare number counts only as the label's whole value.
    const due = findValue(rows, atHotel, (t, { how }) => {
      const m = amountIn(t);
      return m?.amount > 0 && (m.currency || (how !== 'under' && /^[\d,]+(?:\.\d\d)?$/.test(t))) ? m : null;
    })?.value;
    return { mode: 'PAY_AT_HOTEL', pay_at_hotel: due ? [{ amount: due.amount, currency: due.currency ?? 'INR', note: null }] : [] };
  }
  // "Property will charge extra INR 666 for City/Local Tax"
  const extra = lines.map((t) => /\b(?:property|hotel)\s+will\s+charge\s+(?:an?\s+)?extra\s+(.*?)\s+for\s+([^,.]+)/i.exec(t)).find((m) => m && amountIn(m[1])?.amount > 0);
  const due = extra ? [{ amount: amountIn(extra[1]).amount, currency: amountIn(extra[1]).currency ?? 'INR', note: squash(extra[2]) }] : [];
  // "The amount paid is not refunded if …" is a rule, and "Paid INR 0" is not paid.
  const paid = short.some((t) => /\bprepaid\b|^(?:total\s+)?(?:paid\s+amount|amount\s+paid)\b|^(?:fully\s+)paid\b|^paid\s+(?:INR|Rs\.?|₹)\s*(?!0(?:\.0+)?\b)\d/i.test(t));
  return { mode: paid && !wantsPayment(rows) ? 'PREPAID' : null, pay_at_hotel: due };
}

/** The lines of a list under its heading, in the heading's column: down to the next heading, a sentence or a gap. */
function listUnder(rows, k, cell, isSupplier) {
  const cells = [];
  let bottom = rows[k].y1;
  for (let j = k + 1; j < rows.length && cells.length < 24 && rows[j].p === rows[k].p && rows[j].y0 - bottom < 2.4 * rows[j].h; j += 1) {
    const items = inColumn(rows[j], columnOf(rows[k], cell)).filter((c) => c.t.length > 2);
    const [first] = [...cells, ...items];
    // Bulleted sentences belong to the list, with the lines right under them.
    const ends = (c) => (BULLET.test(first.t) ? !BULLET.test(c.t) && rows[j].y0 - bottom > 0.8 * c.h : c.t.length > 90 && c.t.split(',').length < 4) || c.h > 1.12 * first.h || /^[A-Z][A-Z &]{6,}$/.test(c.t) || /:$|\bsupport\b|^(?:cancell?ation|children|check[\s-]*(?:in|out)|polic(?:y|ies)|facilities|terms)\b/i.test(c.t) || isSupplier(c.t);
    if (items.some(ends)) break;
    cells.push(...items);
    bottom = rows[j].y1;
  }
  return cells;
}

/** What is included, under its heading. own: the rooms' own lists are read already. */
function inclusionsIn(rows, isSupplier, own) {
  const HEADING = own ? /^hotel\s+inclusions?\s*:?$/i : /^(?:(?:hotel|complimentary)\s+|meal\s+plan\s*(?:&|and)\s*)?inclusions?\s*:?$/i;
  for (const [k, row] of rows.entries()) {
    const cell = row.cells.find((c) => HEADING.test(c.t));
    const cells = cell ? listUnder(rows, k, cell, isSupplier) : [];
    if (cells.length) return given(itemsOf(cells), isSupplier).slice(0, 12);
  }
  return [];
}

/** Every room's inclusions once. What only some kinds of room have says so: "Spa access (Standard Cottage)". */
function sharedOut(found) {
  const kinds = uniq(found.filter((e) => e.inclusions.length).map(kindOf));
  const all = new Map();
  for (const e of found) for (const t of e.inclusions) all.set(t.toLowerCase(), { t, of: uniq([...(all.get(t.toLowerCase())?.of ?? []), kindOf(e)]) });
  return [...all.values()].map(({ t, of }) => (of.length === kinds.length ? t : `${t} (${of.join(', ')})`));
}

// ---------------------------------------------------------------- confirmation numbers

const NO = "(?:\\s*(?:nos?\\b\\.?|numbers?|#|codes?|ids?)(?![a-z]))";
const HOTELS_OWN = [
  new RegExp(`^(?:your\\s+)?(?:hotel(?:'?s)?\\s+(?:conf(?:irmation)?\\b\\.?|(?:booking\\s+)?ref(?:erence)?\\b\\.?)${NO}?|hcn\\b)(?:\\s*/\\s*PNR\\b)?`, 'i'),
  new RegExp(`\\bconf(?:irmation)?\\.?${NO}(?:\\s*/\\s*PNR\\b)?|^confirmation(?=$|\\s*:)`, 'i'),
];
const HOTEL_PNR = new RegExp(`^(?:hotel\\s+)?PNR${NO}?(?=$|\\s|:)`, 'i');
const VOUCHER_NO = new RegExp(`\\bvoucher${NO}`, 'i');
const BOOKING_NO = new RegExp(`\\b(?:booking|reservation|itinerary)(?:\\s*ref(?:erence)?\\b\\.?${NO}?|${NO})`, 'i');

// Letters alone can be a code, but not a status or another heading ("BOOKINGSTATUS").
const NO_CODE = /^(?:CONFIRMED|PENDING|CANCELLED|PREPAID|WAITLISTED)$|^(?!.*\d).*(?:BOOKING|STATUS|GUEST|HOTEL|VOUCHER|NUMBER|CHECK)/;
const isCode = (t) => /^(?=.*\d|[A-Z]{6,})[A-Z0-9][A-Z0-9\-/]{3,24}$/.test(t) && !NO_CODE.test(t) && !datesIn(t).length;

/** Every number a text starts with: "880101, 880102 & 880103" · "880101 (night of 24 Dec) 880102 (night of 25 Dec)" */
function codesIn(text) {
  const out = [];
  let rest = text.trim();
  for (;;) {
    const m = /^(?:room\s*\d+\s*[:-]\s*)?([A-Z0-9][A-Z0-9_/-]{3,24})(?![A-Za-z0-9@.])\s*(?:\([^)]*\)\s*)?(?:(?:[,;&|+/]|and\b)\s*)*/.exec(rest);
    // The next one looks like the first: a word or a phone number after it is something else.
    if (!m || !(isCode(m[1].replace('_', ''))) || (out.length && !(/\d/.test(m[1]) && Math.abs(m[1].length - out[0].length) < 3))) return out;
    out.push(m[1]);
    rest = rest.slice(m[0].length);
  }
}

/** The numbers printed by a label, from every place it stands. In one place, the reading that gives the most. */
function numbersBy(rows, label) {
  const places = labelled(rows, label, { under: 12, wrapped: 12 }).map((place) => {
    const read = place.texts.map((t) => ({ codes: codesIn(t.text), conf: t.conf, how: t.how }));
    const [first] = read.filter((r) => r.codes.length);
    // Beside its label or under it, not both: the column under a label may hold something else.
    return read.filter((r) => (r.how === 'under') === (first?.how === 'under')).reduce((a, b) => (b.codes.length > a.codes.length ? b : a), first ?? { codes: [], conf: 100 });
  });
  return { codes: uniq(places.flatMap((p) => p.codes)), conf: Math.min(100, ...places.filter((p) => p.codes.length).map((p) => p.conf)) };
}

/** A supplier's own number without the letters it puts in front: NH9712345678 → 9712345678. Null for another kind. */
const withoutLetters = (code) => /^[A-Z]{0,4}[_-]?(\d{6,})$/.exec(code)?.[1] ?? null;

/**
 * The numbers the hotel finds the booking by: { codes, conf, by, note, each }. Its own confirmation numbers
 * (each: every room's, where the rooms have different ones); without them the PNR of a hotel voucher, the
 * voucher's number or the booking number, without the supplier's letters, as the agency prints it (user,
 * 29 Dec 2026). by: which of these it is.
 */
function confirmationOf(rows, found, withFlights) {
  const booking = numbersBy(rows, BOOKING_NO);
  const plain = (code) => (booking.codes.includes(code) ? withoutLetters(code) ?? code : code);
  const each = found.map((e) => codesIn(e.conf ?? '').map(plain));
  const beside = uniq(each.flat());
  if (beside.length) return { codes: beside, conf: beside.length > 1 ? 100 : Math.min(...found.map((e) => e.sure)), by: 'own', each: beside.length > 1 ? each : null };
  for (const label of withFlights ? HOTELS_OWN : [...HOTELS_OWN, HOTEL_PNR]) {
    const own = numbersBy(rows, label);
    if (own.codes.length) return { ...own, codes: own.codes.map(plain), by: label === HOTEL_PNR ? 'pnr' : 'own' };
  }
  if (withFlights) return { codes: [], conf: 100 };
  const instead = 'The voucher shows no hotel confirmation number:';
  const voucher = numbersBy(rows, VOUCHER_NO);
  const numbers = voucher.codes.map(withoutLetters).filter((c) => c?.length >= 8);
  if (numbers.length) return { codes: numbers, conf: voucher.conf, by: 'voucher', note: `${instead} the voucher number is printed in its place.` };
  const booked = booking.codes.map(withoutLetters).filter(Boolean);
  return { codes: booked, conf: booking.conf, by: 'booking', note: booked.length ? `${instead} the booking number is printed in its place, without the supplier's letters.` : null };
}

// ---------------------------------------------------------------- the voucher

/**
 * A date a picture gives wrong ("Wed, 08 Jan" for 06 Jan) does not fit its weekday or the nights.
 * When the other date and the nights lead to the weekday printed, that is the date, for the person to check.
 */
function checkDates(checkin, checkout, nights, mark) {
  for (const [field, own, other, step] of [['checkin', checkin, checkout, -nights], ['checkout', checkout, checkin, nights]]) {
    if (own.sure) continue;
    mark(field, HARD);
    if (!nights || !other.sure || !other.date || own.day.wd === null) continue;
    const date = addDays(other.date, step);
    if (new Date(`${date}T00:00:00Z`).getUTCDay() !== own.day.wd || date === own.date) continue;
    own.date = date;
  }
}

const NO_DAY = { date: null, time: null, day: {}, sure: true, row: Infinity };

/**
 * The hotel part of the booking and what its number is (see confirmationOf): { hotel, by }, or null when the
 * document is no hotel voucher. mark(path, note) flags a doubt on a field; tell(note) says something about
 * the copy that needs no action.
 */
export function readHotel(rows, ref, supplierNames, { mark, tell, withFlights = false }) {
  const isSupplier = (t) => [...supplierNames, 'TripBanao'].some((n) => new RegExp(`(?<![A-Za-z])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(t));
  // On a ticket with flights, arrival and departure are the flights'.
  const day = (word, other) => stamp(rows, new RegExp(`^\\W*(?:check[\\s-]*${word}${withFlights ? '' : `|${other}`})(?:\\s+(?:date|time))?\\b`, 'i'), ref, word === 'out');
  const text = rows.map((r) => r.text).join('\n');
  // Both dates make it a hotel booking. One is enough when the page also says "hotel" and has no flight.
  const plainly = !withFlights && /\b(?:hotel|resort)\b/i.test(text) && !/\bflight\b|\bPNR\b/i.test(text);
  const [arrives, leaves] = [day('in', 'arrival'), day('out', 'departure')];
  if (!(arrives && leaves) && !(plainly && (arrives || leaves))) return null;
  const [checkin, checkout] = [arrives ?? NO_DAY, leaves ?? NO_DAY];
  if (checkin.date && checkout.date && checkout.date <= checkin.date && checkout.sure) return null;
  const at = ['hotels', 0];
  const stay = Math.min(checkin.row, checkout.row);
  const rules = rows.filter((r) => /check[\s-]*(?:in|out)/i.test(r.text)).map((r) => r.text).join('\n');
  const ruleTime = (word) => timesIn(new RegExp(`check[\\s-]*${word}(?:\\s+time)?\\s*(?:is|:|from|by|at)?\\s*(?:from|by|at|after|before)?\\s*(\\d[\\d:.]*\\s*(?:[ap]m|hrs)?)`, 'i').exec(rules)?.[1] ?? '')[0]?.hm ?? null;

  const name = findName(rows, isSupplier, withFlights ? rows[stay].p : 0);
  const { found: listedRooms, stated } = readRooms(rows, stay, name?.t, isSupplier);
  const confirmation = confirmationOf(rows, listedRooms, withFlights);
  // Different numbers stay with their rooms; one number is the hotel's.
  confirmation.each?.forEach((codes, i) => {
    listedRooms[i].room.confirmation_no = codes.join(', ') || null;
    if (listedRooms[i].sure < LOW) mark([...at, 'rooms', i, 'confirmation_no'], HARD);
  });
  const inEach = inEachRoom(rows);
  if (inEach.length > 1 && inEach.length === listedRooms.length && listedRooms.every((e) => e.n === 1 && e.room.adults === null)) listedRooms.forEach((e, i) => Object.assign(e.room, inEach[i]));
  const found = alikeAsOne(listedRooms);
  if (confirmation.conf < LOW) mark([...at, 'confirmation_no'], HARD);
  if (confirmation.note) tell(confirmation.note);

  const labelledAddress = (...hows) => findValue(rows, /^(?:hotel\s+)?address(?=$|\s*:)/i, (t, { how }) => (hows.includes(how) && t.length > 10 && !isSupplier(t) ? t : null))?.value;
  const address = (name?.cell && addressUnder(rows, name, isSupplier)) ?? labelledAddress('wrapped', 'around') ?? labelledAddress('inline', 'right', 'under') ?? null;
  const contact = name ? contactOf(rows, name, stay, isSupplier, confirmation.codes) : { phone: null, email: null };

  const rooms = found.length ? found.map((e) => e.room) : [newRoom(null)];
  const read = total(found);
  if (stated && read && read !== stated) mark([...at, 'rooms', 0, 'type'], `The voucher says ${stated} room${stated > 1 ? 's' : ''}, ${read} ${read > 1 ? 'were' : 'was'} read: check them.`);
  const all = everybody(rows);
  let people = null;
  if (rooms.every((r) => r.adults === null)) {
    // "2 adults (1 per room)" says it for each. Only a total: the copy says how many stay in all rooms.
    const perRoom = Number(/\((\d{1,2})\s*(?:adults?\s*)?(?:per|in\s+each)\s+room\)/i.exec(text)?.[1]);
    if (rooms.length === 1 && all) Object.assign(rooms[0], all);
    else if (perRoom && found.length) found.forEach((e) => (e.room.adults = perRoom * e.n));
    else people = peopleInAll(rows, all);
  }
  const listed = sharedOut(found);
  const inclusions = uniq([...listed, ...inclusionsIn(rows, isSupplier, listed.length > 0)]);
  const plan = findValue(rows, /^(?:meal\s+plan(?:\s*&)?|board(?:\s+basis)?)(?=$|\s*:)/i, mealOf)?.value ?? inclusions.map(mealOf).find(Boolean);
  for (const r of rooms) if (blank(r.meal_plan) && plan) Object.assign(r, plan);

  const guests = guestsIn(rows, stay);
  const plain = ({ title, first, last, lead }) => ({ title, first, last, lead: Boolean(lead) });
  const known = (n) => plain(guests.find((g) => nameKey(g) === nameKey(n)) ?? { ...n, lead: false });
  const byRoom = rooms.length > 1 ? guestsByRoom(rows, rooms.length) : null;
  // As many names as rooms, one after the other: one for each, for the person to look at.
  const oneEach = rooms.length > 1 && guests.length === rooms.length && read === rooms.length && found.every((e) => !e.guests.length);
  rooms.forEach((r, i) => {
    if (byRoom) r.guests = byRoom[i].map(known);
    else if (oneEach) r.guests = [plain(guests[i])];
    else r.guests = (found[i]?.guests ?? []).map(known);
  });
  const named = new Set(rooms.flatMap((r) => r.guests.map(nameKey)));
  const others = guests.filter((g) => !named.has(nameKey(g))).map(plain);
  rooms[0].guests.push(...others);
  for (const r of rooms) if (r.guests.length && !r.guests.some((g) => g.lead) && found.some((e) => e.guests.length)) r.guests[0].lead = true;
  if (guests[0]?.conf < LOW) mark([...at, 'rooms', 0, 'guests', 0, 'last'], HARD);
  else if (oneEach || (rooms.length > 1 && others.length > 1)) mark([...at, 'rooms', 0, 'guests', 0, 'last'], 'Check who stays in which room.');

  const nights = /(?<![\d-])(\d{1,2})\s*-?\s*nights?\b/i.exec(text)?.[1] ?? findValue(rows, /^(?:no\.?\s*of\s*)?nights(?=$|\s*:)/i, (t) => /^\d{1,2}$/.exec(t)?.[0])?.value;
  if (checkin.day.yearAdded) mark([...at, 'checkin', 'date'], 'The voucher prints no year: check it.');
  checkDates(checkin, checkout, Number(nights) || null, (field, note) => mark([...at, field, 'date'], note));
  const stars = starsOf(rows, name) ?? /\b([1-7])\s*-?\s*star\b/i.exec(text)?.[1];
  const payment = paymentIn(rows);
  if (payment.mode === 'PAY_AT_HOTEL' && !payment.pay_at_hotel.length) mark([...at, 'payment', 'mode'], 'The voucher says pay at hotel: add the amount.');
  if (wantsPayment(rows)) mark([...at, 'status'], 'The supplier wants payment, or it cancels the booking: check that it is paid.');
  const policies = policiesIn(rows, isSupplier);
  const said = new Set([...inclusions, ...found.flatMap((e) => e.inclusions)].map((t) => t.toLowerCase().replace(/\W+$/, '')));
  policies.other = policies.other.filter((t) => !said.has(t.toLowerCase().replace(/\W+$/, '')) && !(payment.pay_at_hotel[0]?.note && /\bwill\s+charge\s+(?:an?\s+)?extra\b/i.test(t)));
  const landmark = findValue(rows, /^landmark(?=$|\s*:)/i, (t) => t)?.value ?? null;
  const hotel = {
    ...(people ? { people } : {}),
    confirmation_no: confirmation.each ? null : confirmation.codes.join(', ') || null,
    status: null,
    name: name?.t ?? null,
    stars: stars ? Number(stars) : null,
    address,
    phone: contact.phone,
    email: contact.email && !isSupplier(contact.email) ? contact.email : null,
    landmark,
    checkin: { date: checkin.date, time: checkin.time ?? ruleTime('in') },
    checkout: { date: checkout.date, time: checkout.time ?? ruleTime('out') },
    nights: nights ? Number(nights) : null,
    rooms,
    inclusions: inclusions.filter((t) => !/^room\s+only$/i.test(t)),
    special_requests: [],
    payment,
    policies,
  };
  return { hotel, by: confirmation.by };
}
