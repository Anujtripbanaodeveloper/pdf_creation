// Step 2: the booking as a form. Everything the reader found is filled in; what is needed and missing is
// red, what it was not sure of is yellow. Every value can be changed.
import { hasAir, hasHotel, isBlank, isDocument, listOf, notInSource, problemsIn } from './check.js';
import { $, $$, ask, button, dateText, el, fill } from './dom.js';
import { field, pathOf, readField } from './fields.js';
import { getAt, setAt, state } from './state.js';

const PEOPLE = [['ADT', 'Adult'], ['CHD', 'Child'], ['INF', 'Infant']];
const STATUSES = [['CONFIRMED', 'Confirmed'], ['ON HOLD', 'On hold'], ['WAITLISTED', 'Waitlisted'], ['CANCELLED', 'Cancelled']];
const TRIPS = [['AIR_ONEWAY', 'One way'], ['AIR_RETURN', 'Return'], ['AIR_MULTICITY', 'Multi-city']];
const MEALS = [['EP', 'EP · room only'], ['CP', 'CP · breakfast'], ['MAP', 'MAP · breakfast + 1 meal'], ['AP', 'AP · all meals'], ['AI', 'AI · all inclusive']];
const KINDS = [['AIR', 'Flight'], ['HOTEL', 'Hotel'], ['PACKAGE', 'Flight + hotel']];

const NEW = {
  passenger: () => ({ title: null, first: null, last: null, type: 'ADT', eticket: null }),
  flight: (known = {}) => ({ id: nextFlightId(), airline: null, flight: null, from: {}, to: {}, dep: null, arr: null, duration: null, stops: null, cabin: null, baggage: { checkin: null, cabin: null }, ...known }),
  hotel: () => ({ confirmation_no: null, status: null, name: null, checkin: { date: null, time: null }, checkout: { date: null, time: null }, nights: null, rooms: [NEW.room()], policies: { cancellation: [], id: [], other: [] } }),
  room: () => ({ type: null, bed: null, meal_plan: null, adults: null, children_ages: [], guests: [NEW.guest()] }),
  guest: () => ({ title: null, first: null, last: null }),
};

const flightsOf = (air) => listOf(air?.journeys).flatMap((j) => listOf(j.segments));

function nextFlightId() {
  const used = flightsOf(state.job?.air).map((s) => Number(/^S(\d+)$/i.exec(String(s.id ?? ''))?.[1] ?? 0));
  return `S${Math.max(0, ...used) + 1}`;
}

/** An empty booking of a kind (AIR, HOTEL, PACKAGE), or the missing half of one that changed its kind. */
export function setKind(kind) {
  const job = state.job;
  job.type = kind === 'AIR' ? tripType(job) : kind;
  if (kind !== 'HOTEL') {
    job.air ??= { pnr: null, status: null, passengers: [], journeys: [], rules: { refundable: null, cancellation: [], change: [] }, info: [] };
    if (!listOf(job.air.passengers).length) job.air.passengers = [NEW.passenger()];
    if (!flightsOf(job.air).length) job.air.journeys = [{ label: 'Onward', segments: [NEW.flight()] }];
  }
  if (kind !== 'AIR' && !listOf(job.hotels).length) job.hotels = [NEW.hotel()];
}

const kindOf = (job) => (hasAir(job) && hasHotel(job) ? 'PACKAGE' : hasAir(job) ? 'AIR' : hasHotel(job) ? 'HOTEL' : null);

/** One way, return or multi-city, from the journeys. */
function tripType(job) {
  const journeys = listOf(job.air?.journeys);
  if (journeys.length < 2) return 'AIR_ONEWAY';
  const ends = journeys.map((j) => [j.segments?.[0]?.from?.code, j.segments?.at(-1)?.to?.code]);
  const back = journeys.length === 2 && (ends[0][0] === ends[1][1] || isBlank(ends[1][1]));
  return back ? 'AIR_RETURN' : 'AIR_MULTICITY';
}

