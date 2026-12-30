/*
 * Several files, screenshots or vouchers in one PDF → the bookings they hold.
 *
 * Screenshots of one ticket are read together, and so is anything that is no booking by itself. A voucher
 * for each room of a stay, or a ticket for each passenger under one PNR, become one booking with all their
 * numbers. What is left are separate bookings: the page asks whether they go on one copy (joined()) or
 * get a copy each. Nothing is guessed, and nothing is dropped but the same booking given twice.
 */
import { confirmationsOf, isBlank, isDocument, listOf } from '../check.js';
import { nameJourneys } from './air.js';
import { isPrinted, printedIn } from './booking.js';
import { uniq } from './layout.js';
import { nameKey } from './values.js';

// ---------------------------------------------------------------- what two bookings have in common

const flightsOf = (job) => listOf(job.air?.journeys).flatMap((j) => listOf(j.segments));
const travellersOf = (job) => listOf(job.air?.passengers);
const roomsOf = (job) => listOf(job.hotels).flatMap((h) => listOf(h.rooms));
const guestsOf = (hotel) => listOf(hotel.rooms).flatMap((r) => listOf(r.guests));
const peopleOf = (job) => [...travellersOf(job), ...listOf(job.hotels).flatMap(guestsOf)];
const pnrsOf = (job) => uniq([job.air?.pnr, ...listOf(job.air?.journeys).map((j) => j.pnr)].filter((v) => !isBlank(v)));
const numbersOf = (job) => [...pnrsOf(job), ...listOf(job.hotels).flatMap(confirmationsOf)];

const share = (a, b) => a.some((x) => b.includes(x));
/** Both are given, and they have nothing in common. */
const differ = (a, b) => a.length > 0 && b.length > 0 && !share(a, b);

/** "SHARMA / Rohan Kumar" and "Rohan Sharma" are one person: every word of the shorter name, two at least. */
function samePerson(a, b) {
  const [short, long] = [a, b].map((p) => nameKey(p).split(' ').filter(Boolean)).sort((x, y) => x.length - y.length);
  return short.length > 0 && short.every((w) => long.includes(w)) && (short.length > 1 || long.length === 1);
}
const allIn = (a, b) => a.every((p) => b.some((q) => samePerson(p, q)));
const samePeople = (a, b) => a.length > 0 && allIn(a, b) && allIn(b, a);
/** Someone is in both, or one of them names nobody. */
const maySharePerson = (a, b) => !a.length || !b.length || a.some((p) => b.some((q) => samePerson(p, q)));

const day = (stamp) => String(stamp ?? '').slice(0, 10);
const flightNo = (s) => String(s.flight ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^([A-Z0-9]{2})0+/, '$1');
const sameFlight = (a, b) => flightNo(a) === flightNo(b) && a.from?.code === b.from?.code && (day(a.dep) === day(b.dep) || !day(a.dep) || !day(b.dep));
const hasFlight = (list, s) => list.some((o) => sameFlight(s, o));
const sameFlights = (a, b) => a.length === b.length && a.every((s) => hasFlight(b, s));

const letters = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const nameWords = (h) => (String(h.name ?? '').toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !/^(?:hotels?|resorts?|suites?)$/.test(w));

function sameHotel(a, b) {
  const [short, long] = [letters(a.name), letters(b.name)].sort((x, y) => x.length - y.length);
  return short === long || (short.length > 5 && long.includes(short));
}
const sameDates = (a, b) => !isBlank(a.checkin?.date) && a.checkin.date === b.checkin?.date && a.checkout?.date === b.checkout?.date;
const sameStay = (a, b) => sameHotel(a, b) && sameDates(a, b);
/** "2 × Deluxe Room" and "Deluxe room" are one type. */
const roomTypes = (h) => listOf(h.rooms).map((r) => letters(String(r.type ?? '').replace(/^\d+ × /, ''))).filter(Boolean);

// ---------------------------------------------------------------- which parts make one booking

