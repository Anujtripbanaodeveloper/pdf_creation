// Hotel vouchers: the hotel, the stay, the rooms with their guests, and the rules as printed.
import { isPayReminder } from '../check.js';
import { blank, cellText, columnOf, confAt, findValue, inColumn, labelled, paragraphs, squash, tablesIn, uniq } from './layout.js';
import { HARD, LOW, addDays, amountIn, datesIn, isoOf, nameKey, namesIn, timesIn, weekdayFits, withYear } from './values.js';

const NAME_LABEL = /^(?:your\s+)?(?:hotel|property|accommodation)(?:\s+name)?\s*:?(?=$|\s*:)/i;
const HOTEL_WORD = /\b(?:hotels?|resorts?|inn|suites?|palace|residency|villas?|lodge|homestay|retreat|hilton|marriott|hyatt|taj|oberoi|itc|radisson|sheraton|novotel|ibis|lemon\s+tree|treebo|fabhotel|fairmont|four\s+points|courtyard|crowne|westin|meridien|ritz|leela|trident|vivanta|ginger|sarovar|fortune|regency|plaza|haveli|camp|cottages?|guest\s*house|hostel|apartments?)\b/i;
const NOT_HOTEL = /\b(?:voucher|booking|confirm(?:ed|ation)|e-?ticket|invoice|receipt|itinerary|details?|policy|policies|information|amenities|facilities|check[\s-]*(?:in|out)|guests?|rooms?|inclusions?|payment|cancellation|important|summary|address|contact|phone|email|dear|thank|support|department|issued?|stay)\b/i;
const PHONE = /(?:\(?\+\d{1,3}\)?[\s-]?)?\d[\d\s-]{6,}\d/;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

// ---------------------------------------------------------------- the stay

/** Check-in or check-out: the date by its label, and the time printed with it. */
function stamp(rows, label, ref) {
  for (const place of labelled(rows, label)) {
    const dated = place.texts.map((t) => ({ ...t, day: withYear(datesIn(t.text)[0], ref) })).filter((t) => t.day);
    if (!dated.length) continue;
    const timeOf = (t) => timesIn(t.text.replace(/\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/, ' '))[0]?.hm;
    const withTime = dated.find(timeOf);
    return { date: isoOf(dated[0].day), time: withTime ? timeOf(withTime) : null, day: dated[0].day, sure: dated[0].conf >= LOW && weekdayFits(dated[0].day), row: place.row };
  }
  return null;
}

// ---------------------------------------------------------------- the hotel

const starsAfter = (t) => /[★⭐]/.test(t) ? [...t.matchAll(/[★⭐]/g)].length : null;
const unstarred = (t) => squash(t.replace(/[★☆⭐]/g, ' '));

/** The hotel's name: by its label, else the largest text on that page that reads like a hotel. { t, k, cell } */
function findName(rows, isSupplier, page) {
  const fits = (t) => t.length >= 4 && t.length <= 80 && /[A-Za-z]{3}/.test(t) && !NOT_HOTEL.test(t) && !isSupplier(t) && !/@|https?:|www\.|\d{4,}|[.!?]$/.test(t) && !datesIn(t).length && !namesIn(t).length;
  const top = rows.findIndex((r) => r.p === page);
  const cells = rows.flatMap((r, k) => (r.p === page && k < top + 60 ? r.cells.map((cell) => ({ t: unstarred(cell.t), k, cell })) : []));
  const named = findValue(rows, NAME_LABEL, (t) => (fits(t) ? t : null));
  let best = named && cells.find((c) => c.k === named.row && c.t === named.value);
  if (named && !best) return { t: named.value, k: named.row, cell: null };
  if (!best) {
    const tallest = Math.max(1, ...cells.map((c) => c.cell.h));
    const score = (c) => (2 * c.cell.h) / tallest + (HOTEL_WORD.test(c.t) ? 2 : 0) - (c.k - top) / 60 + (addressUnder(rows, c, isSupplier) ? 1 : 0);
    best = cells.filter((c) => fits(c.t)).sort((a, b) => score(b) - score(a))[0];
    if (!best || (!HOTEL_WORD.test(best.t) && !addressUnder(rows, best, isSupplier))) return null;
  }
  // A long name in large type goes on to the next line: "Fairmont Udaipur" / "Palace".
  const { cell } = best;
  const bodyText = [...rows].map((r) => r.h).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
  const same = rows[best.k].ocr ? 0.3 : 0.05;
  for (let k = best.k + 1; cell.h > 1.4 * bodyText && k < Math.min(rows.length, best.k + (rows[best.k].ocr ? 7 : 2)); k += 1) {
    const next = rows[k].cells.find((c) => Math.abs(c.x0 - cell.x0) < 0.3 * cell.h && Math.abs(c.h - cell.h) < same * cell.h && c.y0 - cell.y1 < 0.4 * cell.h);
    if (next && fits(unstarred(next.t))) return { t: `${best.t} ${unstarred(next.t)}`, k, cell: next };
  }
  return { t: best.t, k: best.k, cell };
}

