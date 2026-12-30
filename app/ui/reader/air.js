// Flights and passengers.
import { AIRLINES } from './airlines.js';
import { AIRPORTS } from './airports.js';
import { cellAt, cellText, confAt, findValues, paragraphs, squash, tablesIn, uniq, xAt } from './layout.js';
import { readOwn } from './own.js';
import { readReceipt } from './receipt.js';
import { HARD, LOW, addDays, airportsIn, baggageIn, datesIn, flightsIn, isoOf, nameKey, namesIn, passengerType, pnrIn, ticketIn, timesIn, weekdayFits, withYear } from './values.js';

const NO_YEAR = 'The ticket prints no year: check it.';
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------- where each flight is printed

/** Times and dates under a "Check-in" or "Boarding" heading are not the flight's. */
function notTheFlights(rows, ri, x) {
  for (let k = ri; k >= 0 && k >= ri - 4 && rows[k].p === rows[ri].p; k -= 1) {
    for (const c of rows[k].cells) {
      const over = k === ri ? c.x0 <= x && x <= c.x1 : Math.abs(c.x0 - x) < 1.5 * rows[k].h;
      if (!over || (k !== ri && (datesIn(c.t).length || timesIn(c.t).length))) continue; // that one has its own time
      if (/^(?:check[\s-]*in(?!.*(?:kg|bag|piece|pcs))|boarding|gate|reporting|booked|booking)\b/i.test(c.t)) return true;
      if (/^(?:depart|arriv|from\b|to\b)/i.test(c.t)) return false;
    }
  }
  return false;
}

function tokensOf(rows) {
  return rows.map((row, k) => {
    const place = (m) => ({ ...m, k, cell: cellAt(row, m.index), x: xAt(row, m.index), y: row.cy, conf: confAt(row, m.index, m.index + (m.length ?? 3)) });
    // "Booked on Tue, 22 Dec 2026, 14:48" is not when it flies.
    const own = (t) => !notTheFlights(rows, k, t.x) && !/\b(?:booked|issued)(?:\s+(?:on|date))?\W[^\n]{0,28}$/i.test(row.text.slice(0, t.index));
    return { codes: airportsIn(row.text).map(place), times: timesIn(row.text).map(place).filter(own), dates: datesIn(row.text).map((date) => ({ ...place({ index: date.index, length: date.length }), date })).filter(own) };
  });
}

/** The rows a flight needs, nearest to its number first: two airports, two times and a date. */
function grow(rows, tokens, anchor, window) {
  const near = [...window].sort((a, b) => Math.abs(rows[a].cy - anchor.y) - Math.abs(rows[b].cy - anchor.y) || b - a);
  const used = [];
  let codes = [];
  let times = 0;
  let dates = 0;
  let far = 0;
  for (const k of near) {
    const t = tokens[k];
    const more = (codes.length < 2 && t.codes.some((c) => !codes.includes(c.code))) || (times < 2 && t.times.length) || (!dates && t.dates.length);
    if (!more) continue;
    used.push(k);
    codes = uniq([...codes, ...t.codes.map((c) => c.code)]);
    times += t.times.length;
    dates += t.dates.length;
    far = Math.max(far, Math.abs(rows[k].cy - anchor.y));
    if (codes.length >= 2 && times >= 2 && dates) break;
  }
  return { used, score: Math.min(codes.length, 2) + Math.min(times, 2) + Math.min(dates, 1) - (0.05 * far) / anchor.h };
}

const total = (blocks) => blocks.reduce((n, b) => n + b.score, 0);

/**
 * One block of rows per flight. A ticket prints the times and airports beside, under or over its flight
 * numbers, the same way for each: the side that finds the most for all of them wins.
 */
