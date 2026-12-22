// Values known by their shape: dates, times, flight numbers, airport codes, names, amounts, baggage.
import { AIRLINES } from './airlines.js';
import { AIRPORTS } from './airports.js';
import { squash } from './layout.js';

export const LOW = 75; // recognition confidence under this: the person should look at the value
export const HARD = 'Hard to read: check it.';

const two = (n) => String(n).padStart(2, '0');
const DAY = 86400000;

// ---------------------------------------------------------------- dates and times

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])';
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAY = '(?:(mon|tue|wed|thu|fri|sat|sun)[a-z]{0,6}\\.?,?\\s*)?';
// 2026, '26, or 26 when nothing makes it a time, a weight or an age.
const YEAR = "(?:[\\s\\-.,/]*('?(?:19[2-9]|20[0-4])\\d(?!\\d|\\s*hrs)|'\\d{2}(?!\\d)|(?<=[\\s\\-/])\\d{2}(?!\\d|[:.]\\d|\\s*(?:[ap]m|hrs?|kgs?|nights?|adults?|rooms?|guests?)\\b)))?";
const DATE_SHAPES = [
  // Tue, 15 Dec 2026 · 15-Dec-26 · 15th December, 2026 · 15 Dec '26 · 28Dec2026 · 15DEC
  [new RegExp(`${WEEKDAY}(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-./]*(${MONTH})\\.?${YEAR}`, 'gi'), (m) => [m[2], month(m[3]), m[4], m[1]]],
  // Dec 15, 2026 · DEC 22 · Tue, Dec 15
  [new RegExp(`${WEEKDAY}(?<![a-z])(${MONTH})\\.?\\s*(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:])(?:,?\\s*(20\\d{2})(?!\\d))?`, 'gi'), (m) => [m[3], month(m[2]), m[4], m[1]]],
  // 2026-12-15
  [/(?<!\d)(20\d{2})-(\d{2})-(\d{2})(?!\d)/g, (m) => [m[3], Number(m[2]), m[1], null]],
  // 15/12/2026 · 15-12-26: the day first, as in India
  [new RegExp(`${WEEKDAY}(?<![\\d/.-])(\\d{1,2})([/\\-.])(\\d{1,2})\\3((?:19|20)\\d{2}|\\d{2})(?![\\d/.-])`, 'gi'), (m) => [m[2], Number(m[4]), m[5], m[1]]],
];
const month = (s) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;