/** The trip as printed follows the journeys once one is added or removed. */
function updateTrip() {
  const trip = tripType(state.job);
  state.job.air.trip_type = TRIPS.find(([k]) => k === trip)[1];
  if (kindOf(state.job) === 'AIR') state.job.type = trip;
}

/** The booking to print: the half a changed kind left behind stays out. */
export function jobToPrint() {
  const job = structuredClone(state.job);
  if (!hasAir(job)) delete job.air;
  if (!hasHotel(job)) delete job.hotels;
  if (!isDocument(job)) delete job.document;
  return job;
}

// ---------------------------------------------------------------- the parts of the form

const grid = (...children) => el('div', { class: 'grid' }, children);
const card = (title, ...body) => el('section', { class: 'card' }, el('h2', {}, title), body);
const addButton = (text, run) => button(`+ ${text}`, () => change(run), 'link add');
const removeButton = (what, path) => el('button', { type: 'button', class: 'x', title: `Remove this ${what}`, 'aria-label': `Remove this ${what}`, onclick: () => remove(what, path) }, '×');

/** Less used fields, closed until asked for. key keeps it open when the form is drawn again. */
function more(title, key, ...body) {
  return el('details', { class: 'more', 'data-key': key }, el('summary', {}, title), body);
}

function bookingCard(job) {
  const air = ['air'];
  return card('Booking', grid(
    field('Airline PNR', [...air, 'pnr'], { w: 3, mono: true }),
    field('Status', [...air, 'status'], { w: 9, kind: 'choice', options: STATUSES }),
    field('Booked on', ['booking_date'], { w: 6, kind: 'datetime' }),
    kindOf(job) === 'AIR' ? field('Trip', ['type'], { w: 3, kind: 'select', options: TRIPS, noEmpty: true }) : null,
    field('International', [...air, 'international'], { w: 3, kind: 'yesno', empty: 'By the airports' }),
  ));
}

function flightCard(at, removable) {
  const f = (label, key, o) => field(label, [...at, ...key], o);
  return el('div', { class: 'item' },
    el('div', { class: 'item-head' }, el('b', { 'data-title': 'flight', 'data-at': JSON.stringify(at) }), removable ? removeButton('flight', at) : null),
    grid(
      f('Flight no.', ['flight'], { w: 2, mono: true }), f('Airline', ['airline'], { w: 3 }), f('Cabin', ['cabin'], { w: 3, list: 'dl-cabin' }), f('Check-in bag', ['baggage', 'checkin'], { w: 2 }), f('Cabin bag', ['baggage', 'cabin'], { w: 2 }),
      f('From', ['from', 'code'], { w: 2, mono: true }), f('City', ['from', 'city'], { w: 3 }), f('Terminal', ['from', 'terminal'], { w: 2 }), f('Departs', ['dep'], { w: 5, kind: 'datetime' }),
      f('To', ['to', 'code'], { w: 2, mono: true }), f('City', ['to', 'city'], { w: 3 }), f('Terminal', ['to', 'terminal'], { w: 2 }), f('Arrives', ['arr'], { w: 5, kind: 'datetime' }),
    ),
    more('More about this flight', `flight ${at.join('.')}`, grid(
      f('From airport', ['from', 'airport'], { w: 6 }), f('To airport', ['to', 'airport'], { w: 6 }),
      f('Duration', ['duration'], { w: 3 }), f('Stops', ['stops'], { w: 2, kind: 'number' }), f('Stops at', ['via'], { w: 3, kind: 'list' }), f('Operated by', ['operated_by'], { w: 4 }),
      f('Aircraft', ['aircraft'], { w: 3 }),
      f('Fare brand', ['fare_brand'], { w: 3 }), f('Booking class', ['rbd'], { w: 3, mono: true }), f('Fare basis', ['fare_basis'], { w: 3, mono: true }),
      f('Flight status', ['status'], { w: 3, kind: 'select', options: STATUSES }),
    )));
}

