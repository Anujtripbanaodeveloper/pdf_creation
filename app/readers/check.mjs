/**
 * Checks on a job read from a supplier document, before the customer copy is made: is it complete
 * enough to build, and does every code and name in it appear in the supplier's own text?
 */
const TYPES = ['AIR_ONEWAY', 'AIR_RETURN', 'AIR_MULTICITY', 'HOTEL', 'PACKAGE'];
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
const list = (v) => (blank(v) ? [] : (Array.isArray(v) ? v : [v]).filter((x) => !blank(x)));
const DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;

/**
 * The booking of a file no reader knows, while Claude is not connected: empty, for the person to
 * type in beside the file. app/ui/app.js makes the same one on the website.
 */
export function blankJob() {
  return {
    type: null,
    booking_date: null,
    issued: null,
    _report: { detected_type: 'Typed in by hand from the supplier file (no reader knows its layout)', removed: [], ocr_doubts: [], notes: [] },
    _firewall: [],
  };
}

/** Problems that would stop the copy or make it wrong; an empty list means it can be built. */
export function validateJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return ['The reader returned no booking data.'];
  const problems = [];
  const type = String(job.type ?? '').toUpperCase();
  if (!TYPES.includes(type)) problems.push(`Unknown document type "${job.type ?? ''}".`);
  if (type.startsWith('AIR') || type === 'PACKAGE') {
    const air = job.air;
    if (!air || typeof air !== 'object') problems.push('No flight data.');
    else {
      if (!list(air.passengers).length) problems.push('No passengers.');
      if (!list(air.journeys).length) problems.push('No journeys.');
      for (const j of list(air.journeys)) {
        if (!list(j.segments).length) problems.push(`The ${j.label ?? ''} journey has no flights.`);
        for (const s of list(j.segments)) {
          const name = s.flight ?? s.id ?? '?';
          if (blank(s.id)) problems.push(`Flight ${name} has no id (S1, S2…).`);
          if (blank(s.flight)) problems.push('A flight has no flight number.');
          if (blank(s.from?.code) || blank(s.to?.code)) problems.push(`Flight ${name}: an airport code is missing.`);
          for (const f of ['dep', 'arr']) {
            if (blank(s[f])) problems.push(`Flight ${name}: ${f === 'dep' ? 'departure' : 'arrival'} time missing.`);
            else if (!DATE_TIME.test(String(s[f]))) problems.push(`Flight ${name}: "${s[f]}" is not a date and time like 2026-12-15T15:50.`);
          }
        }
      }
    }
  }
  if (type === 'HOTEL' || type === 'PACKAGE') {
    const hotels = list(job.hotels ?? job.hotel);
    if (!hotels.length) problems.push('No hotel data.');
    for (const h of hotels) {
      if (blank(h.name)) problems.push('A hotel has no name.');
      if (blank(h.checkin?.date) || blank(h.checkout?.date)) problems.push(`${h.name ?? 'A hotel'}: check-in or check-out date missing.`);
    }
  }
  if (job._firewall !== undefined && !Array.isArray(job._firewall)) problems.push('The supplier blocklist (_firewall) must be a list.');
  return problems;
}

/**
 * Every PNR, ticket, flight number, confirmation number and name in the job must appear in the
 * source text (spaces and case ignored). Scans and photos have no text to check against.
 */
export function crossCheck(job, sourceText) {
  const norm = (s) => String(s).replace(/\s+/g, '').toUpperCase();
  if (!sourceText || norm(sourceText).length < 50) return { scanned: true, checked: 0, missing: [] };
  const src = norm(sourceText);
  const values = [];
  const add = (label, v) => !blank(v) && values.push({ label, value: String(v) });
  const air = job.air ?? {};
  add('PNR', air.pnr);
  for (const j of list(air.journeys)) {
    add('PNR', j.pnr);
    for (const s of list(j.segments)) add('Flight', s.flight);
  }
  for (const p of list(air.passengers)) {
    add('Last name', p.last);
    add('First name', p.first);
    for (const t of list(p.eticket)) add('Ticket', t);
  }
  for (const h of list(job.hotels ?? job.hotel)) {
    add('Confirmation no.', h.confirmation_no);
    add('Hotel', h.name);
    for (const r of list(h.rooms)) for (const g of list(r.guests)) add('Guest', g.last);
  }
  const seen = new Set();
  const unique = values.filter((v) => {
    const k = `${v.label}|${norm(v.value)}`;
    return seen.has(k) ? false : seen.add(k);
  });
  return { scanned: false, checked: unique.length, missing: unique.filter((v) => !src.includes(norm(v.value))) };
}