function flightBlocks(rows, tokens) {
  const seen = [];
  rows.forEach((row, k) => {
    for (const f of flightsIn(row.text)) seen.push({ ...f, k, y: row.cy, h: row.h, x: xAt(row, f.index), conf: confAt(row, f.index, f.index + f.length) });
  });
  const reach = (a) => rows.map((_r, k) => k).filter((k) => rows[k].p === rows[a.k].p && Math.abs(rows[k].cy - a.y) <= 14 * a.h);
  // Printed more than once (in the baggage table, in the fare rules): the place with the most around it.
  const anchors = [];
  const keyOf = (f) => f.flight.replace(/ 0+/, ' ');
  for (const key of uniq(seen.map(keyOf))) {
    const places = seen.filter((f) => keyOf(f) === key).map((f) => ({ ...f, score: grow(rows, tokens, f, reach(f)).score }));
    const best = places.reduce((a, b) => (b.score > a.score + 0.2 ? b : a));
    if (best.score > 1.5) anchors.push(best);
  }
  if (!anchors.length) return [];
  anchors.sort((a, b) => a.k - b.k || a.x - b.x);
  const windows = [
    (a) => reach(a).filter((k) => anchors.every((b) => b.k === a.k || rows[b.k].p !== rows[k].p || Math.abs(rows[k].cy - a.y) <= Math.abs(rows[k].cy - b.y))),
    (a) => reach(a).filter((k) => k >= a.k && !anchors.some((b) => b.k > a.k && b.k <= k)),
    (a) => reach(a).filter((k) => k <= a.k && !anchors.some((b) => b.k < a.k && b.k >= k)),
  ];
  const best = windows
    .map((window) => anchors.map((a) => ({ anchor: a, ...grow(rows, tokens, a, window(a)) })))
    .reduce((a, b) => (total(b) > total(a) + 0.01 ? b : a));
  // A block also takes the lines under it, up to the next flight: terminals, cabin, baggage.
  return best.map((b) => {
    const own = [...b.used, b.anchor.k];
    const from = Math.min(...own);
    const core = Math.max(...own);
    const next = Math.min(rows.length, ...best.filter((o) => o !== b).map((o) => Math.min(...o.used, o.anchor.k)).filter((k) => k > core));
    let to = core;
    while (to + 1 < next && to < core + 9) to += 1;
    return { ...b, from, core, to };
  });
}

// ---------------------------------------------------------------- one flight

// Printed in one phrase ("Wed, 13 Jan 2027 00:25"), they belong together.
const distance = (a, b, h) => (a.cell === b.cell ? 0 : 1) * (0.1 + Math.abs(a.x - b.x) / (6 * h) + Math.abs(a.y - b.y) / h);
const end = (code) => ({ code: code ?? null, city: null, airport: null, terminal: null });