function flightsCard(air) {
  const journeys = air.journeys ?? [];
  const only = flightsOf(air).length === 1;
  return card('Flights',
    journeys.map((j, ji) => {
      const at = ['air', 'journeys', ji];
      const segments = j.segments ?? [];
      return el('div', { class: 'journey' },
        journeys.length > 1 ? grid(field('Journey', [...at, 'label'], { w: 4, list: 'dl-journey' }), field('PNR, if different', [...at, 'pnr'], { w: 4, mono: true })) : null,
        segments.map((s, si) => [
          si ? el('p', { class: 'layover', 'data-title': 'layover', 'data-at': JSON.stringify([...at, 'segments', si]) }) : null,
          flightCard([...at, 'segments', si], !only),
        ]),
        addButton('Connecting flight', () => {
          const before = segments.at(-1);
          j.segments = [...segments, NEW.flight(before && { airline: before.airline, cabin: before.cabin, from: { ...before.to, terminal: null } })];
          return [...at, 'segments', segments.length, 'flight'];
        }));
    }),
    addButton(journeys.length === 1 ? 'Return flight' : 'Another journey', () => {
      const [out, back] = [journeys[0]?.segments?.[0], journeys[0]?.segments?.at(-1)];
      const returning = journeys.length === 1 && out && back;
      air.journeys = [...journeys, { label: returning ? 'Return' : null, segments: [NEW.flight(returning && { airline: out.airline, cabin: out.cabin, from: { ...back.to, terminal: null }, to: { ...out.from, terminal: null } })] }];
      updateTrip();
      return ['air', 'journeys', journeys.length, 'segments', 0, 'flight'];
    }));
}

function passengerRow(p, i, flights, removable) {
  const at = ['air', 'passengers', i];
  const f = (label, key, o) => field(label, [...at, ...key], o);
  const single = flights.length === 1;
  const perFlight = (label, key) => flights.map((s) => field(`${label} · ${s.from?.code ?? '?'}–${s.to?.code ?? '?'}`, [...at, key, s.id], { w: 3, mono: key === 'seats' }));
  return el('div', { class: 'item person' },
    el('div', { class: 'item-head' }, el('b', { 'data-title': 'person', 'data-at': JSON.stringify(at) }), removable ? removeButton('passenger', at) : null),
    grid(
      f('Title', ['title'], { w: 2, list: 'dl-title' }), f('First name', ['first'], { w: 4 }), f('Last name', ['last'], { w: 4 }), f('Type', ['type'], { w: 2, kind: 'select', options: PEOPLE }),
      f('E-ticket no.', ['eticket'], { w: single ? 5 : 3, kind: 'tickets', mono: true }),
      single ? field('Seat', [...at, 'seats', flights[0].id], { w: 2, mono: true }) : null,
      single ? field('Meal', [...at, 'meals', flights[0].id], { w: 5 }) : null,
      single ? null : perFlight('Seat', 'seats'),
      String(p.type ?? '').toUpperCase() === 'INF' ? f('With passenger no.', ['infant_with'], { w: 3, kind: 'number' }) : null,
    ),
    more('More about this passenger', `person ${i}`, grid(
      f('Frequent flyer no.', ['ff'], { w: 4 }), f('Passport no.', ['passport'], { w: 4, mono: true }), f('Date of birth', ['dob'], { w: 4, kind: 'date' }),
      single ? null : perFlight('Meal', 'meals'),
      perFlight('Extra baggage', 'extra_baggage'),
    )));
}

function passengersCard(air) {
  const people = air.passengers ?? [];
  const flights = flightsOf(air).filter((s) => !isBlank(s.id));
  return card(people.length > 1 ? `Passengers (${people.length})` : 'Passenger',
    people.map((p, i) => passengerRow(p, i, flights, people.length > 1)),
    addButton('Passenger', () => {
      air.passengers = [...people, NEW.passenger()];
      return ['air', 'passengers', people.length, 'first'];
    }));
}