const isBooking = (job) => Boolean(job.air || job.hotels);

/** A page or screenshot that tells who flies where and when, or which hotel from when to when. */
const isWhole = (job) => listOf(job.hotels).some((h) => h.name && h.checkin?.date && h.checkout?.date)
  || (travellersOf(job).length > 0 && flightsOf(job).some((s) => s.from?.code && s.to?.code && s.dep));

/** Two screenshots or pages, each a booking: surely not the same one? by: what the hotel's number is. */
function areApart(a, b) {
  const [x, y] = [a.job, b.job];
  if (x.air && y.air) {
    const [s, o] = [flightsOf(x), flightsOf(y)];
    const known = samePeople(travellersOf(x), travellersOf(y));
    if (known && sameFlights(s, o)) return false;
    const [codes, others] = [pnrsOf(x), pnrsOf(y)];
    return differ(codes, others) || (!share(codes, others) && !known && !s.some((f) => hasFlight(o, f)));
  }
  if (!x.hotels || !y.hotels) return true; // a flight and a hotel
  const [[h], [g]] = [x.hotels, y.hotels];
  const otherDays = h.checkin.date !== g.checkin.date && h.checkout.date !== g.checkout.date;
  const otherHotel = !sameHotel(h, g) && (!sameDates(h, g) || !share(nameWords(h), nameWords(g)));
  return otherDays || otherHotel || (a.by === b.by && differ(confirmationsOf(h), confirmationsOf(g)));
}

/** Read as a whole, does the file have everything one of its parts has? */
function covers({ job }, { job: part, by }) {
  const numbers = by === 'booking' ? pnrsOf(part) : numbersOf(part); // with flights in the file, a booking number is not the hotel's
  return numbers.every((n) => numbersOf(job).includes(n)) && flightsOf(part).every((s) => hasFlight(flightsOf(job), s))
    && (!part.air || samePeople(travellersOf(part), travellersOf(job))) && allIn(peopleOf(part), peopleOf(job))
    && listOf(part.hotels).every((h) => listOf(job.hotels).some((g) => sameStay(h, g)));
}

/**
 * A PDF of several bookings → an item for each, with its own pages (at: its first). Any other item stays as it is.
 * One page of a ticket can be misread without the others: only another PNR starts a new ticket.
 */
function partsOf(item, read) {
  if (item.kind !== 'pdf' || item.known || !(item.pages?.length > 1)) return [item];
  const isNext = (a, b) => (a.job.air || b.job.air ? differ(pnrsOf(a.job), pnrsOf(b.job)) : areApart(a, b));
  const parts = [];
  item.pages.forEach((page, i) => {
    const part = { ...item, pages: [page], at: i + 1, barcodes: [] };
    const found = read([part]);
    const last = parts.at(-1);
    const whole = isWhole(found.job);
    if (last && !(whole && last.found && isNext(last.found, found))) {
      last.item.pages.push(page);
      if (whole) last.found ??= found;
    } else parts.push({ item: part, found: whole ? found : null });
  });
  if (parts.length < 2) return [item];
  // One ticket can have a page for each PNR, or a page for the flight and one for the hotel.
  const all = read([item]);
  const isOne = parts.every((p) => covers(all, p.found)) && parts.reduce((n, p) => n + roomsOf(p.found.job).length, 0) <= roomsOf(all.job).length;
  return isOne ? [item] : parts.map((p) => p.item);
}

/** The same booking once more: downloaded twice, or a screenshot of it beside its PDF. */
function isRepeat(a, b) {
  if (a.text && a.text === b.text) return true;
  const [x, y] = [a.job, b.job];
  if (!share(numbersOf(x), numbersOf(y)) || Boolean(x.air) !== Boolean(y.air)) return false;
  if (x.air && !(samePeople(travellersOf(x), travellersOf(y)) && sameFlights(flightsOf(x), flightsOf(y)))) return false;
  const exact = a.text !== null && b.text !== null;
  const same = (h, g) => sameStay(h, g) && share(confirmationsOf(h), confirmationsOf(g)) && maySharePerson(guestsOf(h), guestsOf(g)) && !(exact && differ(roomTypes(h), roomTypes(g)));
  const [hs, gs] = [listOf(x.hotels), listOf(y.hotels)];
  return hs.length === gs.length && hs.every((h) => gs.some((g) => same(h, g)));
}

