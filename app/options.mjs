/**
 * What the PC window (app/server.mjs) and the website (api/) share: how long things are kept, what the
 * page needs to know, and the choices of step 3 (logo, booking date, price, booking ID,
 * booking contact, notes) as the job's
 * `request`. A copy comes out the same from either.
 */
import fs from 'node:fs';
import path from 'node:path';
import { companyStatus, loadProfiles, PROFILE_TEXT, ROOT } from '../render.mjs';

// The user's rules (Dec 2026): a PDF is deleted 5 days after it was made, a History record after 20.
export const KEEP_PDF_DAYS = 5;
export const HISTORY_DAYS = 20;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const PROFILE_FIELDS = Object.keys(PROFILE_TEXT);

export class OptionsError extends Error {}

/** The company with its logos and what is still missing, and the supplier names the reader leaves out. */
export function pageStatus(profiles = loadProfiles()) {
  const company = companyStatus(null, profiles);
  const saved = profiles[company.key];
  const details = Object.fromEntries(PROFILE_FIELDS.map((f) => [f, typeof saved[f] === 'string' && !saved[f].includes('{{') ? saved[f] : '']));
  // The page shows a small copy of each logo (logos/web/); the PDF gets the full one.
  const small = (file) => `web/${path.parse(file).name}.webp`;
  const urlOf = (file) => `/logos/${fs.existsSync(path.join(ROOT, 'logos', small(file))) ? small(file) : path.basename(file)}`;
  const logos = company.logos.map((l) => ({ key: l.key, label: l.label, url: encodeURI(urlOf(l.file)) }));
  const firewall = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'firewall.json'), 'utf8'));
  return { company: { ...company, details, logos }, suppliers: firewall.supplier_names, keepDays: KEEP_PDF_DAYS };
}

const amountOf = (typed) => {
  const s = String(typed ?? '').replace(/[,\s₹]/g, '');
  return s === '' ? null : Number(s);
};

const line = (typed, max) => String(typed ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;

/** options: what the page sent; company: companyStatus() of render.mjs. */
export function buildRequest(options, company, job) {
  const o = options ?? {};
  const price = String(o.price ?? 'HIDE').toUpperCase();
  if (!['HIDE', 'SOURCE', 'CUSTOM'].includes(price)) throw new OptionsError('Choose how to show the price.');
  const logo = company.logos.some((l) => l.key === o.logo) ? o.logo : company.defaultLogo;
  const notes = String(o.notes ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 20).map((x) => x.slice(0, 500));
  const request = { company: company.key, logo, price, show_booking_date: o.bookingDate !== 'HIDE', booking_id: line(o.bookingId, 40), customer: line(o.customer, 200), notes };
  if (price === 'CUSTOM') {
    const [amount, gst] = [amountOf(o.amount), amountOf(o.gst)];
    if (!(amount > 0) || amount > 1e9) throw new OptionsError('Type the amount the customer pays.');
    if (gst !== null && !(gst >= 0 && gst <= 1e9)) throw new OptionsError('GST must be an amount, or left empty.');
    request.custom = { amount, gst, gst_mode: o.gstMode === 'extra' ? 'extra' : 'included' };
  }
  if (price === 'SOURCE' && !job?.source_price && job?.type !== 'DOCUMENT') throw new OptionsError('This ticket shows no fare. Choose another price.');
  return request;
}
