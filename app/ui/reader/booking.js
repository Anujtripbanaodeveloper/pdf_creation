// What flights and hotels share: the status, when it was booked, the fare, and the supplier's own details.
import { confirmationsOf } from '../check.js';
import { blank, findValue, findValues, labelled, uniq } from './layout.js';
import { amountIn, datesIn, isoOf, timesIn } from './values.js';

// ---------------------------------------------------------------- status and booking date

const STATUS = [
  [/\b(?:confirmed|ticketed)\b|^(?:HK|OK|TK|KK)\d*$/i, 'CONFIRMED'],
  [/\b(?:on\s*hold|pending|awaiting)\b/i, 'ON HOLD'],
  [/\bwait\s*-?list(?:ed)?\b/i, 'WAITLISTED'],
  [/\bcancel+ed\b/i, 'CANCELLED'],
];
const statusOf = (t) => STATUS.find(([re]) => re.test(t))?.[1] ?? null;

/** The booking's status, only when the document shows it: a label, a badge, or "Your booking is confirmed". */
export function readStatus(rows) {
  const named = findValue(rows, /\b(?:booking\s+|ticket\s+|reservation\s+)?status\b/i, (t) => (t.length < 60 ? statusOf(t) : null));
  if (named) return named.value;
  for (const [k, row] of rows.entries()) {
    const told = /\byour\s+(?:booking|ticket|reservation|flight)\s+(?:is|has\s+been)\s+(\w+(?:\s\w+)?)/i.exec(row.text);
    // "If your flight is cancelled …" is a rule, not this booking's status.
    const rule = told && /\b(?:if|when|whenever|unless|once|should|in\s+case)\b/i.test(`${rows[k - 1]?.text ?? ''} ${row.text.slice(0, told.index)}`);
    if (told && !rule && statusOf(told[1])) return statusOf(told[1]);
    for (const c of row.cells) {
      if (c.t.split(' ').length > 3 || /\b(?:free|policy|charges?|till|by|not)\b/i.test(c.t)) continue;
      const letters = c.t.replace(/\s/g, '');
      const word = statusOf(c.t) ?? (letters === letters.toUpperCase() ? statusOf(letters) : null);
      if (word) return word;
    }
  }
  return null;
}

/** When it was booked and issued, as far as printed: { booked: "2026-12-13T22:18", issued: "2026-12-13" }. */
export function readBookingDate(rows) {
  const stamp = (t) => {
    const d = datesIn(t)[0];
    const day = isoOf(d);
    if (!day || d.index > 24) return null;
    const time = timesIn(t.slice(d.index + d.length, d.index + d.length + 16))[0];
    return time ? `${day}T${time.hm}` : day;
  };
  const inText = (label) => {
    for (const row of rows) {
      const m = label.exec(row.text);
      const value = m && stamp(row.text.slice(m.index + m[0].length));
      if (value) return value;
    }
    return null;
  };
  const booked = findValue(rows, /\b(?:booking\s+(?:date|time)(?:\s*(?:&|and)\s*time)?|booked\s+on|date\s+of\s+booking|purchase\s+date)\b/i, stamp)?.value;
  const issued = findValue(rows, /\b(?:issued?\s*(?:on|date)|date\s+of\s+issue|ticketing\s+date|voucher\s+date)\b/i, stamp)?.value;
  return { booked: booked ?? inText(/\bbooked\s+on\s+/i), issued: (issued ?? inText(/\bissued\s+on\s+/i))?.slice(0, 10) ?? null };
}

// ---------------------------------------------------------------- fare

const FARE_LINES = [
  [/^base\s+(?:fare|price)$/i, 'Base fare'],
  [/^(?:airline\s+)?(?:taxes?|fees?)\b.{0,30}$/i, 'Taxes and fees'],
  [/^(?:convenience\s+fees?|other\s+charges|meals?\b.{0,40}charges?|seat.{0,30}charges?)$/i, null],
];
const TOTAL = /^(?:grand\s+total|total(?:\s+(?:price|fare|amount|cost|paid))*(?:\s*\([^)]*\))?|(?:paid\s+)?amount(?:\s+paid)?)\s*:?\s*(?=$|₹|INR|Rs|[A-Z]{3}\s?\d|\d)/i;
const MONEY = /^\W{0,3}(?:[A-Z]{2,3}\.?\s?)?\W{0,2}\d/i;