/** Of a booking given twice, the one to keep: from the file's own text, not a picture; then the one that says more. */
function fuller(a, b) {
  const says = ({ job }) => roomsOf(job).length + peopleOf(job).length + numbersOf(job).length;
  const [exactA, exactB] = [a, b].map(({ text }) => text !== null);
  return (exactA === exactB ? says(b) > says(a) : exactB) ? b : a;
}

/** One booking, without asking: under one number, a voucher for each room of one stay, or the flights of the same people. */
function belong(a, b) {
  const [x, y] = [a.job, b.job];
  if (share(numbersOf(x), numbersOf(y))) return true;
  // Two parts of one file for the same person.
  if (a.items.some((i) => i.at && b.items.some((o) => o.at && o.url === i.url)) && maySharePerson(peopleOf(x), peopleOf(y))) return true;
  if (x.air && y.air) return !x.hotels && !y.hotels && samePeople(travellersOf(x), travellersOf(y));
  return !x.air && !y.air && x.hotels.some((h) => y.hotels.some((g) => sameStay(h, g) && (h.status ?? null) === (g.status ?? null) && maySharePerson(guestsOf(h), guestsOf(g))));
}

/** The items in groups, each read as one: a booking or a document. What is neither goes with the one before it. */
function groupsIn(items, read, isAdded) {
  const groups = [];
  for (const item of items) {
    const found = read([item]);
    if (isAdded(item) && !found.job.type) continue; // there is nothing in it
    const picture = item.kind === 'image';
    // A file stands by itself, but one without a booking that is added to a booking belongs to it.
    const own = picture ? isWhole(found.job) : isBooking(found.job) || (isDocument(found.job) && !isAdded(item));
    const last = groups.at(-1);
    if (last && (!own || !last.own || (picture && last.items.at(-1).kind === 'image' && !areApart(last, found)))) {
      last.items.push(item);
      Object.assign(last, read(last.items), { own: own || last.own });
    } else groups.push({ ...found, items: [item], own });
  }
  return groups;
}

/**
 * items (source.js: { kind, pages, text, known, … }) → [{ job, marks, text, by, items }], a booking or document
 * each, in the order given. read(items) reads some of them together. current: the booking on the screen,
 * when the items are added to it; it stays as it is there, unless one of them is a part of it. One entry
 * with nothing in it (job.type null) when there is no text.
 */
export function bookingsIn(items, read, current = null) {
  const parts = items.flatMap((i) => partsOf(i, read));
  const isNew = (item) => parts.includes(item);
  let groups = groupsIn([...(current?.items ?? []), ...parts], read, (item) => current && isNew(item));
  const added = groups.filter((g) => g.items.every(isNew));
  if (current && groups.every((g) => added.includes(g) || !g.items.some(isNew))) groups = [{ ...current, own: true }, ...added];

  const out = [];
  for (const { own, ...booking } of groups) {
    const i = own ? out.findIndex((b) => isRepeat(b, booking) || (fits([b, booking]) && belong(b, booking))) : -1;
    if (i < 0) out.push(booking);
    else out[i] = isRepeat(out[i], booking) ? fuller(out[i], booking) : joined([out[i], booking]);
  }
  return out;
}

/** Could one copy hold them all? Not when it would show people on flights that are not theirs. */
export function fits(bookings) {
  const jobs = bookings.map((b) => b.job);
  const airs = jobs.filter((j) => j.air);
  if (!jobs.every(isBooking) || (airs.length > 1 && !airs.every((j) => flightsOf(j).length))) return false;
  return airs.every((x, i) => airs.slice(i + 1).every((y) => {
    const [s, o] = [flightsOf(x), flightsOf(y)];
    const same = samePeople(travellersOf(x), travellersOf(y));
    if (!s.some((f) => hasFlight(o, f))) return same;
    return share(pnrsOf(x), pnrsOf(y)) && (same || sameFlights(s, o));
  }));
}