/** The address: the first line under the name with commas in it, and the lines it wraps to. */
function addressUnder(rows, { k, cell }, isSupplier) {
  const isAddress = (t) => /,/.test(t) && /[A-Za-z]{3}/.test(t) && t.length > 12 && !EMAIL.test(t) && !datesIn(t).length && !isSupplier(t) && !/\b(?:check|guest|adult|room|booking|tel|phone)\b/i.test(t);
  const near = (r, max) => r && r.p === rows[k].p && r.y0 - cell.y1 < max * Math.max(r.h, 1) ? r.cells.find((c) => Math.abs(c.x0 - cell.x0) < 2.5 * cell.h) : null;
  // A photo beside the text gives a picture stray rows, so there it looks a little further down.
  for (let i = k + 1; i <= k + (rows[k].ocr ? 14 : 3); i += 1) {
    const line = near(rows[i], 10);
    if (!line || !isAddress(line.t)) continue;
    const out = [line.t];
    let bottom = line.y1;
    for (let j = i + 1; j <= i + 3; j += 1) {
      const more = rows[j]?.cells.find((c) => Math.abs(c.x0 - line.x0) < 0.5 * line.h);
      if (!more) continue;
      if (more.y0 - bottom > 0.6 * line.h || PHONE.test(more.t) || EMAIL.test(more.t) || !(/,$/.test(out.at(-1)) || isAddress(more.t))) break;
      out.push(more.t);
      bottom = more.y1;
    }
    return squash(out.join(' ')).replace(/\s*Compare prices.*$/i, '');
  }
  return null;
}

/** The hotel's own phone and email, from the lines under its name. */
function contactUnder(rows, name, last, isSupplier) {
  const out = { phone: null, email: null };
  for (let k = name.k + 1; k < Math.min(rows.length, name.k + (rows[name.k].ocr ? 16 : 9), last ?? Infinity); k += 1) {
    for (const cell of rows[k].cells) {
      if (/\b(?:guest|contact\s+details|support|booking|address)\b/i.test(cell.t) || isSupplier(cell.t)) continue;
      const rest = cell.t.replace(/^(?:hotel\s+)?(?:tel(?:ephone)?|phone|ph|mob(?:ile)?)\b[\s.:]*(?:no\.?\s*:?)?/i, '');
      const phone = PHONE.exec(rest);
      if (phone && phone.index < 5 && !/,.*[a-z]/i.test(rest)) out.phone ??= phone[0].trim();
      out.email ??= EMAIL.exec(cell.t)?.[0] ?? null;
    }
  }
  // Or under the hotel's name printed again, among the contacts: "Hotel Ratan Elite / +91-8740902290".
  rows.forEach((r, k) => {
    const again = k !== name.k && r.cells.find((c) => c.t.endsWith(name.t) && c.t.length < name.t.length + 6);
    const phone = again && PHONE.exec(rows[k + 1]?.cells.find((c) => Math.abs(c.x0 - again.x0) < 2 * c.h)?.t ?? '');
    if (phone) out.phone ??= phone[0].trim();
  });
  return out;
}

// ---------------------------------------------------------------- rooms and guests