function airRules() {
  const at = ['air', 'rules'];
  return el('section', { class: 'card' }, more('Fare rules', 'rules',
    el('p', { class: 'hint' }, 'One condition per line, as the ticket states it.'),
    grid(
      field('Refundable', [...at, 'refundable'], { w: 12, yes: 'Refundable', no: 'Non-refundable' }),
      field('Cancellation', [...at, 'cancellation'], { w: 12, kind: 'lines' }),
      field('Date change', [...at, 'change'], { w: 12, kind: 'lines' }),
      field('Other information', ['air', 'info'], { w: 12, kind: 'lines' }),
    )));
}

/** numbered: the hotel gave each room a confirmation number of its own. */
function roomBlock(at, room, { removable, numbered }) {
  const f = (label, key, o) => field(label, [...at, ...key], o);
  const guests = room.guests ?? [];
  return el('div', { class: 'item' },
    el('div', { class: 'item-head' }, el('b', {}, `Room ${at.at(-1) + 1}`), removable ? removeButton('room', at) : null),
    grid(
      f('Room type', ['type'], { w: 5 }), f('Meal plan', ['meal_plan'], { w: 3, kind: 'select', options: MEALS }), f('Adults', ['adults'], { w: 2, kind: 'number' }), f('Children’s ages', ['children_ages'], { w: 2, kind: 'list' }),
      numbered ? f('Confirmation no.', ['confirmation_no'], { w: 5, mono: true }) : null,
    ),
    guests.map((g, gi) => el('div', { class: 'row' }, grid(
      field('Title', [...at, 'guests', gi, 'title'], { w: 2, list: 'dl-title', ph: 'Title', bare: true }),
      field('Guest first name', [...at, 'guests', gi, 'first'], { w: 5, ph: 'Guest first name', bare: true }),
      field('Guest last name', [...at, 'guests', gi, 'last'], { w: 5, ph: 'Last name', bare: true }),
    ), removeButton('guest', [...at, 'guests', gi]))),
    addButton('Guest', () => {
      room.guests = [...guests, NEW.guest()];
      return [...at, 'guests', guests.length, 'first'];
    }));
}

function payRows(at, hotel) {
  const amounts = hotel.payment?.pay_at_hotel ?? [];
  const path = [...at, 'payment', 'pay_at_hotel'];
  return [
    amounts.map((_, i) => el('div', { class: 'row' }, grid(
      field('To pay at the hotel', [...path, i, 'amount'], { w: 3, kind: 'number', ph: 'Amount', bare: true }),
      field('Currency', [...path, i, 'currency'], { w: 2, list: 'dl-currency', ph: 'INR', bare: true }),
      field('What it is for', [...path, i, 'note'], { w: 7, ph: 'What it is for', bare: true }),
    ), removeButton('amount', [...path, i]))),
    addButton('Amount to pay at the hotel', () => {
      setAt(state.job, path, [...amounts, { amount: null, currency: 'INR', note: null }]);
      return [...path, amounts.length, 'amount'];
    }),
  ];
}

