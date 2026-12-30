/*
 * The free reader: any flight ticket or hotel voucher → the booking, in the job format of CLAUDE.md.
 *
 * It runs in the browser, so nothing leaves the PC, on a PDF's words with their places, on the words
 * text recognition found in a screenshot (ocr.js), or on plain text (a Word file, a GDS screen).
 * Values are found next to their label, under it, or by their shape. What it cannot find stays empty
 * (null) for the person to fill in: it never guesses. Doubts are marked on the field.
 */
import { readAir } from './air.js';
import { printedIn, readBookingDate, readFare, readStatus, supplierDetails } from './booking.js';
import { readDocument } from './document.js';
import { readHotel } from './hotel.js';
import { rowsFromPages, rowsFromText } from './layout.js';
import { withoutTerms } from './own.js';
import { datesIn, isoOf } from './values.js';

const AMOUNTS = 'Read from a picture: check the amounts.';
const DIGITS = 'Read from a picture: compare the digits.';
const SOURCES = { pdf: 'the PDF', image: 'a picture', text: 'the text' };

/**
 * input: { pages: [{ boxes, ocr }], text }, either or both. supplierNames: config/firewall.json's list.
 * → { job, marks: { '["air","pnr"]': note }, text, by: what the hotel's number is }. Without a booking in it,
 * job.type is DOCUMENT and job.document holds its own text; job.type is null when there is hardly any text.
 */
export function read({ pages = [], text: typed = '' }, { supplierNames = [], source = 'pdf', today = new Date().toISOString().slice(0, 10) } = {}) {
  const rowsOf = (options) => withoutTerms([...rowsFromPages(pages, options), ...rowsFromText(typed, pages.length, options)]);
  const rows = rowsOf();
  const text = rows.map((r) => r.text).join('\n');
  const marks = {};
  const mark = (path, note) => (marks[JSON.stringify(path)] ??= note);
  const notes = [];

  const { booked, issued } = readBookingDate(rows);
  // Dates printed without a year count from the booking date, else from the earliest full date printed,
  // else from today. The reader marks each of them.
  const ref = booked ?? issued ?? rows.flatMap((r) => datesIn(r.text)).map(isoOf).filter((d) => d > '2020').sort()[0] ?? today;
  const air = readAir(rows, ref, mark);
  const { hotel = null, by = null } = readHotel(rows, ref, supplierNames, { mark, tell: (note) => notes.push(note), withFlights: Boolean(air) }) ?? {};

  const job = { type: null, booking_date: booked ?? issued, issued: null };
  if (air) Object.assign(job, { type: air.type, air: air.air });
  if (hotel) Object.assign(job, { type: air ? 'PACKAGE' : 'HOTEL', hotels: [hotel] });
  if (!job.type) {
    const document = readDocument(rowsOf({ pairs: false }));
    if (document) Object.assign(job, { type: 'DOCUMENT', document });
  }
  const status = readStatus(rows);
  if (air) air.air.status ??= status;
  else if (hotel) hotel.status = status;
  const fare = (air || hotel) && readFare(rows);
  if (fare) job.source_price = fare;
  if (source === 'image') {
    // Text recognition can misread one digit of a long number: an e-ticket or confirmation number.
    const long = (v) => /\d{10}/.test(String(v).replace(/[\s-]/g, ''));
    (air?.air.passengers ?? []).forEach((p, i) => long(p.eticket) && mark(['air', 'passengers', i, 'eticket'], DIGITS));
    if (long(hotel?.confirmation_no)) mark(['hotels', 0, 'confirmation_no'], DIGITS);
    (hotel?.rooms ?? []).forEach((r, i) => long(r.confirmation_no) && mark(['hotels', 0, 'rooms', i, 'confirmation_no'], DIGITS));
    // Or an amount. A total that its lines add up to is right.
    if (fare && !fare.lines.length) mark(['source_price', 'total'], AMOUNTS);
    if (hotel?.payment.pay_at_hotel.length) mark(['hotels', 0, 'payment', 'pay_at_hotel', 0, 'amount'], AMOUNTS);
    const rules = [[['air', 'rules'], air?.air.rules], [['hotels', 0, 'policies'], hotel?.policies]];
    for (const [at, said] of rules) for (const key of ['cancellation', 'change']) if (/\d,\d|₹|\bINR|\bRs/.test(said?.[key])) mark([...at, key], AMOUNTS);
  }

  const { found, removed } = supplierDetails(rows, supplierNames, printedIn(job));
  // TripBanao's name brands its vouchers, not BookNtravel's copy.
  if (/tripbanao/i.test(text)) found.push('TripBanao');
  job._report = { detected_type: `Read automatically from ${SOURCES[source]}`, removed, ocr_doubts: [], notes };
  job._firewall = found;
  return { job, marks, text, by };
}