const ROOM_COLUMNS = [
  ['type', /^room(?:\s+(?:type|name|category))?$/i],
  ['count', /^(?:no\.?\s*of\s*)?rooms$/i],
  ['guests', /^(?:no\.?\s*of\s*)?(?:guests|pax|persons)$|^occupancy$/i],
  ['name', /^guests?\s*names?$|^(?:primary|lead)\s+guest$/i],
  ['meal', /^(?:meals?(?:\s*(?:plan|type))?|board(?:\s+basis)?)$/i],
  ['conf', /^(?:hotel\s+)?conf(?:irmation)?\.?\s*(?:no\.?|number|#|code)$/i],
  ['incl', /^inclusions?$/i],
  ['other', /^(?:guest\s+)?contact(?:\s+details)?$|^(?:check[\s-]*(?:in|out)|nights|rate|amount|price|status)$/i],
];
const ROOM_TYPE = /\b(?:rooms?|suites?|villa|cottage|studio|chalet|tent|apartment|bungalow|deluxe|superior|premium|executive|twin|king|queen|double)\b/i;
const NOT_ROOM = /^\d+\s+rooms?$|\bbeds?$|^\d+\s*(?:adults?|guests?)|\b(?:amenities|features|facilities|service|type|details|only|policy|terms|total|charges?)\b/i;

const MEALS = [
  ['EP', /\broom\s+only\b|\bEP\b/i],
  ['AP', /\bfull\s+board\b|\bAP\b|\ball\s+meals\b/i],
  ['MAP', /\bhalf\s+board\b|\bMAP\b|\bbreakfast\s*(?:,|&|and|\+)\s*(?:lunch\s*(?:or|\/)\s*)?dinner\b/i],
  ['CP', /\bbreakfast\b|\bCP\b/i],
];
function mealOf(text) {
  if (!text || text.length > 60) return null;
  const code = MEALS.find(([, re]) => re.test(text))?.[0];
  if (!code) return null;
  const words = squash(text.replace(/^[•·\-*]\s*/, '').replace(new RegExp(`^${code}\\s*[-(]?\\s*`), '').replace(/\)$/, ''));
  return { meal_plan: code, meal_words: /[a-z]{4}/i.test(words) ? words : null };
}

const bedOf = (text) => /\b(?:(\d)\s+)?(king|queen|twin|double|single)(?:\s+size)?\s+beds?\b/i.exec(text ?? '')?.[2]?.toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) ?? null;