function hotelCard(job, hotel, i) {
  const at = ['hotels', i];
  const f = (label, key, o) => field(label, [...at, ...key], o);
  const rooms = hotel.rooms ?? [];
  const many = job.hotels.length > 1;
  const bookedHere = kindOf(job) === 'HOTEL' && !i;
  const numbered = rooms.some((r) => !isBlank(r.confirmation_no));
  const ofHotel = !numbered || !isBlank(hotel.confirmation_no);
  return el('section', { class: 'card' },
    el('div', { class: 'item-head' }, el('h2', {}, many ? `Hotel ${i + 1}` : 'Hotel'), many ? removeButton('hotel', at) : null),
    grid(
      f('Hotel name', ['name'], { w: ofHotel ? 8 : 12 }), ofHotel ? f('Confirmation no.', ['confirmation_no'], { w: 4, mono: true }) : null,
      f('Status', ['status'], { w: bookedHere ? 9 : 12, kind: 'choice', options: STATUSES }), bookedHere ? field('Booked on', ['booking_date'], { w: 3, kind: 'date' }) : null,
      f('Check-in', ['checkin', 'date'], { w: 3, kind: 'date' }), f('Time', ['checkin', 'time'], { w: 2, kind: 'time' }),
      f('Check-out', ['checkout', 'date'], { w: 3, kind: 'date' }), f('Time', ['checkout', 'time'], { w: 2, kind: 'time' }), f('Nights', ['nights'], { w: 2, kind: 'number' }),
      f('Address', ['address'], { w: 8 }), f('Phone', ['phone'], { w: 4 }),
    ),
    rooms.map((r, ri) => roomBlock([...at, 'rooms', ri], r, { removable: rooms.length > 1, numbered })),
    addButton('Room', () => {
      hotel.rooms = [...rooms, NEW.room()];
      return [...at, 'rooms', rooms.length, 'type'];
    }),
    more('More about the hotel', `hotel ${i}`, grid(
      f('Stars', ['stars'], { w: 2, kind: 'number' }), f('Email', ['email'], { w: 5 }), f('Landmark', ['landmark'], { w: 5 }),
      rooms.map((_, ri) => f(rooms.length > 1 ? `Bed, room ${ri + 1}` : 'Bed', ['rooms', ri, 'bed'], { w: 4 })),
      f('Payment', ['payment', 'mode'], { w: 4, kind: 'select', options: [['PREPAID', 'Prepaid'], ['PAY_AT_HOTEL', 'Pay at the hotel']] }),
      f('Inclusions, one per line', ['inclusions'], { w: 6, kind: 'lines' }), f('Special requests, one per line', ['special_requests'], { w: 6, kind: 'lines' }),
    ), payRows(at, hotel)),
    more('Hotel rules', `hotel rules ${i}`,
      el('p', { class: 'hint' }, 'One condition per line, as the voucher states it.'),
      grid(f('Cancellation', ['policies', 'cancellation'], { w: 12, kind: 'lines' }), f('ID rules', ['policies', 'id'], { w: 6, kind: 'lines' }), f('Other rules', ['policies', 'other'], { w: 6, kind: 'lines' }))));
}

function fareCard(fare) {
  const at = ['source_price'];
  return el('section', { class: 'card' }, more('Fare on the ticket', 'fare',
    el('p', { class: 'hint' }, 'Printed only when you choose “With price”.'),
    (fare.lines ?? []).map((_, i) => el('div', { class: 'row' }, grid(
      field('Line', [...at, 'lines', i, 'label'], { w: 8, bare: true }), field('Amount', [...at, 'lines', i, 'amount'], { w: 4, kind: 'number', bare: true }),
    ), removeButton('line', [...at, 'lines', i]))),
    grid(field('Total', [...at, 'total'], { w: 4, kind: 'number' }), field('Currency', [...at, 'currency'], { w: 3, list: 'dl-currency' }))));
}

// ---------------------------------------------------------------- drawing

export function drawForm() {
  const job = state.job;
  const open = new Set($$('#form details[open]').map((d) => d.dataset.key));
  const kind = kindOf(job);
  for (const b of $$('#kind button')) b.setAttribute('aria-pressed', String(b.dataset.value === kind));
  fill($('#form'),
    isDocument(job) ? card('Not a ticket', el('p', { class: 'hint' }, 'Its text is printed as it is, in our layout. If it is a ticket, choose Flight or Hotel above.')) : null,
    hasAir(job) ? [bookingCard(job), flightsCard(job.air), passengersCard(job.air)] : null,
    hasHotel(job) ? [...job.hotels.map((h, i) => hotelCard(job, h, i)), addButton('Another hotel', () => {
      job.hotels = [...job.hotels, NEW.hotel()];
      return ['hotels', job.hotels.length - 1, 'name'];
    })] : null,
    hasAir(job) ? airRules() : null,
    job.source_price ? fareCard(job.source_price) : null);
  for (const d of $$('#form details')) d.open = open.has(d.dataset.key);
  refresh();
}