/** Every date in a text: { d, m, y or null, wd (0 = Sunday) or null, index, length }. */
export function datesIn(text) {
  const out = [];
  for (const [re, parts] of DATE_SHAPES) {
    for (const hit of text.matchAll(re)) {
      const [d, m, y, wd] = parts(hit);
      let year = y ? Number(String(y).replace(/\D/g, '')) : null;
      if (year !== null && year < 100) year += 2000;
      if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12)) continue;
      if (out.some((o) => hit.index < o.index + o.length && o.index < hit.index + hit[0].length)) continue;
      out.push({ d: Number(d), m, y: year, wd: wd ? WEEKDAYS.indexOf(wd.toLowerCase()) : null, index: hit.index, length: hit[0].length });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/** 2026-12-15 for a date with a year that exists in the calendar, else null. */
export function isoOf(dt) {
  if (!dt?.y) return null;
  const iso = `${dt.y}-${two(dt.m)}-${two(dt.d)}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== iso ? null : iso;
}

export const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/**
 * The year of a date printed without one ("Wed, Dec 30"): the first that puts it on or after the
 * booking date, and on the weekday printed. Without a booking date the year stays open.
 */
export function withYear(dt, ref) {
  if (!dt || dt.y || !ref) return dt;
  const from = Date.parse(`${ref.slice(0, 10)}T00:00:00Z`);
  const first = Number(ref.slice(0, 4));
  for (const y of [first, first + 1]) {
    const iso = isoOf({ ...dt, y });
    if (!iso || Date.parse(`${iso}T00:00:00Z`) < from) continue;
    if (dt.wd !== null && new Date(`${iso}T00:00:00Z`).getUTCDay() !== dt.wd) continue;
    return { ...dt, y, yearAdded: dt.wd === null }; // a printed weekday confirms the year
  }
  return dt;
}

/** The date falls on the weekday printed with it (true when none is printed). */
export function weekdayFits(dt) {
  const iso = isoOf(dt);
  return !iso || dt.wd === null || new Date(`${iso}T00:00:00Z`).getUTCDay() === dt.wd;
}

/** Every time of day in a text, as HH:MM: 15:50 · 09:10 hrs · 3:00 PM · 03 PM · 1550 hrs. */
export function timesIn(text) {
  const out = [];
  const re = /(?<![\d:./-])(?:([01]?\d|2[0-3])\s?:\s?([0-5]\d)(?!\d|:\d)|([01]?\d|2[0-3])\.([0-5]\d)(?=\s*(?:[ap]\.?m|hrs?)\b)|([01]\d|2[0-3])([0-5]\d)(?=\s*hrs?\b)|(1[0-2]|0?[1-9])(?=\s*[ap]\.?m\b))\s*(?:([ap])\.?m\b)?/gi;
  for (const m of text.matchAll(re)) {
    let h = Number(m[1] ?? m[3] ?? m[5] ?? m[7]);
    const min = m[2] ?? m[4] ?? m[6] ?? '00';
    const half = m[8]?.toLowerCase();
    if (half && h >= 1 && h <= 12) h = (h % 12) + (half === 'p' ? 12 : 0);
    // A length of time, not a time of day: "Duration 02:10", "02:10 hours journey".
    if (/(?:duration|travel\s+time|layover|halt|flying\s+time)\W*$/i.test(text.slice(0, m.index))) continue;
    out.push({ hm: `${two(h)}:${min}`, index: m.index, length: m[0].trimEnd().length });
  }
  return out;
}

// ---------------------------------------------------------------- flights and airports

// Three capitals that are words or other codes on tickets, not airports, unless written "(XXX)".
const NOT_AIRPORTS = new Set(`THE AND FOR ARE NOT YOU ALL ANY CAN HAS WAS ITS OUR PER VIA TAX FEE INR USD AED EUR GBP SGD
  THB MYR LKR NPR QAR OMR SAR KWD BHD PNR ADT CHD INF MRS DOB SSR GST PAN KGS MAX MIN NON YES NIL OFF NEW OLD WEB APP ETC DAY
  ONE TWO SIX TEN BAG BED ATR CRS IST UTC GMT ETA ETD OTP LCC TBA TBC REF NET AMT QTY SEQ PAX FLT DEP ARR DUR STD STA BLK
  SEC GRP AGT VAT VEG JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC MON TUE WED THU FRI SAT SUN AIR WAY BUS CAR VIP OTA
  API PDF URL FAQ LTD PVT INC LLC TEL FAX MOB PIN ZIP NOS REG GDS OBC MCO EMD TKT HRS OUT END TOP BOX USE GET SET RUN CID
  UID IFR PRE ADD MID LOW TAG ICE AVL ORG DST NOW HOT CAB ECO FIR SMS UPI CIN PCC IOS NVA NVB NUC ROE`.split(/\s+/));

/**
 * Flight numbers: "AI 919", "6E-2145", "EK564". Text recognition reads AI as "Al" or "A1", and that is
 * put right only when it gives an airline's code: { flight, index, length, fixed }.
 */
export function flightsIn(text) {
  const out = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9])([A-Z0-9][A-Z0-9l|])\s?-?\s?(\d{1,4})(?![\d%])(?!\s?[:./-]\s?\d)(?![A-Za-z])/g)) {
    let code = m[1];
    if (!AIRLINES[code]) code = code.replace(/[l|1]/g, 'I').replace(/^0/, 'O');
    if (!AIRLINES[code]) continue;
    const before = text.slice(Math.max(0, m.index - 14), m.index);
    if (new RegExp(`(?:${MONTH}|terminal|gate|seat|room|row|block|sector|phase|no\\.?)\\W*$`, 'i').test(before)) continue;
    out.push({ code, flight: `${code} ${m[2]}`, index: m.index, length: m[0].length, fixed: code !== m[1] });
  }
  return out;
}

/** Airport codes: "Mumbai (BOM)", "DEL → BOM", "BLR 03:30". strong: written as a code, not only as a word. */
export function airportsIn(text) {
  const out = [];
  const add = (code, index, strong) => {
    if (!AIRPORTS.has(code) || (!strong && NOT_AIRPORTS.has(code)) || out.some((o) => o.index === index)) return;
    out.push({ code, index, strong });
  };
  for (const m of text.matchAll(/\(\s?([A-Z]{3})\s?\)/g)) add(m[1], m.index + m[0].indexOf(m[1]), true);
  for (const m of text.matchAll(/(?<![A-Za-z0-9])([A-Z]{3})(\s*(?:→|➔|✈|-+>?|>|»|\/|to|TO)\s*)([A-Z]{3})(?![A-Za-z0-9])/g)) {
    if (!AIRPORTS.has(m[1]) || !AIRPORTS.has(m[3])) continue;
    add(m[1], m.index, true);
    add(m[3], m.index + 3 + m[2].length, true);
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9])([A-Z]{3})(?![A-Za-z0-9])/g)) add(m[1], m.index, false);
  return out.sort((a, b) => a.index - b.index);
}

// ---------------------------------------------------------------- people

const TITLES = { mr: 'Mr', mrs: 'Mrs', ms: 'Ms', miss: 'Miss', mstr: 'Mstr', master: 'Mstr', dr: 'Dr', prof: 'Prof', mx: 'Mx', smt: 'Smt', shri: 'Shri' };
const TITLE = '(?:Mrs|Mr|Mstr|Master|Miss|Ms|Dr|Prof|Mx|Smt|Shri|MRS|MR|MSTR|MASTER|MISS|MS|DR|PROF|SMT|SHRI)';
const NAME_WORD = "[A-Za-z][A-Za-z'.\\-]*";
const NOT_NAME = /^(?:adults?|child(?:ren)?|infants?|primary|guests?|lead|passengers?|travellers?|tickets?|seats?|male|female|dob|date|age|yrs|years|pnr|details|contact|email|phone|mobile|name|type|status|booking|confirmed|onward|return|from|to|and|with|the|of|in|at|on|rooms?|check|flight|frequent|flyer|meals?|baggage|nationality|passport|gender|sex|price|fare|total|base|tax|amount|extras|no|has|have|is|are|mr|mrs|ms|miss|mstr|master|dr)$/i;

/**
 * People: "Ms ANITA RAJ MEHTA", "SHARMA/RAHUL MR". split says how the last name was told apart:
 * slash (the ticket does it) or last-word (the reader's guess, for the person to check).
 */
export function namesIn(text, { bare = false } = {}) {
  const out = [];
  const add = (index, length, person) => {
    if (!out.some((o) => index < o.index + o.length && o.index < index + length)) out.push({ index, length, ...person });
  };
  // "MEHTA / Aarav Mr": the last name in capitals, the rest as written.
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z])([A-Z][A-Z' -]*)\\s?/\\s?((?:[A-Z][A-Za-z'.-]* ){1,5})(${TITLE})(?![A-Za-z])`, 'g'))) {
    add(m.index, m[0].length, { title: TITLES[m[3].toLowerCase()], first: m[2].trim(), last: m[1].trim(), split: 'slash' });
  }
  const slash = new RegExp(`(?<![A-Za-z])(\\d{1,2}\\.\\s?)?([A-Z][A-Z' -]*[A-Z])\\s?/\\s?([A-Z][A-Z' -]*[A-Z]|[A-Z])(?![a-z])`, 'g');
  for (const m of text.matchAll(slash)) {
    let first = m[3].trim();
    let title = null;
    const spaced = new RegExp(`^(.*?)\\s+(${TITLE})(?:\\s.*)?$`).exec(first);
    const glued = /^([A-Z ]*[A-Z]{2})(MRS|MSTR|MISS|MR|MS)$/.exec(first);
    if (spaced?.[1]) [first, title] = [spaced[1], spaced[2]];
    else if (glued) [first, title] = [glued[1], glued[2]];
    if (!title && !m[1] && !bare) continue;
    add(m.index, m[0].length, { title: TITLES[title?.toLowerCase()] ?? null, first, last: m[2].trim(), split: glued && !spaced ? 'glued' : 'slash' });
  }
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z])(${TITLE})(?![a-z]|TR\\b)\\.?\\s?((?:${NAME_WORD} ?){1,6})`, 'g'))) {
    const words = [];
    for (const w of m[2].trim().split(/\s+/)) {
      if (NOT_NAME.test(w.replace(/[.]$/, ''))) break;
      words.push(w);
    }
    if (!words.length || words.join('').length < 2) continue;
    const last = words.pop();
    const used = text.slice(m.index).indexOf(last, m[1].length) + last.length;
    add(m.index, used, { title: TITLES[m[1].toLowerCase()], first: words.join(' ') || null, last, split: words.length ? 'last-word' : 'one-word' });
  }
  if (bare && !out.length) {
    const words = text.replace(/\(.*?\)|^\d+[.)]?\s*/g, ' ').trim().split(/\s+/);
    if (words.length >= 2 && words.length <= 5 && words.every((w) => new RegExp(`^${NAME_WORD}$`).test(w) && !NOT_NAME.test(w))) {
      add(0, text.length, { title: null, first: words.slice(0, -1).join(' '), last: words[words.length - 1], split: 'last-word' });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

export const nameKey = (p) => `${p.first ?? ''} ${p.last ?? ''}`.toUpperCase().replace(/[^A-Z]+/g, ' ').trim();

/** ADT, CHD or INF when the text says so; null when it does not. */
export function passengerType(text) {
  if (/\bINF(?:ANT)?S?\b|\(\s?I\s?\)/i.test(text)) return 'INF';
  if (/\bCH(?:IL)?D(?:REN)?\b|\bCNN\b|\(\s?C\s?\)/i.test(text)) return 'CHD';
  if (/\bAD(?:UL)?TS?\b|\(\s?A\s?\)/i.test(text)) return 'ADT';
  return null;
}

/** An airline ticket number (098-2145678901) or, for low-cost airlines, the PNR they print as one. */
export function ticketIn(text) {
  const m = /(?<!\d)(\d{3})[- ]?(\d{10})(-\d{1,2})?(?!\d)/.exec(text);
  if (m) return squash(m[0]);
  const code = /(?<![A-Za-z0-9])(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{6,8}(?![A-Za-z0-9])/.exec(text);
  return code?.[0] ?? null;
}

/** A PNR: five to seven letters and digits, not a word of the ticket. */
export function pnrIn(text) {
  const m = /^\W{0,2}([A-Z0-9]{5,7})(?![A-Za-z0-9-]|\.[A-Z0-9])/.exec(text);
  if (!m || !/[A-Z]/.test(m[1])) return null;
  return /^(?:STATUS|NUMBER|DETAIL|TICKET|PASSEN|AIRLINE|AIRPORT|ONWARD|RETURN|BUSINES|ISSUED|PENDING|FLIGHT|AMOUNT|PAYMENT|CLASS|CABIN|CHECK|HOTEL|GUEST|ROOMS?|BOOKED|BOOKING|JOURNEY|ECONOMY|DELHI|MUMBAI|INDIGO|DUBAI|EMAIL|PHONE|ADULT|CHILD|INFANT)$/.test(m[1]) ? null : m[1];
}

// ---------------------------------------------------------------- money and baggage

const CURRENCIES = { '₹': 'INR', RS: 'INR', 'RS.': 'INR', INR: 'INR', $: 'USD', US$: 'USD', '€': 'EUR', '£': 'GBP' };

/** An amount of money: { amount, currency or null }. sure is false when only text recognition's word is there. */
export function amountIn(text) {
  const m = /(?:(₹|INR|Rs\.?|US\$|\$|€|£|[A-Z]{3})\s*)?(?<![\d,.])(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?![\d,%])/i.exec(text);
  if (!m) return null;
  const c = (m[1] ?? '').toUpperCase();
  return { amount: Number(m[2].replace(/,/g, '')), currency: CURRENCIES[c] ?? (/^(?:USD|AED|EUR|GBP|SGD|THB|MYR|QAR|OMR|SAR|KWD|BHD|LKR|NPR|IDR|VND|AUD|CAD|CHF|JPY|HKD|MVR|BDT)$/.test(c) ? c : null) };
}

const QTY = '(\\d{1,2}\\s?(?:kgs?|kilos?|k|pcs?|pieces?)\\b(?:\\s*\\([^)]{1,14}\\))?)';
const tidyBag = (s) => squash(s).replace(/^(\d+)\s?(?:kgs?|kilos?|k)\b/i, '$1 Kg').replace(/(\d+)\s?(?:pcs?|pieces?)\b/i, (_m, n) => `${n} Piece${n === '1' ? '' : 's'}`);
const HOLD = '(?:check(?:ed)?[\\s-]*(?:in)?|hold|registered)(?:\\s*(?:baggage|bags?|luggage))?';
const CABIN = '(?:cabin|hand|carry[\\s-]?on)(?:\\s*(?:baggage|bags?|luggage))?';

/** Check-in and cabin baggage: "Check-in 15 Kg, Cabin 7 Kg", "15 kg Check-in Baggage", "30 kg | 7 Kg". */
export function baggageIn(text, heading = '') {
  const out = { checkin: null, cabin: null };
  const words = `${heading} ${text}`;
  const pair = new RegExp(`${QTY}\\s*(?:[|/,+I]|and)\\s*${QTY}`, 'i').exec(text);
  const holdAt = words.search(new RegExp(HOLD, 'i'));
  const cabinAt = words.search(new RegExp(CABIN, 'i'));
  if (pair && !new RegExp(`${HOLD}|${CABIN}`, 'i').test(text) && holdAt >= 0 && cabinAt >= 0) {
    const [a, b] = [tidyBag(pair[1]), tidyBag(pair[2])];
    return holdAt < cabinAt ? { checkin: a, cabin: b } : { checkin: b, cabin: a };
  }
  // "15 kg Check-in Baggage" or "Check-in Baggage: 15 kg": whichever comes first says how the ticket writes it.
  const qtyFirst = text.search(new RegExp(QTY, 'i')) < text.search(new RegExp(`${HOLD}|${CABIN}`, 'i'));
  for (const [key, label] of [['checkin', HOLD], ['cabin', CABIN]]) {
    const m = new RegExp(qtyFirst ? `${QTY}\\s*(?:of\\s*)?${label}` : `${label}[^\\d|]{0,24}?${QTY}`, 'i').exec(text);
    if (m) out[key] = tidyBag(m[1]);
  }
  if (!out.checkin && !out.cabin) {
    const one = new RegExp(`(?:baggage|luggage)[^\\d]{0,14}${QTY}`, 'i').exec(words);
    if (one) out.checkin = tidyBag(one[1]);
  }
  return out;
}