/** "2 Adults & 1 Child (7 yrs)" · "2 children (5 & 8 yrs)" · "Child age: 5 years" */
function occupancyOf(text) {
  const adults = /(\d{1,2})\s*adults?\b/i.exec(text)?.[1];
  const children = /(\d{1,2})\s*(?:child(?:ren)?|kids?)\b/i.exec(text)?.[1];
  const stated = /\(([^()]*\d[^()]*?)\s*(?:y(?:ea)?rs?|y\/o|y)\b/i.exec(text)?.[1] ?? /\bages?\s*:?\s*([\d,&\s]+)(?:y|$)/i.exec(text)?.[1];
  const ages = stated ? stated.match(/\d{1,2}/g).map(Number) : [];
  const out = { adults: adults ? Number(adults) : null, children_ages: ages };
  if (children && Number(children) !== ages.length) out.children = Number(children);
  return out;
}

const newRoom = (type, more) => ({ type: type || null, bed: bedOf(type), meal_plan: null, meal_words: null, adults: null, children_ages: [], guests: [], ...more });

/** A table of rooms: "Room type | Guest name | Occupancy | Meal plan". */
function roomsInTable(rows) {
  for (const table of tablesIn(rows, ROOM_COLUMNS, 'type')) {
    const records = table.records.filter((r, i) => r.cells.type && !NOT_ROOM.test(r.cells.type[0].t) && (i === 0 || Object.keys(r.cells).length > 1));
    if (!records.length) continue;
    return records.map((r, i) => {
      const line = cellText(r.cells.type.filter((c) => c.y0 === r.cells.type[0].y0 || Math.abs(c.y1 - r.cells.type[0].y1) < 0.4 * c.h));
      // "1 Deluxe Room": the room's number stands close to its type. "1 Bedroom Villa" is a type.
      const [, number, named] = /^(\d{1,2}) ((?!bed|king|queen|twin|double|single|bhk)[A-Z].*)$/i.exec(line) ?? [];
      const type = Number(number) === i + 1 ? named : line;
      const n = Number(/^(\d+)\s+rooms?$/i.exec(cellText(r.cells.count))?.[1] ?? 1);
      const guest = r.cells.name && namesIn(cellText(r.cells.name), { bare: true })[0];
      const inclusions = (r.cells.incl ?? []).map((c) => c.t);
      return {
        room: newRoom(n > 1 ? `${n} × ${type}` : type, { ...occupancyOf(cellText(r.cells.guests)), ...(mealOf(cellText(r.cells.meal)) ?? inclusions.map(mealOf).find(Boolean)) }),
        guest,
        conf: r.cells.conf?.[0].t,
        inclusions,
      };
    });
  }
  return [];
}

/** Rooms listed one under the other, each with its people: "King Premium Room / Breakfast / 3 Adults". */
function roomsInList(rows, stay, name) {
  const page = rows[stay].p;
  const types = [];
  for (let k = stay + 1; k < rows.length && rows[k].p === page; k += 1) {
    const cell = rows[k].cells.find((c) => c.t.length <= 60 && /^(?:\d+\s*[x×]\s*)?[A-Z]/.test(c.t) && ROOM_TYPE.test(c.t) && !NOT_ROOM.test(c.t) && !/[.:!?]$/.test(c.t) && c.t !== name);
    if (cell && (!types.length || Math.abs(cell.x0 - types[0].cell.x0) < cell.h)) types.push({ k, cell });
  }
  return types.flatMap(({ k, cell }, i) => {
    const text = [];
    for (let j = k + 1; j < Math.min(rows.length, types[i + 1]?.k ?? Infinity, k + 8) && rows[j].p === page; j += 1) {
      text.push(...rows[j].cells.filter((c) => c.x0 >= cell.x0 - cell.h).map((c) => c.t));
    }
    const people = text.find((t) => /\d\s*adults?\b/i.test(t));
    if (!people) return [];
    const room = newRoom(cell.t, { ...occupancyOf(people), ...text.map(mealOf).find(Boolean) });
    room.bed ??= text.map(bedOf).find(Boolean) ?? null;
    return [{ room, inclusions: [] }];
  });
}

/** One kind of room, named by its label: "Room type: Deluxe". */
function roomByLabel(rows) {
  const type = findValue(rows, /^(?:room(?:\s+(?:type|name|category))?)(?=$|\s*:)/i, (t) => (t.length <= 70 && !NOT_ROOM.test(t) && /[a-z]{3}/i.test(t) ? t : null));
  const count = findValue(rows, /^(?:no\.?\s*of\s*)?rooms(?=$|\s*:)/i, (t) => /^(\d{1,2})(?:\s+rooms?)?$/i.exec(t)?.[1]);
  if (!type && !count) return [];
  const n = Number(count?.value ?? 1);
  return [{ room: newRoom(type ? (n > 1 ? `${n} × ${type.value}` : type.value) : `${n} room${n > 1 ? 's' : ''}`), inclusions: [] }];
}

function guestsIn(rows, stay) {
  const guests = [];
  rows.forEach((row) => {
    if (row.p !== rows[stay].p || /\b(?:dear|regards|agent|booked\s+by|support)\b/i.test(row.text)) return;
    for (const n of namesIn(row.text)) {
      const key = nameKey(n);
      if (guests.some((g) => nameKey(g).includes(key) || key.includes(nameKey(g)))) continue;
      const lead = /^\W*(?:primary|lead)\b/i.test(row.text.slice(n.index + n.length));
      guests.push({ title: n.title, first: n.first, last: n.last, lead, split: n.split, conf: confAt(row, n.index, n.index + n.length) });
    }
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
  return out;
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

function paymentIn(rows) {
  const short = rows.flatMap((r) => r.cells.map((c) => c.t)).filter((t) => t.length <= 80);
  const atHotel = /\bpay(?:able|ment)?\s+at\s+(?:the\s+)?(?:hotel|property)\b/i;
  if (short.some((t) => atHotel.test(t))) {
    // Dates and phone numbers stand near a "Pay at hotel" badge: a bare number counts only as the label's whole value.
    const due = findValue(rows, atHotel, (t, { how }) => {
      const m = amountIn(t);
      return m?.amount > 0 && (m.currency || (how !== 'under' && /^[\d,]+(?:\.\d\d)?$/.test(t))) ? m : null;
    })?.value;
    return { mode: 'PAY_AT_HOTEL', pay_at_hotel: due ? [{ amount: due.amount, currency: due.currency ?? 'INR', note: null }] : [] };
  }
  return { mode: short.some((t) => /\bprepaid\b|\bpaid\s+amount\b|\bamount\s+paid\b|\bfully\s+paid\b|^paid\s+(?:INR|Rs|₹)/i.test(t)) ? 'PREPAID' : null, pay_at_hotel: [] };
}

function inclusionsIn(rows, isSupplier) {
  for (const [k, row] of rows.entries()) {
    const cell = row.cells.find((c) => /^(?:meal\s+plan\s*(?:&|and)\s*)?inclusions?\s*:?$/i.test(c.t));
    if (!cell) continue;
    const out = [];
    let bottom = row.y1;
    for (let j = k + 1; j < rows.length && out.length < 8 && rows[j].p === row.p && rows[j].y0 - bottom < 2.4 * rows[j].h; j += 1) {
      const items = inColumn(rows[j], columnOf(row, cell)).map((c) => c.t.replace(/^["•·+\-*]+\s*|"$/g, '')).filter((t) => t.length > 2);
      // The next heading in capitals, or a sentence, is not an inclusion.
      if (items.some((t) => t.length > 90 || /^[A-Z][A-Z &]{6,}$/.test(t) || /:$|\bsupport\b|^(?:cancell?ation|children|check[\s-]*(?:in|out)|polic(?:y|ies)|facilities)\b/i.test(t) || isSupplier(t))) break;
      for (const t of items) {
        if (out.length && /^[a-z]/.test(t)) out.push(`${out.pop()} ${t}`);
        else out.push(t);
      }
      bottom = rows[j].y1;
    }
    if (out.length) return out;
  }
  return [];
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
const CONFIRMATION = /^confirmation(?=$|\s*:)|\b(?:hotel\s+)?(?:conf(?:irmation)?\.?\s*(?:no\.?|number|#|code|id)|hcn\b|hotel\s+(?:booking\s+)?ref(?:erence)?(?:\s*(?:no\.?|number))?)/i;
const isConfirmation = (t) => !/^(?:CONFIRMED|PENDING|CANCELLED)$/.test(t) && /^(?=.*\d|[A-Z]{6,})[A-Z0-9][A-Z0-9\-/]{3,24}$/.test(t);

const NO_DAY = { date: null, time: null, day: {}, sure: true, row: Infinity };

/** The hotel part of the booking, or null when the document is no hotel voucher. mark(path, note) flags doubts. */
export function readHotel(rows, ref, supplierNames, mark, { withFlights = false } = {}) {
  const isSupplier = (t) => [...supplierNames, 'TripBanao'].some((n) => new RegExp(`(?<![A-Za-z])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(t));
  // On a ticket with flights, arrival and departure are the flights'.
  const day = (word, other) => stamp(rows, new RegExp(`^\\W*(?:check[\\s-]*${word}${withFlights ? '' : `|${other}`})(?:\\s+(?:date|time))?\\b`, 'i'), ref);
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
  const address = (name?.cell && addressUnder(rows, name, isSupplier)) ?? findValue(rows, /^(?:hotel\s+)?address(?=$|\s*:)/i, (t, { how }) => (t.length > 10 && how !== 'right' && !isSupplier(t) ? t : null))?.value
    ?? findValue(rows, /^(?:hotel\s+)?address(?=$|\s*:)/i, (t) => (t.length > 10 && !isSupplier(t) ? t : null))?.value ?? null;
  const contact = name ? contactUnder(rows, name, stay > name.k ? stay : null, isSupplier) : { phone: null, email: null };

  const found = [roomsInTable, (r) => roomsInList(r, stay, name?.t), roomByLabel].reduce((got, find) => (got.length ? got : find(rows)), []);
  const rooms = found.length ? found.map((f) => f.room) : [newRoom(null)];
  if (rooms.length === 1 && rooms[0].adults === null) {
    const people = findValue(rows, /^(?:occupancy|(?:no\.?\s*of\s*)?(?:guests?|pax|adults))(?=$|\s*:)/i, (t) => (/\d\s*adults?\b/i.test(t) ? t : null))?.value ?? /[^\n]*\d\s*adults?\b[^\n]*/i.exec(text)?.[0];
    if (people) Object.assign(rooms[0], occupancyOf(people));
  } else if (rooms.length > 1 && rooms.every((r) => r.adults === null)) {
    const all = /\d+\s*adults?\b/i.exec(text)?.[0];
    if (all) mark([...at, 'rooms', 0, 'adults'], `${all} in all rooms: set each room's.`);
  }
  const inclusions = uniq([...found.flatMap((f) => f.inclusions), ...inclusionsIn(rows, isSupplier)]);
  const plan = findValue(rows, /^(?:meal\s+plan(?:\s*&)?|board(?:\s+basis)?)(?=$|\s*:)/i, mealOf)?.value ?? inclusions.map(mealOf).find(Boolean);
  const bed = rooms.length === 1 ? rows.flatMap((r) => r.cells.map((c) => (c.t.length < 40 ? bedOf(c.t) : null))).find(Boolean) : null;
  for (const r of rooms) {
    if (blank(r.meal_plan) && plan) Object.assign(r, plan);
    r.bed ??= bed ?? null;
  }

  const guests = guestsIn(rows, stay);
  const plain = ({ title, first, last, lead }) => ({ title, first, last, lead });
  const byRoom = rooms.length > 1 ? guestsByRoom(rows, rooms.length) : null;
  rooms.forEach((r, i) => {
    if (byRoom) {
      r.guests = byRoom[i].map((g) => plain(guests.find((k) => nameKey(k) === nameKey(g)) ?? { ...g, lead: false }));
      return;
    }
    const own = found[i]?.guest;
    const known = own && guests.find((g) => nameKey(g) === nameKey(own));
    if (known) r.guests = [plain(known)];
    else if (own) r.guests = [{ title: own.title, first: own.first, last: own.last, lead: true }];
  });
  const named = new Set(rooms.flatMap((r) => r.guests.map(nameKey)));
  const others = guests.filter((g) => !named.has(nameKey(g))).map(plain);
  rooms[0].guests.push(...others);
  if (guests[0]?.conf < LOW) mark([...at, 'rooms', 0, 'guests', 0, 'last'], HARD);
  else if (rooms.length > 1 && others.length > 1) mark([...at, 'rooms', 0, 'guests', 0, 'last'], 'Check who stays in which room.');

  let confirmation = uniq(found.map((f) => f.conf).filter((c) => c && isConfirmation(c))).join(', ');
  if (!confirmation) {
    const printed = findValue(rows, CONFIRMATION, (t) => (isConfirmation(t.split(' ')[0]) ? t.split(' ')[0] : null));
    confirmation = printed?.value ?? null;
    if (printed?.conf < LOW) mark([...at, 'confirmation_no'], HARD);
  }
  if (!confirmation) {
    // A number only, on the supplier's voucher: often the hotel's. An ID like CT_2612… is the supplier's.
    confirmation = findValue(rows, /\bvoucher\s*(?:no\.?|number)/i, (t) => /^\d{8,}(?=$|\s)/.exec(t)?.[0])?.value ?? null;
    if (confirmation) mark([...at, 'confirmation_no'], "This is the voucher number: check it is the hotel's confirmation number.");
  }

  const nights = /(?<![\d-])(\d{1,2})\s*-?\s*nights?\b/i.exec(text)?.[1] ?? findValue(rows, /^(?:no\.?\s*of\s*)?nights(?=$|\s*:)/i, (t) => /^\d{1,2}$/.exec(t)?.[0])?.value;
  if (checkin.day.yearAdded) mark([...at, 'checkin', 'date'], 'The voucher prints no year: check it.');
  checkDates(checkin, checkout, Number(nights) || null, (field, note) => mark([...at, field, 'date'], note));
  const stars = /\b([1-7])\s*-?\s*star\b/i.exec(text)?.[1] ?? (name && rows[name.k].cells.map((c) => starsAfter(c.t)).find(Boolean));
  const payment = paymentIn(rows);
  if (payment.mode === 'PAY_AT_HOTEL' && !payment.pay_at_hotel.length) mark([...at, 'payment', 'mode'], 'The voucher says pay at hotel: add the amount.');
  if (rows.some((r) => isPayReminder(r.text))) mark([...at, 'status'], 'The supplier wants payment, or it cancels the booking: check that it is paid.');
  const landmark = findValue(rows, /^landmark(?=$|\s*:)/i, (t) => t)?.value ?? null;
  return {
    confirmation_no: confirmation,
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
    policies: policiesIn(rows, isSupplier),
  };
}
