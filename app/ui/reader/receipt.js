// The airlines' own "Electronic ticket itinerary / receipt" (Air India's; written from one real sample).
// It prints no airport codes beside the places: they are in its fare calculation line.
import { AIRLINES } from './airlines.js';
import { AIRPORTS } from './airports.js';
import { confAt, squash, xAt } from './layout.js';
import { datesIn, flightsIn, isoOf, passengerType, timesIn } from './values.js';

const TITLES = { MR: 'Mr', MRS: 'Mrs', MS: 'Ms', MISS: 'Miss', MSTR: 'Mstr', DR: 'Dr', PROF: 'Prof' };
const TWO_WORDS = /^(?:NEW|NAVI|PORT|KUALA|HONG|ABU|SAN|LOS|LAS|SAO|TEL|SRI|RAS|ADDIS)\s/i;

/** "PASSENGER: MEHTA AARAV MR (ADT)": last name, first names, title, as airlines print them. */
function people(rows) {
  const out = [];
  rows.forEach((row, k) => {
    const m = /^PASSENGER:\s*([A-Z][A-Z' /-]+?)\s*(?:\((ADT|CHD|INF)\))?(?=\s{2}|$)/.exec(row.text);
    if (!m) return;
    const words = m[1].split(/[\s/]+/).filter(Boolean);
    const title = TITLES[words.at(-1)] ?? null;
    if (title) words.pop();
    const near = rows.slice(k, k + 6).map((r) => r.text).join('\n');
    const eticket = /TICKET\s+NUMBER:?\s*(\d{3}[ -]?\d{10})(?!\d)/i.exec(near)?.[1] ?? null;
    if (out.some((p) => p.person.eticket === eticket && p.person.last === words[0])) return;
    out.push({
      person: { title, first: words.slice(1).join(' ') || null, last: words[0], type: passengerType(m[2] ?? '') ?? null, dob: null, eticket, ff: null },
      bag: null,
      // Which words are the last name is plain with two of them only.
      split: words.length > 2 ? 'order' : 'title',
      conf: confAt(row, 0, m[0].length),
    });
  });
  return out;
}

/** "DEL AI X/BOM AI IXL21.93NUC…" → DEL, BOM, IXL. */
function fareRoute(text) {
  const line = /Fare\s+Calculation:?\s*([\s\S]{0,300})/i.exec(text)?.[1];
  const start = line && /^(?:I-)?([A-Z]{3})(?=\s)/.exec(line);
  if (!start) return [];
  const codes = [start[1]];
  // Text recognition reads the airline "AI" as "Al" or "A1".
  const next = /\s+(?:[A-Z][A-Zl0-9]|\d[A-Z])\s+(?:[A-Z]\/)*([A-Z]{3})(?:[\d.]+(?:NUC|INR)?)?/y;
  next.lastIndex = start[0].length;
  for (let m = next.exec(line); m; m = next.exec(line)) codes.push(m[1]);
  return codes;
}

const place = (text) => {
  const words = squash(text).split(' ');
  const n = TWO_WORDS.test(text) ? 2 : 1;
  return { city: words.slice(0, n).join(' ') || null, airport: words.slice(n).join(' ') || null };
};

/** A line cut in two where the "To" column starts. */
function halves(row, toX) {
  let cut = row.text.length;
  let best = 3 * row.h;
  for (const m of row.text.matchAll(/(?<=^|\s)\S/g)) {
    const off = Math.abs(xAt(row, m.index) - toX);
    if (off < best) [best, cut] = [off, m.index];
  }
  if (best === 3 * row.h) cut = xAt(row, 0) > toX ? 0 : row.text.length;
  return [row.text.slice(0, cut).trim(), row.text.slice(cut).trim()];
}

/** rows → { flights, passengers } or null when the document is not such a receipt. */
export function readReceipt(rows) {
  const text = rows.map((r) => r.text).join('\n');
  if (!/ELECTRONIC\s+TICKET\s+ITINERARY/i.test(text)) return null;
  const passengers = people(rows);
  const heads = rows.map((r, k) => (/^From\s+To\s+Flight\s+Departure\s+Arrival/i.test(squash(r.text)) ? k : -1)).filter((k) => k >= 0);
  if (!passengers.length || !heads.length) return null;

  const flights = [];
  for (const head of heads) {
    const toX = rows[head].cells.find((c) => /^To\b/i.test(c.t))?.x0;
    if (toX === undefined) return null;
    const starts = [];
    for (let k = head + 1; k < rows.length && !/^(?:PAYMENT|FARE)\s+DETAILS|^PASSENGER:/i.test(rows[k].text); k += 1) {
      if (flightsIn(rows[k].text).length && timesIn(rows[k].text).length === 2) starts.push(k);
    }
    const last = rows.findIndex((r, k) => k > head && /^(?:PAYMENT|FARE)\s+DETAILS|\(1\)\s*OK\s*=/i.test(r.text));
    starts.forEach((k, i) => {
      const block = rows.slice(k, starts[i + 1] ?? (last > k ? last : k + 9));
      const details = block.findIndex((r) => /^Class\b/i.test(r.text));
      const top = block.slice(0, details < 0 ? 2 : details);
      const said = (label) => {
        const re = new RegExp(`(?:^|\\s)${label}\\s*(?:\\(\\d\\))?\\s*:\\s*(.+?)(?=\\s{2}|$)`, 'im');
        return squash(re.exec(block.map((r) => r.text).join('\n'))?.[1] ?? '') || null;
      };
      const flight = flightsIn(block[0].text)[0];
      const times = timesIn(block[0].text);
      const dates = top.flatMap((r) => datesIn(r.text)).map(isoOf);
      const names = ['', ''];
      const terminals = [null, null];
      top.forEach((r, n) => {
        const stop = n ? datesIn(r.text)[0]?.index ?? r.text.length : flight.index;
        halves(r, toX).forEach((half, side) => {
          const from = side ? r.text.lastIndexOf(half) : 0;
          const own = half.slice(0, Math.max(0, stop - from)).trim();
          const t = /Terminal:?\s*(\w+)/i.exec(own);
          if (t) terminals[side] = t[1];
          names[side] += ` ${own.replace(/Terminal:?\s*\w+/i, '')}`;
        });
      });
      const clock = /^(\d{1,2}):(\d{2})$/.exec(said('Flight duration') ?? '');
      const bag = /^\d+\s*(?:KG|PC)S?$/i.exec(said('Baggage') ?? '')?.[0];
      const seg = {
        id: null, airline: AIRLINES[flight.code]?.[0] ?? said('Marketed by'), flight: flight.flight, operated_by: said('Operated by'), aircraft: null,
        from: { code: null, ...place(names[0]), terminal: terminals[0] }, to: { code: null, ...place(names[1]), terminal: terminals[1] },
        dep: dates[0] ? `${dates[0]}T${times[0].hm}` : null, arr: dates[1] ? `${dates[1]}T${times[1].hm}` : null,
        duration: clock ? `${Number(clock[1])}h ${clock[2]}m` : null, stops: null, cabin: null, rbd: said('Class'), fare_basis: said('Fare basis'),
        baggage: { checkin: bag ? bag.replace(/(\d)\s*(?=[A-Z])/i, '$1 ').replace(/kg/i, 'Kg') : null, cabin: null }, status: null,
      };
      if (seg.operated_by && seg.airline && seg.operated_by.toUpperCase() === seg.airline.toUpperCase()) seg.operated_by = null;
      // Another passenger's receipt repeats the same flights.
      if (!flights.some((f) => f.seg.flight === seg.flight && f.seg.dep === seg.dep)) flights.push({ seg, notes: {}, confirmed: /^(?:OK|HK)$/i.test(said('Booking status') ?? ''), k: head });
    });
  }
  if (!flights.length) return null;
  flights.forEach((f, i) => (f.seg.id = `S${i + 1}`));
  // The codes only when the fare line has one for every stop of this ticket.
  const codes = fareRoute(text);
  if (codes.length === flights.length + 1 && codes.every((c) => AIRPORTS.has(c))) flights.forEach(({ seg }, i) => ([seg.from.code, seg.to.code] = [codes[i], codes[i + 1]]));
  // One letter wrong can still be an airport (IXI, IXL), so codes from a picture are for the person to compare.
  if (rows.some((r) => r.ocr)) for (const f of flights) if (f.seg.from.code) f.notes.from = f.notes.to = 'Read from a picture: compare it.';
  return { flights, passengers };
}
