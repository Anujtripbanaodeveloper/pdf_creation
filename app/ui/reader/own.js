// Our own copy (the format of render.mjs, and the ticket it was measured from), pasted or uploaded again.
// Its small headings are letter-spaced, so a PDF gives them as "AIRLINEPNR" or "PA SSE N G E R".
import { AIRPORTS } from './airports.js';
import { squash } from './layout.js';
import { datesIn, flightsIn, isoOf, namesIn, passengerType, timesIn } from './values.js';

const key = (t) => t.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const none = (t) => (!t || /^(?:—|-|N\/A)$/.test(t) ? null : t);

/** Our own hotel copy without the company's terms: they are no rules of the hotel, and the new copy prints them again. */
export function withoutTerms(rows) {
  if (!rows.some((r) => ['LEADGUEST', 'CONFIRMATIONNO'].every((title) => r.cells.some((c) => key(c.t) === title)))) return rows;
  let isTerm = false;
  return rows.filter((r) => {
    const title = key(r.text);
    if (/^IMPORTANTINFORMATION/.test(title)) isTerm = true;
    else if (/^(?:HOTELPOLICY|RULESOFTHISTICKET)$/.test(title)) isTerm = false;
    return !isTerm;
  });
}

function readCard(rows, start, end) {
  const block = rows.slice(start, end);
  const title = block[0].text;
  const codesRow = block.findIndex((r) => r.cells.filter((c) => AIRPORTS.has(c.t)).length === 2 && r.cells.length === 2);
  if (codesRow < 0) return null;
  const [left, right] = block[codesRow].cells;
  const h = block[codesRow].h;
  const body = { from: [], to: [] };
  const foot = block.findIndex((r) => r.cells.some((c) => /^Check-in:/.test(c.t)));
  for (const row of block.slice(codesRow + 1, foot < 0 ? undefined : foot)) {
    for (const c of row.cells) {
      if (Math.abs(c.x0 - left.x0) < h) body.from.push(c.t);
      else if (Math.abs(c.x1 - right.x1) < h) body.to.push(c.t);
    }
  }
  const readEnd = (code, lines) => {
    const time = lines.map((t) => timesIn(t)[0]).find(Boolean);
    const date = lines.map((t) => datesIn(t)[0]).find(Boolean);
    const words = lines.filter((t) => !timesIn(t).length && !datesIn(t).length);
    const terminal = words.map((t) => /^TERMINAL(\w{1,2})$/.exec(key(t))?.[1]).find(Boolean) ?? null;
    const places = words.filter((t) => !/^TERMINAL/.test(key(t)));
    const city = /airport/i.test(places[0] ?? '') ? null : places.shift() ?? null;
    return { at: time && date ? `${isoOf(date)}T${time.hm}` : null, place: { code, city, airport: squash(places.join(' ')) || null, terminal } };
  };
  const [from, to] = [readEnd(left.t, body.from), readEnd(right.t, body.to)];
  if (!from.at || !to.at) return null;
  const cells = block.flatMap((r) => r.cells.map((c) => c.t));
  const said = (label) => none(cells.map((t) => new RegExp(`^${label}:\\s*(.+)$`).exec(t)?.[1]).find(Boolean));
  const cabin = cells.map((t) => /^(PREMIUMECONOMY|ECONOMY|BUSINESS|FIRST)/.exec(key(t))?.[1]).find(Boolean);
  const refund = cells.map(key).find((t) => /^(?:NON|PARTIALLY)?REFUNDABLE$/.test(t));
  const flight = flightsIn(title)[0];
  return {
    refundable: { REFUNDABLE: 'Refundable', NONREFUNDABLE: 'Non-refundable', PARTIALLYREFUNDABLE: 'Partially refundable' }[refund] ?? null,
    flight: {
      seg: {
        id: null, airline: squash(title.slice(0, flight.index).replace(/[·•]/g, '')) || null, flight: flight.flight, operated_by: cells.map((t) => /Operated by ([^·]+)/.exec(t)?.[1].trim()).find(Boolean) ?? null, aircraft: null,
        from: from.place, to: to.place, dep: from.at, arr: to.at,
        duration: cells.map((t) => /^\d{1,2}h \d{2}m$/.exec(t)?.[0]).find(Boolean) ?? null, stops: null,
        cabin: cabin ? { PREMIUMECONOMY: 'Premium Economy', ECONOMY: 'Economy', BUSINESS: 'Business', FIRST: 'First' }[cabin] : null,
        baggage: { checkin: said('Check-in'), cabin: said('Cabin') }, status: null,
      },
      notes: {}, confirmed: false, k: start,
    },
  };
}