/** The gross fare, for "With price". Its lines only when they add up to the total. */
export function readFare(rows) {
  let total = null;
  for (const place of labelled(rows, TOTAL, { under: 1 })) {
    const money = place.texts.map((t) => (MONEY.test(t.text) ? amountIn(t.text) : null)).find((m) => m?.amount > 0);
    if (money && (!total || /total/i.test(place.cell.t))) total = money;
  }
  if (!total) return null;
  const lines = [];
  for (const { cells: [first, second] } of rows) {
    const known = second && FARE_LINES.find(([re]) => re.test(first.t));
    const money = known && amountIn(second.t);
    if (money?.amount > 0) lines.push({ label: known[1] ?? first.t, amount: money.amount });
  }
  const adds = Math.abs(lines.reduce((n, l) => n + l.amount, 0) - total.amount) < 1;
  return { currency: total.currency ?? 'INR', lines: adds ? lines : [], total_label: 'Total', total: total.amount };
}

// ---------------------------------------------------------------- what must never print

const SUPPLIER_ID = /\b(?:booking\s*(?:ids?|nos?\.?|numbers?|ref(?:erence)?(?:\s*(?:nos?\.?|numbers?|ids?))?)|trip\s*ids?|itinerary\s*(?:id|no\.?|number)|order\s*(?:id|no\.?)|transaction\s*(?:id|no\.?)|voucher\s*(?:nos?\.?|numbers?))(?![a-z])/i;
const HELP = /\b(?:customer\s+(?:care|support|service)|help\s?line|support|call\s+(?:us|centre|center))\b/i;
const PHONE = /(?:\(?\+\d{1,3}\)?[\s-]?)?\d[\d\s-]{6,}\d/g;

/** The codes a copy shows, and the hotel's own phone and email: none of these may be blocked as a supplier's. */
export const printedIn = (job) => [
  job.air?.pnr,
  ...(job.air?.journeys ?? []).map((j) => j.pnr),
  ...(job.air?.passengers ?? []).flatMap((p) => p.eticket ?? []),
  ...(job.hotels ?? []).flatMap((h) => [h.phone, h.email, ...confirmationsOf(h)]),
].filter((v) => !blank(v));

const letters = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
/** True for a number that the copy prints itself. A longer one around it ("NH9712…" around "9712…") is not. */
export const isPrinted = (value, printed) => printed.some((p) => letters(p).includes(letters(value)));

/**
 * The supplier's booking IDs, emails and help lines found in the document: the renderer refuses to
 * print them. printed: the values the copy does show, never blocked.
 */
export function supplierDetails(rows, supplierNames, printed) {
  const names = supplierNames.map(letters).filter((n) => n.length >= 3);
  const isSupplier = (t) => names.some((n) => letters(t).includes(n));
  const found = [];
  const removed = [];
  const add = (value, what) => {
    const v = value.trim();
    if (letters(v).length < 5 || found.includes(v) || isPrinted(v, printed)) return;
    found.push(v);
    removed.push(what);
  };
  for (const id of findValues(rows, SUPPLIER_ID, (t) => /^(?=[A-Z_-]*\d)[A-Z0-9][A-Z0-9_-]{5,30}(?![A-Za-z0-9])/i.exec(t)?.[0])) add(id.value, `Supplier booking ID (${id.value})`);
  rows.forEach((row, k) => {
    for (const cell of row.cells) {
      for (const m of cell.t.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) if (isSupplier(m[0].split('@')[1])) add(m[0], 'Supplier email');
      const heading = rows[k - 1]?.cells.find((c) => Math.abs(c.x0 - cell.x0) < 2 * cell.h)?.t ?? '';
      if (HELP.test(cell.t) || isSupplier(cell.t) || HELP.test(heading)) for (const m of cell.t.matchAll(PHONE)) add(m[0], 'Supplier phone number');
    }
  });
  const text = rows.map((r) => r.text).join('\n');
  for (const name of supplierNames) {
    if (new RegExp(`(?<![A-Za-z])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z])`, 'i').test(text)) removed.push(`Supplier name (${name})`);
  }
  return { found, removed: uniq(removed) };
}