const timeOf = (iso) => /T(\d{2}:\d{2})/.exec(iso ?? '')?.[1] ?? '';
const dayNumber = (iso) => Date.parse(`${String(iso).slice(0, 10)}T00:00Z`) / 86_400_000;

const TITLES = {
  flight(s) {
    if (isBlank(s.from?.code) && isBlank(s.to?.code)) return 'New flight';
    const days = dayNumber(s.arr) - dayNumber(s.dep);
    const weekday = Number.isFinite(dayNumber(s.dep)) ? `${new Date(`${s.dep.slice(0, 10)}T00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' })}, ${dateText(s.dep)}` : '';
    return [`${s.from?.code ?? '?'} ${timeOf(s.dep)} → ${s.to?.code ?? '?'} ${timeOf(s.arr)}${days > 0 ? ` +${days}` : ''}`, weekday].filter(Boolean).join(' · ');
  },
  person: (p, at) => `${at.at(-1) + 1}. ${[p.title, p.first, p.last].filter((x) => !isBlank(x)).join(' ') || 'New passenger'}`,
  layover(s, at) {
    const before = getAt(state.job, [...at.slice(0, -1), at.at(-1) - 1]);
    const minutes = (Date.parse(`${s.dep}Z`) - Date.parse(`${before?.arr}Z`)) / 60_000;
    const place = before?.to?.city ?? before?.to?.code;
    if (!Number.isFinite(minutes)) return `Change of plane${place ? ` in ${place}` : ''}`;
    if (minutes < 0) return 'This flight leaves before the one above lands. Check the times.';
    return `Layover${place ? ` in ${place}` : ''} · ${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
  },
};

/** What a copy cannot be made without: [{ path, text }]. Anything else that is empty prints as “—”. */
export const missing = () => (state.job ? problemsIn(jobToPrint()) : []);

const HELPFUL = /^(?:\["air","pnr"\]|\["hotels",\d+,(?:"rooms",\d+,)?"confirmation_no"\])$/;
const typed = new Set(); // paths the person has typed in

/** Colours the fields, writes the small titles and counts what is left to do. */
export function refresh() {
  for (const t of $$('#form [data-title]')) {
    const at = JSON.parse(t.dataset.at);
    t.textContent = TITLES[t.dataset.title](getAt(state.job, at) ?? {}, at);
  }
  const needs = new Map(missing().map((m) => [JSON.stringify(m.path), m.text]));
  const doubts = [];
  for (const f of $$('#form .f')) {
    const key = f.dataset.path;
    const path = pathOf(f);
    const value = getAt(state.job, path);
    const need = needs.get(key);
    let doubt = null;
    if (!need) {
      if (state.marks[key]) doubt = state.marks[key];
      else if (HELPFUL.test(key) && isBlank(value)) doubt = state.items.length ? 'Not found on the ticket. Add it if you have it.' : 'Add it if you have it.';
      else if (typed.has(key) && notInSource(path, value, state.text)) doubt = 'Not in the supplier’s file. Check the spelling.';
    }
    f.classList.toggle('need', Boolean(need));
    f.classList.toggle('doubt', Boolean(doubt));
    const says = need ? (isBlank(value) ? 'Needed' : need) : doubt;
    const small = f.querySelector('.fn');
    if (!small.dataset.odd) fill(small, says, doubt && state.marks[key] ? button('OK', () => settle(key), 'tiny', { title: 'It is right' }) : null);
    if (doubt) doubts.push(f);
  }
  const n = needs.size;
  const left = $('#left');
  left.className = `left ${n ? 'need' : doubts.length ? 'doubt' : 'ok'}`;
  left.textContent = n ? (n === 1 ? [...needs.values()][0] : `${n} fields still needed`) : doubts.length ? `${doubts.length} to check, marked yellow` : 'Everything is filled in';
}

function settle(key) {
  delete state.marks[key];
  refresh();
}

/** Scrolls to the first field that is needed (or, with none, to check) and puts the cursor in it. */
export function goToFirst() {
  const f = $('#form .f.need') ?? $('#form .f.doubt');
  if (!f) return;
  for (let d = f.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
  f.scrollIntoView({ block: 'center', behavior: 'smooth' });
  f.querySelector('input, select, textarea')?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- changes

/** Adds something and puts the cursor into the new field. run gives that field's path. */
function change(run) {
  const path = JSON.stringify(run());
  drawForm();
  const f = $$('#form .f').find((x) => x.dataset.path === path);
  f?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  f?.querySelector('input, select')?.focus({ preventScroll: true });
}

async function remove(what, path) {
  const list = getAt(state.job, path.slice(0, -1));
  const index = path.at(-1);
  const filled = JSON.stringify(list[index]).replace(/"[\w]+":|null|"S\d+"|"ADT"|"INR"|[{}[\],]/g, '').length > 0;
  if (filled && !(await ask(`Remove this ${what}?`, 'Remove', { danger: true }))) return;
  const [gone] = list.splice(index, 1);
  moveNotes(path.slice(0, -1), index);
  if (what === 'flight') {
    for (const p of listOf(state.job.air.passengers)) for (const key of ['seats', 'meals', 'extra_baggage']) if (p[key]) delete p[key][gone.id];
    if (!list.length) {
      // The journey's last flight: the journey goes too.
      state.job.air.journeys.splice(path[2], 1);
      moveNotes(path.slice(0, 2), path[2]);
    }
    updateTrip();
  }
  drawForm();
}

/** After an item is removed from a list, the notes on the ones after it move up with them. */
function moveNotes(parent, index) {
  const moved = (key) => {
    const path = JSON.parse(key);
    const inside = path.length > parent.length && parent.every((k, i) => path[i] === k);
    if (!inside || path[parent.length] < index) return key;
    if (path[parent.length] === index) return null;
    path[parent.length] -= 1;
    return JSON.stringify(path);
  };
  state.marks = Object.fromEntries(Object.entries(state.marks).map(([k, v]) => [moved(k), v]).filter(([k]) => k !== 'null'));
  const keys = [...typed].map(moved).filter(Boolean);
  typed.clear();
  keys.forEach((k) => typed.add(k));
}

function onInput(e) {
  const f = e.target.closest('.f');
  if (!f) return;
  const path = pathOf(f);
  setAt(state.job, path, readField(f));
  delete state.marks[f.dataset.path];
  typed.add(f.dataset.path);
  delete f.querySelector('.fn').dataset.odd;
  // The trip and an infant change which fields are shown.
  if (e.type === 'change' && path[0] === 'type') state.job.air.trip_type = TRIPS.find(([k]) => k === state.job.type)?.[1] ?? null;
  if (e.type === 'change' && path[1] === 'passengers' && path.at(-1) === 'type') drawForm();
  else refresh();
}

/** Times as they will print: "9:05 pm" becomes 21:05 when the field is left. */
function onLeave(e) {
  const f = e.target.closest?.('.f');
  if (!f || !['time', 'datetime'].includes(f.dataset.kind) || e.target.type !== 'text') return;
  const value = readField(f);
  if (value) e.target.value = f.dataset.kind === 'time' ? value : timeOf(value) || e.target.value;
}

/** Shows the booking in state.job, with nothing left over from the last one. */
export function openForm() {
  typed.clear();
  for (const s of flightsOf(state.job.air)) s.id ??= nextFlightId();
  $('#form').replaceChildren(); // nothing stays open from the last booking
  drawForm();
  for (const d of $$('#form details')) d.open = Boolean($('.f.need, .f.doubt', d)); // a field to look at is never hidden
}

export function wireForm() {
  const form = $('#form');
  form.addEventListener('input', onInput);
  form.addEventListener('change', onInput);
  form.addEventListener('focusout', onLeave);
  fill($('#kind'), KINDS.map(([value, text]) => button(text, () => {
    setKind(value);
    drawForm();
  }, '', { 'data-value': value })));
  $('#left').addEventListener('click', goToFirst);
}