function readPeople(rows, flights) {
  const [head] = rows;
  const column = (name) => head.cells.find((c) => key(c.t).startsWith(name))?.x0;
  const [nameX, ticketX, seatX] = [column('PASSENGER'), column('ETICKET'), column('SEAT')];
  if (nameX === undefined || ticketX === undefined || seatX === undefined) return null;
  const last = rows.findIndex((r) => /^(?:FAREDETAILS|IMPORTANTINFO|SPECIALNOTES|GUEST)|^Bookingcontact/i.test(key(r.cells[0]?.t ?? '')));
  const under = (x) => rows.slice(1, last < 0 ? undefined : last).flatMap((r) => r.cells.filter((c) => Math.abs(c.x0 - x) < r.h).map((c) => squash(c.t)));
  const names = under(nameX);
  const tickets = under(ticketX);
  const seats = under(seatX);
  const people = [];
  names.forEach((line, i) => {
    if (!/^(?:Adult|Child|Infant)\b/.test(line)) return;
    const who = namesIn(names[i - 1] ?? '', { bare: true })[0];
    if (who) people.push({ who, type: passengerType(line), dob: /DOB (\d{2})-(\d{2})-(\d{4})/.exec(line) });
  });
  // One ticket for each person, or none is taken.
  if (!people.length || tickets.length !== people.length) return null;
  return people.map(({ who, type, dob }, i) => {
    const person = { title: who.title ?? null, first: who.first ?? null, last: who.last, type, dob: dob ? `${dob[3]}-${dob[2]}-${dob[1]}` : null, eticket: none(tickets[i]), ff: null };
    const sectors = /^[A-Z]{3}[-–][A-Z]{3}\b/.test(seats[0] ?? '') ? flights.length : 1;
    for (let n = 0; n < sectors; n += 1) {
      const [seat, meal] = [/Seat (\d\S*)/.exec(seats.shift() ?? '')?.[1], none(/^Meal: ([^·]+)/.exec(seats.shift() ?? '')?.[1].trim())];
      const { id } = flights[n].seg;
      if (seat) (person.seats ??= {})[id] = seat;
      if (meal) (person.meals ??= {})[id] = meal;
    }
    return { person, bag: null, split: who.split, conf: 100 };
  });
}

/** rows → { pnr, flights, passengers, refundable } or null when this is not our copy, or part of it is unclear. */
export function readOwn(rows) {
  const top = rows.findIndex((r) => r.cells.some((c) => key(c.t) === 'LEADPASSENGER') && r.cells.some((c) => key(c.t) === 'AIRLINEPNR'));
  if (top < 0) return null;
  const pnrCell = rows[top].cells.find((c) => key(c.t) === 'AIRLINEPNR');
  const pnr = rows[top + 1]?.cells.find((c) => Math.abs(c.x0 - pnrCell.x0) < 2 * pnrCell.h)?.t ?? '';
  const table = rows.findIndex((r) => r.cells.some((c) => key(c.t).startsWith('ETICKETNO')) && r.cells.some((c) => key(c.t) === 'PASSENGER'));
  const starts = rows.map((r, k) => (k > top && k < table && /[·•]/.test(r.text) && flightsIn(r.text).length === 1 && !datesIn(r.text).length ? k : -1)).filter((k) => k >= 0);
  if (!/^[A-Z0-9]{5,8}$/.test(pnr) || !starts.length) return null;
  const cards = starts.map((k, i) => readCard(rows, k, starts[i + 1] ?? table));
  if (cards.some((c) => !c)) return null;
  const flights = cards.map((c) => c.flight);
  flights.forEach((f, i) => (f.seg.id = `S${i + 1}`));
  const passengers = readPeople(rows.slice(table), flights);
  return passengers && { pnr, flights, passengers, refundable: cards[0].refundable };
}
