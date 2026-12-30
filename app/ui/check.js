// Is a booking complete enough for a copy? The page asks as the person types, the server before it prints.
const TYPES = ['AIR_ONEWAY', 'AIR_RETURN', 'AIR_MULTICITY', 'HOTEL', 'PACKAGE', 'DOCUMENT'];
const DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;

export const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
export const listOf = (v) => (isBlank(v) ? [] : (Array.isArray(v) ? v : [v]).filter((x) => !isBlank(x)));

export const hasAir = (job) => /^(?:AIR|PACKAGE)/.test(String(job?.type ?? '').toUpperCase());
export const hasHotel = (job) => /^(?:HOTEL|PACKAGE)$/.test(String(job?.type ?? '').toUpperCase());

export const isDocument = (job) => String(job?.type ?? '').toUpperCase() === 'DOCUMENT';

/** A hotel's confirmation numbers, each once: those of the whole stay ("880101, 880102"), then each room's own. */
export const confirmationsOf = (hotel) => [...new Set([hotel, ...listOf(hotel?.rooms)].flatMap((h) => String(h?.confirmation_no ?? '').split(',')).map((c) => c.trim()).filter(Boolean))];

/** What would stop the copy or make it wrong, each with the field it is about: [{ path, text }]. */
export function problemsIn(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return [{ path: [], text: 'There is no booking data.' }];
  const out = [];
  const need = (value, path, text) => isBlank(value) && out.push({ path, text });
  if (!TYPES.includes(String(job.type ?? '').toUpperCase())) out.push({ path: ['type'], text: 'Choose what this booking is.' });
  if (isDocument(job) && !listOf(job.document?.blocks).length) out.push({ path: ['document'], text: 'The document has no text.' });
  if (hasAir(job)) {
    const air = job.air ?? {};
    if (!listOf(air.passengers).length) out.push({ path: ['air', 'passengers'], text: 'Add a passenger.' });
    if (!listOf(air.journeys).some((j) => listOf(j.segments).length)) out.push({ path: ['air', 'journeys'], text: 'Add a flight.' });
    listOf(air.passengers).forEach((p, i) => need(p.last, ['air', 'passengers', i, 'last'], 'Passenger name missing.'));
    listOf(air.journeys).forEach((j, ji) => {
      const segments = listOf(j.segments);
      if (!segments.length) out.push({ path: ['air', 'journeys', ji], text: 'A journey has no flights.' });
      segments.forEach((s, si) => {
        const at = ['air', 'journeys', ji, 'segments', si];
        const name = s.flight ?? 'Flight';
        need(s.id, at, `${name} has no id (S1, S2…).`);
        need(s.flight, [...at, 'flight'], 'Flight number missing.');
        need(s.from?.code, [...at, 'from', 'code'], `${name}: departure airport missing.`);
        need(s.to?.code, [...at, 'to', 'code'], `${name}: arrival airport missing.`);
        for (const [f, word] of [['dep', 'departure'], ['arr', 'arrival']]) {
          if (isBlank(s[f])) out.push({ path: [...at, f], text: `${name}: ${word} date and time missing.` });
          else if (!DATE_TIME.test(String(s[f]))) out.push({ path: [...at, f], text: `${name}: the ${word} is not a date and time.` });
        }
      });
    });
  }
  if (hasHotel(job)) {
    const hotels = listOf(job.hotels);
    if (!hotels.length) out.push({ path: ['hotels'], text: 'Add the hotel.' });
    hotels.forEach((h, i) => {
      need(h.name, ['hotels', i, 'name'], 'Hotel name missing.');
      need(h.checkin?.date, ['hotels', i, 'checkin', 'date'], 'Check-in date missing.');
      need(h.checkout?.date, ['hotels', i, 'checkout', 'date'], 'Check-out date missing.');
    });
  }
  if (job._firewall !== undefined && !Array.isArray(job._firewall)) out.push({ path: ['_firewall'], text: 'The supplier blocklist (_firewall) must be a list.' });
  return out;
}

/**
 * The supplier's reminder to the agency, with its buying price: "Pay Amount INR 10,000 by 5 Jan to avoid auto
 * cancellation". Never for the customer. What is paid at the hotel is the guest's.
 */
export const isPayReminder = (text) => /\bpay(?:ment|able)?\b/i.test(text) && /\bauto(?:matic(?:ally)?)?[\s-]*cancel|\bcancel\w*\s+auto(?:matic(?:ally)?)?\b|\bavoid\b.*\bcancel/i.test(text)
  && !/\bat\s+(?:the\s+)?(?:hotel|property)\b/i.test(text);

const norm = (s) => String(s).replace(/\s+/g, '').toUpperCase();
// The codes and names worth looking up in the supplier's own text once someone has typed them.
const CODE_FIELDS = /^(?:pnr|flight|eticket|first|last|confirmation_no)$/;

/** True when a code or name typed into a field is nowhere in the supplier's text. */
export function notInSource(path, value, sourceText) {
  if (!CODE_FIELDS.test(String(path.at(-1))) || isBlank(value) || norm(sourceText ?? '').length < 50) return false;
  const text = norm(sourceText);
  return listOf(value).flatMap((v) => norm(v).split(',')).some((v) => !text.includes(v)); // "880101, 880102": each
}