function readFlight(rows, tokens, block, ref, text) {
  const { anchor, used } = block;
  const h = anchor.h;
  const codes = [];
  for (const c of used.flatMap((k) => tokens[k].codes).sort((a, b) => Number(b.strong) - Number(a.strong) || a.k - b.k || a.x - b.x)) {
    if (codes.length < 2 && !codes.some((o) => o.code === c.code)) codes.push(c);
  }
  const inOrder = (a, b) => (Math.abs(a.x - b.x) > 3 * h ? a.x - b.x : a.k - b.k || a.x - b.x);
  const [from, to] = codes.sort(codes.length === 2 && codes[0].k === codes[1].k ? (a, b) => a.x - b.x : inOrder);
  const times = used.flatMap((k) => tokens[k].times).sort(inOrder);
  const dep = times[0] ?? null;
  const arr = times.length > 1 ? times.at(-1) : null;
  const lines = (last) => rows.slice(block.from, last + 1).map((r) => r.text).join('\n');
  const near = lines(block.core);
  const wide = lines(block.to);

  const dates = tokens.slice(block.from, block.core + 1).flatMap((t) => t.dates).map((t) => ({ ...t, day: withYear(t.date, ref) }));
  const nearest = (t) => t && dates.reduce((best, d) => (!best || distance(d, t, h) < distance(best, t, h) - 0.01 ? d : best), null);
  const depDay = nearest(dep);
  const arrDay = nearest(arr);
  const depDate = isoOf(depDay?.day);
  let arrDate = arrDay && arrDay !== depDay ? isoOf(arrDay.day) : null;
  if (!arrDate && depDate && dep && arr) {
    // One date is printed: the same day, or later when the ticket says so (+1).
    const later = /\+\s?([12])\b(?!\d)/.exec(near)?.[1] ?? (/\bnext\s+day\b/i.test(near) ? 1 : null);
    if (later) arrDate = addDays(depDate, Number(later));
    else if (arr.hm >= dep.hm) arrDate = depDate;
  }

  const notes = {};
  const hard = { flight: anchor.fixed ? { conf: 0 } : anchor, from, to, dep, arr };
  for (const [field, t] of Object.entries(hard)) if (t && t.conf < LOW) notes[field] = HARD;
  if (depDay?.day.yearAdded) notes.dep = NO_YEAR;
  if (depDay && (!weekdayFits(depDay.day) || depDay.conf < LOW)) notes.dep = HARD;
  if (arrDay && (!weekdayFits(arrDay.day) || arrDay.conf < LOW)) notes.arr = HARD;
  if (dep && !depDate) notes.dep = `${dep.hm}: set the date.`;
  if (arr && !arrDate) notes.arr = `${arr.hm}: set the date.`;

  const seg = {
    id: null,
    airline: airlineName(anchor.code, near) ?? airlineName(anchor.code, text),
    flight: anchor.flight,
    operated_by: /\boperated\s+by\s*:?\s*([A-Z][A-Za-z.&' -]{2,40}?)(?=\s{2}|\s*(?:$|[\n,;|(])| - )/im.exec(wide)?.[1] ?? null,
    aircraft: /\b(?:Boeing|Airbus)\s?[A-Z]?\d{3}[\w-]*|\bA3[0-5]\d(?:-?\d{3})?(?:\s?neo)?\b|\bB7[0-9]7(?:-\d\w*)?\b|\bATR\s?\d{2}(?:-\d{3})?\b/i.exec(wide)?.[0] ?? null,
    from: end(from?.code),
    to: end(to?.code),
    dep: depDate && dep ? `${depDate}T${dep.hm}` : null,
    arr: arrDate && arr ? `${arrDate}T${arr.hm}` : null,
    duration: durationIn(near) ?? durationIn(wide),
    stops: /\bnon[\s-]?stop\b/i.test(wide) ? 0 : null,
    cabin: cabinIn(near) ?? cabinIn(wide),
    baggage: baggageIn(wide),
    status: null,
  };
  describeEnds(rows, block, seg, h);
  return { seg, notes, k: anchor.k, loose: { dep, arr } };
}

function airlineName(code, text) {
  for (const name of AIRLINES[code] ?? []) {
    if (new RegExp(`(?<![A-Za-z])${escape(name)}(?![A-Za-z])`, 'i').test(text)) return name;
  }
  return null;
}

function durationIn(text) {
  for (const part of text.split(/\n| {2,}/)) {
    if (/layover|connect|halt|check[\s-]*in|before|prior/i.test(part)) continue;
    const m = /(?<!\d)(\d{1,2})\s?h(?:ou)?(?:rs?)?\.?\s?:?\s?(\d{1,2})\s?m(?:ins?|inutes)?\b/i.exec(part);
    if (m) return `${m[1]}h ${m[2]}m`;
  }
  return null;
}

/** The cabin, from a short label ("Economy Class"), not from a sentence about cabins. */
function cabinIn(text) {
  const m = text.split(/\n| {2,}/).filter((part) => part.length <= 40).map((part) => /\b(premium\s+economy|economy|business|first)(?:\s+class)?\b/i.exec(part)).find((hit) => hit && (hit[1].length > 5 || /class/i.test(hit[0])));
  return m ? squash(m[1]).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : null;
}

/** City, airport and terminal of both ends: each belongs to the airport code printed nearest to it. */
function describeEnds(rows, block, seg, h) {
  const marks = [];
  const last = rows.findLastIndex((r, k) => k <= block.to && r.p === rows[block.from].p);
  for (let k = block.from; k <= last; k += 1) {
    for (const c of airportsIn(rows[k].text)) {
      const side = c.code === seg.from.code ? 'from' : c.code === seg.to.code ? 'to' : null;
      if (side) marks.push({ side, k, x: xAt(rows[k], c.index), y: rows[k].cy, index: c.index });
    }
  }
  if (!marks.length) return;
  // What describes an airport stands on its line or under it, rarely over it.
  const owner = (x, y) => marks
    .map((m) => ({ side: m.side, d: Math.abs(m.x - x) / (4 * h) + (y >= m.y - 0.6 * h ? Math.abs(y - m.y) / (2 * h) : (3 * Math.abs(y - m.y)) / h) }))
    .reduce((a, b) => (b.d < a.d ? b : a));

  for (const m of marks) {
    if (seg[m.side].city) continue;
    const row = rows[m.k];
    // "Mumbai (BOM)" · "NMI, Navi Mumbai" · "BOM Mumbai" · the city alone on the line over the code
    const city = /([A-Z][A-Za-z.'-]*(?: [A-Z][A-Za-z.'-]*){0,2})\s?\(\s?$/.exec(row.text.slice(0, m.index))?.[1]
      ?? /^[A-Z]{3}\s?[,-]\s?([A-Z][A-Za-z.'-]+(?: [A-Z][A-Za-z.'-]+){0,2})(?=\s{2}|$|,)/.exec(row.text.slice(m.index))?.[1]
      ?? /^[A-Z]{3} ((?!(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Non|On|To|Dep|Arr|Economy|Business|Premium|First|Confirmed)\w*\b)[A-Z][a-z]{2,}(?: [A-Z][a-z]+){0,2})(?=\s{2}|$)/.exec(row.text.slice(m.index))?.[1];
    if (city) {
      if (!/airport|intnl|terminal/i.test(city)) seg[m.side].city = city;
      continue;
    }
    const cell = cellAt(row, m.index);
    // "DEL to BLR" in one piece: what stands over it is neither's city.
    if (marks.some((o) => o.k === m.k && o.side !== m.side && cellAt(row, o.index) === cell)) continue;
    for (const k of [m.k - 1, m.k - 2]) {
      if (!rows[k] || rows[k].p !== row.p || row.y0 - rows[k].y1 > h) break;
      const over = rows[k].cells.find((c) => Math.min(c.x1, cell.x1) > Math.max(c.x0, cell.x0) && /^[A-Z][a-z]+(?: [A-Z][a-z]+){0,2}$/.test(c.t));
      if (over && !cabinIn(over.t) && !namesIn(over.t).length && !Object.values(AIRLINES).flat().includes(over.t)) {
        seg[m.side].city = over.t;
        break;
      }
    }
  }

  for (let k = block.from; k <= last; k += 1) {
    for (const cell of rows[k].cells) {
      const middle = (cell.x0 + cell.x1) / 2;
      const t = /\bterminal\s*[-:]?\s*(T?\s?\d[A-Z]?|[A-Z])(?![A-Za-z])|\bT\s?-?(\d[A-Z]?)\b/i.exec(cell.t);
      if (t && !/layover|change/i.test(cell.t)) {
        const value = (t[1] ?? t[2]).toUpperCase().replace(/\s|^T(?=\s?\d)/g, '');
        const near = owner(cell.x1 - cell.x0 > 20 * h ? cell.x0 + ((cell.x1 - cell.x0) * t.index) / cell.t.length : (cell.x0 + middle) / 2, rows[k].cy);
        if (near.d < 9) seg[near.side].terminal ??= /^\d/.test(value) ? `T${value}` : value;
      }
      const rest = /^(?:(?:International|Domestic|Int'?l\.?) )?Airport\b/.exec(cell.t)?.[0];
      const name = rest ? overAirport(rows[k - 1], cell, h, rest) : /([A-Z][A-Za-z.'-]*(?: [A-Z][A-Za-z.'-]*)* Airport)\b/.exec(cell.t)?.[1];
      if (name && !/terminal/i.test(name)) seg[owner(middle, rows[k].cy).side].airport ??= name;
    }
  }
}

/** "Kempegowda International" / "Airport Bengaluru Terminal", "Chhatrapati Shivaji Maharaj" / "International Airport": both lines. */
function overAirport(row, cell, h, rest) {
  const above = row?.cells.find((c) => Math.min(Math.abs(c.x0 - cell.x0), Math.abs(c.x1 - cell.x1)) < 0.5 * h && /^[A-Z][A-Za-z.' -]+$/.test(c.t));
  return above ? `${above.t} ${rest}` : null;
}

// ---------------------------------------------------------------- GDS lines

/** "2  AI 101 Y 15DEC 2 DELBOM HK1  0600 0815" (Amadeus, Galileo, Sabre): exact, by position. */
function gdsFlights(rows, ref) {
  const LINE = /(?<![A-Z0-9])([A-Z0-9]{2})\s?(\d{1,4})\s?([A-Z])\s+(\d{1,2}[A-Z]{3})(?:\d{2})?\s+(?:[1-7]\s+)?\*?([A-Z]{3})\s?([A-Z]{3})\*?\s*([A-Z]{2})\d{0,2}\s+(?:[A-Z0-9]\s+)?(\d{4})\s+(\d{4})(?:\s?\+(\d))?(?:\s+(\d{1,2}[A-Z]{3}))?/;
  const hm = (s) => `${s.slice(0, 2)}:${s.slice(2)}`;
  const out = [];
  rows.forEach((row, k) => {
    const m = LINE.exec(row.text);
    if (!m || !AIRLINES[m[1]] || !AIRPORTS.has(m[5]) || !AIRPORTS.has(m[6])) return;
    const day = withYear(datesIn(m[4])[0], ref);
    const depDate = isoOf(day);
    let arrDate = null;
    if (m[11]) arrDate = isoOf(withYear(datesIn(m[11])[0], ref));
    else if (depDate && m[10]) arrDate = addDays(depDate, Number(m[10]));
    else if (m[9] >= m[8]) arrDate = depDate;
    const notes = {};
    if (day?.yearAdded) notes.dep = NO_YEAR;
    if (!depDate) notes.dep = `${hm(m[8])}: set the date.`;
    if (!arrDate) notes.arr = `${hm(m[9])}: set the date.`;
    out.push({
      seg: {
        id: null, airline: null, flight: `${m[1]} ${m[2]}`, operated_by: null, aircraft: null, from: end(m[5]), to: end(m[6]),
        dep: depDate ? `${depDate}T${hm(m[8])}` : null, arr: arrDate ? `${arrDate}T${hm(m[9])}` : null,
        duration: null, stops: null, cabin: null, rbd: m[3], baggage: { checkin: null, cabin: null }, status: null,
      },
      notes,
      confirmed: /^(?:HK|KK|TK|HS|RR|SS)$/.test(m[7]),
      k,
    });
  });
  return out;
}

// ---------------------------------------------------------------- journeys

const hoursBetween = (a, b) => (Date.parse(`${b}:00Z`) - Date.parse(`${a}:00Z`)) / 3600000;

/** A connecting flight printed without its date leaves on the day the flight before it lands. */
function followOn(prev, { seg, notes, loose }) {
  if (!prev?.seg.arr || seg.dep || !loose.dep || !prev.seg.to.code || prev.seg.to.code !== seg.from.code) return;
  const [day, time] = prev.seg.arr.split('T');
  if (loose.dep.hm < time) return;
  seg.dep = `${day}T${loose.dep.hm}`;
  notes.dep = 'Taken from the flight before it: check the date.';
  if (loose.arr && loose.arr.hm >= loose.dep.hm) {
    seg.arr = `${day}T${loose.arr.hm}`;
    delete notes.arr;
  }
}

/** A flight that leaves from where the last one landed, within a day, connects; any other starts a journey. */
function journeysOf(flights) {
  const journeys = [];
  for (const s of flights.map((f) => f.seg).sort((a, b) => (a.dep && b.dep ? a.dep.localeCompare(b.dep) : 0))) {
    const journey = journeys.at(-1);
    const last = journey?.segments.at(-1);
    const wait = last?.arr && s.dep ? hoursBetween(last.arr, s.dep) : 0;
    const home = journey?.segments[0].from.code === s.to.code;
    if (last?.to.code && last.to.code === s.from.code && !home && wait >= 0 && wait <= 24) journey.segments.push(s);
    else journeys.push({ label: null, segments: [s] });
  }
  return { journeys, ...nameJourneys(journeys) };
}

/** Names the journeys and numbers their flights, in the order given: { type, trip_type } */
export function nameJourneys(journeys) {
  const start = journeys[0].segments[0].from.code;
  const isReturn = journeys.length === 2 && start && start === journeys[1].segments.at(-1).to.code;
  journeys.forEach((j, i) => (j.label = journeys.length === 1 ? 'Onward' : isReturn ? ['Onward', 'Return'][i] : `Journey ${i + 1}`));
  journeys.flatMap((j) => j.segments).forEach((s, i) => (s.id = `S${i + 1}`));
  if (journeys.length === 1) return { type: 'AIR_ONEWAY', trip_type: 'One way' };
  return isReturn ? { type: 'AIR_RETURN', trip_type: 'Return' } : { type: 'AIR_MULTICITY', trip_type: 'Multi-city' };
}

// ---------------------------------------------------------------- passengers

const WHO = "(?:passengers?|travell?ers?|guests?|pax)(?:'s|\\(s\\))?";
const COLUMNS = [
  ['name', new RegExp(`^(?:s\\.?\\s?no\\.?\\s*)?(?:${WHO}\\s*)?(?:full\\s+)?names?(?:\\(s\\))?$|^${WHO}(?:\\s+details)?$|^names?\\s+of\\s+(?:the\\s+)?${WHO}$`, 'i')],
  ['type', /^(?:pax\s*|passenger\s*)?type$/i],
  ['ticket', /^e?-?\s?ticket(?:\s*(?:no\.?|numbers?|#))?$/i],
  ['pnr', /^(?:airline\s+)?pnr(?:\s*(?:no\.?|number))?$/i],
  ['seat', /^seats?(?:\s*(?:no\.?|numbers?))?$/i],
  ['dob', /^(?:date\s+of\s+birth|d\.?o\.?b\.?)$/i],
  ['ff', /^(?:frequent\s+fl[yi]er|ff|ffn)(?:\s*(?:no\.?|number|#))?$/i],
  ['meal', /^meals?$/i],
  ['bag', /^\(?(?:check[\s-]*in.*cabin|cabin.*check[\s-]*in|(?:check[\s-]*in\s+)?baggage.{0,34}|luggage)\)?$/i],
  ['other', /^(?:sectors?|status|add\s?ons?|gender|age|class|fare|passport.*|issued\s+by.*|#|s\.?\s?no\.?)$/i],
];

/** People met more than once (one table per flight) become one: the fuller name, and all their tickets and seats. */
function addPerson(people, p) {
  const words = nameKey(p).split(' ').filter(Boolean);
  if (!words.length) return;
  const same = people.find((q) => {
    const other = nameKey(q).split(' ');
    return words.every((w) => other.includes(w)) || other.every((w) => words.includes(w));
  });
  if (!same) {
    people.push({ tickets: [], seats: [], meals: [], ...p });
    return;
  }
  if (words.length > nameKey(same).split(' ').length) Object.assign(same, { first: p.first, last: p.last, split: p.split });
  for (const k of ['title', 'type', 'dob', 'ff', 'bag']) same[k] ??= p[k];
  for (const k of ['tickets', 'seats', 'meals']) same[k].push(...(p[k] ?? []));
}

function peopleInTables(rows) {
  const people = [];
  for (const table of tablesIn(rows, COLUMNS, 'name')) {
    const heading = rows.slice(Math.max(0, table.row - 1), table.row + 2).map((r) => r.text).join(' ');
    const records = table.records.flatMap(splitPeople);
    for (const rec of records) {
      const text = cellText(rec.cells.name);
      // A name without a title counts when its line has more of the table's columns, or is the first.
      const bare = Object.keys(rec.cells).length > 1 || (table.kinds.size === 1 && rec === records[0]);
      const who = namesIn(text, { bare })[0];
      if (!who || who.index > 6) continue;
      const seat = /(?<![A-Z0-9])(\d{1,2}[A-K])(?![A-Z0-9])/.exec(cellText(rec.cells.seat))?.[1];
      const meal = cellText(rec.cells.meal);
      const ff = cellText(rec.cells.ff);
      const ticket = ticketIn(cellText(rec.cells.ticket));
      const bag = baggageIn(cellText(rec.cells.bag ?? rec.cells.other), heading);
      addPerson(people, {
        ...who,
        type: passengerType(cellText(rec.cells.type)) ?? passengerType(text),
        tickets: ticket ? [ticket] : [],
        dob: isoOf(datesIn(cellText(rec.cells.dob))[0]),
        ff: /^(?=.*\d)[A-Z0-9 -]{6,20}$/i.test(ff) ? ff : null,
        seats: seat ? [{ value: seat, k: table.row, sector: cellText(rec.cells.seat) }] : [],
        meals: /[a-z]{3}/i.test(meal) && !/^(?:none|no\b)/i.test(meal) ? [{ value: meal, k: table.row }] : [],
        bag: bag.checkin || bag.cabin ? bag : null,
        conf: Math.min(100, ...(rec.cells.name ?? []).flatMap((c) => c.conf.map(([, , v]) => v))),
      });
    }
  }
  return people;
}

/** A table without space between its lines: each line that names a person starts a record of its own. */
function splitPeople(rec) {
  const names = rec.cells.name ?? [];
  const lines = uniq(names.map((c) => c.y0));
  const titled = namesIn(cellText(names)).length;
  const full = Object.entries(rec.cells).some(([kind, cells]) => !['name', 'other'].includes(kind) && uniq(cells.map((c) => c.y0)).length >= lines.length);
  if (lines.length < 2 || (titled ? titled < 2 : !full)) return [rec];
  const starts = lines.filter((y) => !titled || namesIn(cellText(names.filter((c) => c.y0 === y))).length);
  if (starts.length < 2) return [rec];
  const half = names[0].h / 2;
  return starts.map((y, i) => {
    const inside = (c) => (i === 0 || c.y0 >= y - half) && (i === starts.length - 1 || c.y0 < starts[i + 1] - half);
    return { rows: rec.rows, cells: Object.fromEntries(Object.entries(rec.cells).map(([k, cs]) => [k, cs.filter(inside)]).filter(([, cs]) => cs.length)) };
  });
}

function peopleInText(rows) {
  const people = [];
  for (const [k, row] of rows.entries()) {
    if (/\b(?:dear|regards|agent|booked\s+by|contact|emergency|support)\b/i.test(row.text) && !/passenger|travell?er/i.test(row.text)) continue;
    const found = namesIn(row.text);
    found.forEach((n, i) => {
      const rest = row.text.slice(n.index + n.length, found[i + 1]?.index);
      const ticket = ticketIn(rest);
      const seat = /\bseat\W{0,3}(\d{1,2}[A-K])\b/i.exec(rest)?.[1];
      addPerson(people, { ...n, type: passengerType(rest.slice(0, 24)), tickets: ticket ? [ticket] : [], seats: seat ? [{ value: seat, k }] : [], conf: confAt(row, n.index, n.index + n.length) });
    });
  }
  return people;
}

function readPassengers(rows, flights) {
  const inTables = peopleInTables(rows);
  const people = inTables.length ? inTables : peopleInText(rows);
  // Ticket numbers printed on their own: one per passenger, in the passengers' order.
  if (people.length && people.every((p) => !p.tickets.length)) {
    const tickets = uniq(findValues(rows, /\be?-?\s?tickets?\s*(?:no\.?|numbers?|#)/i, (t) => /^\d{3}[- ]?\d{10}(?!\d)/.exec(t)?.[0]).map((v) => v.value));
    if (tickets.length === people.length) tickets.forEach((t, i) => people[i].tickets.push(t));
  }
  // A seat or meal belongs to the flight its sector names, else to the flight printed over the table,
  // when there is a table for each. One list under several flights does not say which it means.
  const flightOf = (at, list) => flights.find(({ seg }) => at.sector && seg.from.code && at.sector.includes(seg.from.code) && at.sector.includes(seg.to.code))
    ?? (flights.length === 1 ? flights[0] : uniq(list.map((o) => o.k)).length > 1 ? flights.findLast((f) => f.k < at.k) : null);
  const perFlight = (list) => {
    const out = {};
    for (const at of list) {
      const id = flightOf(at, list)?.seg.id;
      if (id) out[id] ??= at.value;
    }
    return Object.keys(out).length ? out : null;
  };
  return people.map((p) => {
    const tickets = uniq(p.tickets);
    const person = { title: p.title ?? null, first: p.first ?? null, last: p.last, type: p.type ?? null, dob: p.dob ?? null, eticket: tickets.length > 1 ? tickets : (tickets[0] ?? null), ff: p.ff ?? null };
    const seats = perFlight(p.seats);
    const meals = perFlight(p.meals);
    if (seats) person.seats = seats;
    if (meals) person.meals = meals;
    return { person, bag: p.bag, split: p.split, conf: p.conf };
  });
}

// ---------------------------------------------------------------- the ticket

const PNR = /\b(?:airline\s+)?(?:pnr(?!\w)(?:\s*(?:no\.?|number|code))?|booking\s+ref(?:erence)?(?:\s*(?:no\.?|number|code))?|reservation\s+(?:code|number|no\.?)|record\s+locator|confirmation\s+(?:code|number|no\.?))/i;

/** Each code once. Two readings of one code, a letter apart, count as one: the surer reading. */
function surestCodes(found) {
  const out = [];
  const near = (a, b) => a === b || (a.length > 4 && (a.startsWith(b) || b.startsWith(a))) || (a.length === b.length && [...a].filter((c, i) => c !== b[i]).length === 1);
  for (const f of found) {
    const i = out.findIndex((o) => near(o.value, f.value) && (o.value === f.value || Math.min(o.conf, f.conf) < LOW));
    if (i < 0) out.push(f);
    else if (f.conf > out[i].conf) out[i] = f;
  }
  return out;
}

/** "Non-refundable" only where the ticket says it of the fare: not "may be non-refundable", nor of a fee or a no-show. */
function refundableIn(rows) {
  const said = rows.some((r) => /\bnon[\s-]?refundable\b/i.test(r.text) && !/\b(?:may|might|could|if|unless|partial(?:ly)?|no[\s-]?shows?|fees?|charges?|seats?|meals?|add[\s-]?ons?|deposit)\b/i.test(r.text));
  return said ? 'Non-refundable' : null;
}

/** The ticket's own conditions, where it writes them out: "Cancellation: ₹3,500 per passenger. Date change: …". */
function fareRules(rows) {
  const out = { cancellation: [], change: [] };
  const LABEL = /(?<=^|[.;]\s)(cancell?ation|(?:date\s+)?change|re-?schedul(?:e|ing))(?:\s+(?:charges?|fees?|penalty|policy))?\s*:\s*/gi;
  for (const { t } of paragraphs(rows)) {
    const labels = [...t.matchAll(LABEL)];
    labels.forEach((m, i) => {
      const said = squash(t.slice(m.index + m[0].length, labels[i + 1]?.index));
      if (said.length >= 12 && /\d|refund|charge|fee|allowed|permitted/i.test(said)) out[/^cancel/i.test(m[1]) ? 'cancellation' : 'change'].push(said);
    });
  }
  return { cancellation: uniq(out.cancellation), change: uniq(out.change) };
}

/** The air part of the booking, or null when the document has no flight. mark(path, note) flags doubts. */
export function readAir(rows, ref, mark) {
  const text = rows.map((r) => r.text).join('\n');
  const receipt = readOwn(rows) ?? readReceipt(rows);
  let flights = receipt?.flights ?? gdsFlights(rows, ref);
  if (!flights.length) {
    const tokens = tokensOf(rows);
    flights = flightBlocks(rows, tokens).map((b) => readFlight(rows, tokens, b, ref, text));
    flights.forEach((f, i) => followOn(flights[i - 1], f));
    // Less than two airports, or one with a date and time, is a number that only looks like a flight.
    flights = flights.filter(({ seg }) => seg.from.code && (seg.to.code || seg.dep));
  }
  if (!flights.length) return null;

  const { journeys, type, trip_type } = journeysOf(flights);
  const segments = journeys.flatMap((j) => j.segments);
  const passengers = receipt?.passengers ?? readPassengers(rows, flights);
  // Printed once for the whole ticket: from its short labels, not from the sentences of its rules.
  const short = rows.flatMap((r) => r.cells.map((c) => c.t)).filter((t) => t.length <= 60).join('\n');
  const none = segments.every((s) => !s.baggage.checkin && !s.baggage.cabin);
  const bag = passengers.find((p) => p.bag)?.bag ?? (none ? baggageIn(short) : null);
  if (bag) for (const s of segments) s.baggage = { checkin: s.baggage.checkin ?? bag.checkin, cabin: s.baggage.cabin ?? bag.cabin };
  const cabin = !receipt && segments.every((s) => !s.cabin) && cabinIn(short);
  if (cabin) for (const s of segments) s.cabin = cabin;

  const locator = /^\s*RP\/.*\s([A-Z0-9]{6})\s*$/m.exec(text)?.[1]; // the header line of a GDS booking
  const pnrs = receipt?.pnr ? [{ value: receipt.pnr, conf: 100 }] : surestCodes([...(locator ? [{ value: locator, conf: 100 }] : []), ...findValues(rows, PNR, pnrIn)]);
  const codes = pnrs.map((p) => p.value);
  const tickets = uniq(passengers.flatMap((p) => p.person.eticket ?? []));
  if (!codes.length && tickets.length === 1 && /^[A-Z0-9]{6}$/.test(tickets[0])) {
    // Low-cost airlines and some portals print the PNR as the ticket number.
    codes.push(tickets[0]);
    mark(['air', 'pnr'], 'Taken from the ticket number: check it.');
  } else if (!codes.length) mark(['air', 'pnr'], 'Not found: type it from the ticket.');
  else if (pnrs[0].conf < LOW) mark(['air', 'pnr'], HARD);
  if (codes.length > 1 && codes.length === journeys.length) journeys.slice(1).forEach((j, i) => (j.pnr = codes[i + 1]));

  journeys.forEach((j, ji) => j.segments.forEach((s, si) => {
    for (const [field, note] of Object.entries(flights.find((f) => f.seg === s).notes)) {
      mark(['air', 'journeys', ji, 'segments', si, field, ...(field === 'from' || field === 'to' ? ['code'] : [])], note);
    }
  }));
  passengers.forEach((p, i) => {
    if (p.conf < LOW) mark(['air', 'passengers', i, 'last'], HARD);
    else if (p.split === 'glued') mark(['air', 'passengers', i, 'last'], 'Name and title are printed as one word: check them.');
    else if (p.split === 'order') mark(['air', 'passengers', i, 'last'], 'Check which part is the last name.');
  });

  return {
    type,
    air: {
      pnr: codes[0] ?? null,
      status: flights.every((f) => f.confirmed) ? 'CONFIRMED' : null,
      trip_type,
      international: null,
      passengers: passengers.map((p) => p.person),
      journeys,
      rules: { refundable: receipt?.refundable ?? refundableIn(rows), ...fareRules(rows) },
      info: [],
    },
  };
}