/** Most likely one trip: each booking has a traveller or the hotel in common with another. */
export function related(bookings) {
  const linked = (x, y) => maySharePerson(peopleOf(x), peopleOf(y)) || listOf(x.hotels).some((h) => listOf(y.hotels).some((g) => sameHotel(h, g)));
  return bookings.every((b) => bookings.some((o) => o !== b && linked(b.job, o.job)));
}

// ---------------------------------------------------------------- several bookings → one

/**
 * While bookings are joined, one object can take over another. became: which one did. doubts: the reader's
 * marks, each with the object it is about, so that it finds its new place.
 */
function doubtsOf({ job, marks }) {
  return Object.entries(marks).map(([key, note]) => {
    const path = JSON.parse(key);
    return { about: path.slice(0, -1).reduce((o, k) => o?.[k], job), field: path.at(-1), note };
  });
}

/** The doubts about a field go to other objects. */
function moveDoubts(doubts, from, field, to) {
  for (const d of doubts.filter((x) => x.about === from && x.field === field)) {
    doubts.splice(doubts.indexOf(d), 1, ...to.map((about) => ({ ...d, about })));
  }
}

/** Every object in a job, with its path. */
function placesIn(node, path = [], out = new Map()) {
  if (!node || typeof node !== 'object') return out;
  out.set(node, path);
  for (const [k, v] of Object.entries(node)) placesIn(v, [...path, Array.isArray(node) ? Number(k) : k], out);
  return out;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** What gone says and kept does not is added to kept. */
function fold(kept, gone, became) {
  became.set(gone, kept);
  for (const [k, v] of Object.entries(gone)) {
    if (isBlank(kept[k])) kept[k] = v;
    else if (isObject(v) && isObject(kept[k])) fold(kept[k], v, became);
  }
}

/** Two lists as one, each line once. */
function united(a, b) {
  const plain = (t) => String(t).toLowerCase().replace(/\W+$/, '');
  const has = new Set(listOf(a).map(plain));
  return [...listOf(a), ...listOf(b).filter((t) => !has.has(plain(t)))];
}

const alike = (list) => new Set(list.map((v) => JSON.stringify(v ?? null))).size === 1;
/** The status that needs a look first. */
const worst = (all) => all.find((s) => /cancel/i.test(s ?? '')) ?? all.find((s) => !isBlank(s) && s !== 'CONFIRMED') ?? (all.some(isBlank) ? null : 'CONFIRMED');

const PER_FLIGHT = ['seats', 'meals', 'extra_baggage', 'baggage'];

/** What a passenger has for each flight or journey, taken off with the flights themselves in place of their ids. */
function takeOff(p, air) {
  const flights = new Map(flightsOf({ air }).map((s) => [s.id, s]));
  const has = { p };
  for (const k of PER_FLIGHT) has[k] = Object.entries(p[k] ?? {}).filter(([id, v]) => flights.has(id) && !isBlank(v)).map(([id, v]) => [flights.get(id), v]);
  const tickets = listOf(p.eticket);
  const each = tickets.length > 1 && tickets.length === air.journeys.length;
  has.tickets = air.journeys.flatMap((j, i) => (each ? [tickets[i]] : tickets).map((t) => [j, t]));
  has.ssr = listOf(p.ssr).map((x) => ({ ...x, segments: (x.segments ? listOf(x.segments) : [...flights.keys()]).map((id) => flights.get(id)).filter(Boolean) }));
  has.adult = air.passengers[Number(p.infant_with) - 1] ?? null;
  for (const k of [...PER_FLIGHT, 'eticket', 'ssr', 'infant_with']) delete p[k];
  return has;
}

/** Every passenger once, with what they have for each flight. */
function joinPeople(airs, { became, notes }) {
  const people = [];
  const nameOf = (p) => [p.first, p.last].filter(Boolean).join(' ');
  for (const air of airs) {
    for (const has of air.passengers.map((p) => takeOff(p, air))) {
      const known = people.find((q) => samePerson(has.p, q.p));
      if (!known) {
        people.push(has);
        continue;
      }
      if (nameKey(has.p) !== nameKey(known.p)) notes.push(`A name differs between the tickets: “${nameOf(known.p)}” and “${nameOf(has.p)}”. The first one is printed.`);
      for (const k of [...PER_FLIGHT, 'ssr', 'tickets']) known[k].push(...has[k]);
      known.adult ??= has.adult;
      fold(known.p, has.p, became);
    }
  }
  return people;
}

/** Every flight once, in the order of travel, each journey with its PNR. */
function joinJourneys(airs, { became, doubts }) {
  const journeys = [];
  for (const air of airs) {
    // The booking's PNR is that of each of its journeys, and so is a doubt about it.
    const plain = air.journeys.filter((j) => isBlank(j.pnr));
    for (const j of plain) j.pnr = air.pnr ?? null;
    moveDoubts(doubts, air, 'pnr', plain);
    for (const j of air.journeys) {
      const placed = journeys.flatMap((o) => o.segments);
      const own = [];
      for (const s of j.segments) {
        const twin = placed.find((o) => sameFlight(o, s));
        if (twin) fold(twin, s, became);
        else own.push(s);
      }
      if (own.length) journeys.push(Object.assign(j, { segments: own }));
      else became.set(j, journeys.find((o) => o.segments.includes(became.get(j.segments[0]))));
    }
  }
  return journeys.sort((a, b) => (a.segments[0].dep ?? '9').localeCompare(b.segments[0].dep ?? '9'));
}

/** Rules that differ say which flights they are for. */
function joinRules(airs, trips, became) {
  const all = airs.map((a) => a.rules ?? {});
  if (alike(all)) return all[0];
  const of = (lines, i) => listOf(lines).map((t) => (alike(trips) ? t : `${trips[i]}: ${t}`));
  const refundable = alike(all.map((r) => r.refundable)) ? all[0].refundable ?? null : null;
  const rules = {
    refundable,
    cancellation: uniq(all.flatMap((r, i) => [...(refundable ? [] : of(r.refundable, i)), ...of(r.cancellation, i)])),
    change: uniq(all.flatMap((r, i) => of(r.change, i))),
  };
  for (const r of all) became.set(r, rules);
  return rules;
}

/** The flights of several tickets → { air, type } */
function joinAir(airs, moved) {
  const [kept] = airs;
  if (airs.length < 2) return { air: kept ?? null, type: null };
  const { became, doubts } = moved;
  const now = (o) => became.get(o) ?? o;
  for (const air of airs) {
    air.journeys = listOf(air.journeys).filter((j) => listOf(j.segments).length);
    air.passengers = listOf(air.passengers);
  }
  const trips = airs.map((a) => a.journeys.map((j) => `${j.segments[0].from?.code ?? '?'}–${j.segments.at(-1).to?.code ?? '?'}`).join(', '));
  const [statuses, abroad] = [airs.map((a) => a.status), airs.map((a) => a.international)];
  if (!alike(statuses)) for (const air of airs) for (const s of flightsOf({ air })) s.status ??= air.status ?? null;
  const rules = joinRules(airs, trips, became);
  const people = joinPeople(airs, moved);
  const journeys = joinJourneys(airs, moved);
  const { type, trip_type } = nameJourneys(journeys);

  const passengers = people.map(({ p }) => p);
  for (const { p, adult, ssr, tickets, ...has } of people) {
    for (const k of PER_FLIGHT) if (has[k].length) p[k] = Object.fromEntries(has[k].map(([s, v]) => [now(s).id, v]));
    const inOrder = uniq(tickets.map(([j, t]) => [journeys.indexOf(now(j)), t]).sort((a, b) => a[0] - b[0]).map(([, t]) => t));
    p.eticket = inOrder.length > 1 ? inOrder : inOrder[0] ?? null;
    if (ssr.length) p.ssr = ssr.map((x) => ({ ...x, segments: x.segments.map((s) => now(s).id) }));
    if (adult) p.infant_with = passengers.indexOf(now(adult)) + 1;
    if (!alike(trips)) delete p.barcode; // a barcode is one flight's
  }

  // The first journey's PNR is the booking's; the others keep theirs where it differs.
  const pnr = journeys[0].pnr ?? null;
  for (const j of journeys.filter((o) => (o.pnr ?? null) === pnr)) {
    delete j.pnr;
    for (const about of [j, ...[...became].filter(([, o]) => o === j).map(([gone]) => gone)]) moveDoubts(doubts, about, 'pnr', [kept]);
  }
  const international = abroad.includes(true) || (abroad.every((v) => v === false) ? false : null);
  Object.assign(kept, { pnr, status: worst(statuses), trip_type, international, passengers, journeys, rules, info: uniq(airs.flatMap((a) => listOf(a.info))) });
  for (const air of airs) became.set(air, kept);
  return { air: kept, type };
}

/** "8 adults" and "4 adults" → "12 adults". Undefined when they do not add up. */
function peopleTogether(a, b) {
  const [x, y] = [a, b].map((t) => /^(\d+) (adult|guest)s?$/.exec(t ?? ''));
  return x && y && x[2] === y[2] ? `${Number(x[1]) + Number(y[1])} ${x[2]}s` : undefined;
}

/** What is paid at the hotel for both: the same charge added up. */
function dueTogether(a, b, became) {
  const out = listOf(a);
  for (const p of listOf(b)) {
    const same = out.find((o) => o.note === p.note && o.currency === p.currency && Number.isFinite(o.amount) && Number.isFinite(p.amount));
    if (!same) out.push(p);
    else {
      same.amount += p.amount;
      became.set(p, same);
    }
  }
  return out;
}

/** Two vouchers of one stay with numbers that differ: each room shows its own voucher's. */
function joinNumbers(kept, more, doubts) {
  if ((kept.confirmation_no ?? null) === (more.confirmation_no ?? null)) return;
  if (!kept.rooms.length || !more.rooms.length) {
    kept.confirmation_no = uniq([kept, more].flatMap(confirmationsOf)).join(', ');
    return;
  }
  for (const h of [kept, more].filter((o) => !isBlank(o.confirmation_no))) {
    const plain = h.rooms.filter((r) => isBlank(r.confirmation_no));
    for (const r of plain) r.confirmation_no = h.confirmation_no;
    moveDoubts(doubts, h, 'confirmation_no', plain);
    h.confirmation_no = null;
  }
}

/** Every hotel in the order of the stay. A voucher for each room of one stay: one hotel with all the rooms. */
function joinHotels(hotels, { became, doubts }) {
  const out = [];
  for (const h of hotels) {
    h.rooms = listOf(h.rooms);
    const same = out.find((o) => sameStay(o, h) && (o.status ?? null) === (h.status ?? null));
    if (!same) {
      out.push(h);
      continue;
    }
    joinNumbers(same, h, doubts);
    const { payment = {}, policies = {} } = same;
    const together = {
      rooms: [...same.rooms, ...h.rooms],
      people: peopleTogether(same.people, h.people),
      inclusions: united(same.inclusions, h.inclusions),
      special_requests: united(same.special_requests, h.special_requests),
    };
    const paid = { mode: payment.mode === h.payment?.mode ? payment.mode ?? null : null, pay_at_hotel: dueTogether(payment.pay_at_hotel, h.payment?.pay_at_hotel, became) };
    const rules = Object.fromEntries(['cancellation', 'id', 'other'].map((k) => [k, united(policies[k], h.policies?.[k])]));
    fold(same, h, became);
    Object.assign(same, together, { payment: Object.assign(same.payment ?? {}, paid), policies: Object.assign(same.policies ?? {}, rules) });
    if (!same.people) delete same.people;
  }
  return out.sort((a, b) => String(a.checkin?.date ?? '9').localeCompare(String(b.checkin?.date ?? '9')));
}

/** The fares added up, when every booking has its own; else null. */
function joinFares(jobs, became) {
  const fares = jobs.map((j) => j.source_price);
  const apart = jobs.every((j, i) => jobs.slice(i + 1).every((o) => !share(numbersOf(j), numbersOf(o))));
  if (!apart || !fares.every((f) => Number.isFinite(f?.total)) || !alike(fares.map((f) => f.currency))) return null;
  const labels = fares.map((f) => listOf(f.lines).map((l) => l.label));
  const lines = labels[0].length && alike(labels) ? labels[0].map((label, i) => ({ label, amount: fares.reduce((n, f) => n + f.lines[i].amount, 0) })) : [];
  const fare = { ...fares[0], lines, total: fares.reduce((n, f) => n + f.total, 0) };
  for (const f of fares) became.set(f, fare);
  return fare;
}

/** Several bookings as one, for one copy: ask fits() first. The ones given are left as they are. */
export function joined(bookings) {
  const parts = bookings.map(({ job, marks }) => structuredClone({ job, marks }));
  const jobs = parts.map((p) => p.job);
  const moved = { became: new Map(), doubts: parts.flatMap(doubtsOf), notes: [] };
  const fare = joinFares(jobs, moved.became);
  const owner = new Map(jobs.flatMap((j) => [...listOf(j.air?.journeys), ...listOf(j.hotels)].map((o) => [o, j])));

  const { air, type } = joinAir(jobs.filter((j) => j.air).map((j) => j.air), moved);
  const hotels = joinHotels(jobs.flatMap((j) => listOf(j.hotels)), moved);
  // "Booked on" stands on the first card: its own booking's date, unless there is only one.
  const first = owner.get(air ? listOf(air.journeys)[0] : hotels[0]);
  const dateOf = (key) => {
    const dates = uniq(jobs.map((j) => j[key]).filter((v) => !isBlank(v)));
    return dates.length === 1 ? dates[0] : first?.[key] ?? null;
  };
  const job = { type, booking_date: dateOf('booking_date'), issued: dateOf('issued') };
  if (air) job.air = air;
  if (hotels.length) Object.assign(job, { type: air ? 'PACKAGE' : 'HOTEL', hotels });
  if (fare) job.source_price = fare;
  else if (jobs.some((j) => j.source_price)) moved.notes.push('The fares on the tickets could not be added up. Choose “My price” to print one.');

  const reports = jobs.map((j) => j._report ?? {});
  const all = (key) => uniq(reports.flatMap((r) => listOf(r[key])));
  job._report = { detected_type: all('detected_type').join('; '), removed: all('removed'), ocr_doubts: all('ocr_doubts'), notes: uniq([...all('notes'), ...moved.notes]) };
  const printed = printedIn(job);
  job._firewall = uniq(jobs.flatMap((j) => listOf(j._firewall))).filter((v) => !isPrinted(v, printed));

  for (const j of jobs) if (j.booking_date === job.booking_date) moved.became.set(j, job);
  const places = placesIn(job);
  const marks = {};
  for (const { about, field, note } of moved.doubts) {
    const path = places.get(moved.became.get(about) ?? about);
    if (path) marks[JSON.stringify([...path, field])] ??= note;
  }
  const texts = bookings.map((b) => b.text);
  return {
    job,
    marks,
    text: texts.includes(null) ? null : texts.join('\n\n'),
    by: alike(bookings.map((b) => b.by)) ? bookings[0].by : null,
    items: bookings.flatMap((b) => b.items),
  };
}
