#!/usr/bin/env node
/*
 * render.mjs: builds a branded CUSTOMER COPY (A4 PDF) from a job file.
 *
 *   node render.mjs jobs/<job>.json [--logo <key>] [--out output] [--keep-html] [--no-verify]
 *
 * The job holds the booking exactly as the supplier document shows it (format: CLAUDE.md and
 * samples/). The company and logo come from config/profiles.json, the supplier blocklist from
 * config/firewall.json. The look is the user's own format (23 Dec 2026: "in that exact format"),
 * measured from their sample ticket. The chosen logo changes the logo, name, tagline and contacts.
 *
 * The page is laid out in HTML and printed by headless Edge or Chrome over the DevTools protocol,
 * so nothing needs installing (Node 22+ for its built-in WebSocket). After printing,
 * tools/verify.py re-reads the PDF: every code must be there exactly, nothing on the blocklist may
 * be, and each page gets a PNG preview in work/previews/.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { confirmationsOf, isPayReminder } from './app/ui/check.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DASH = '—';

// Page geometry in mm. The header and footer are drawn from the paper's edge; the body starts and
// ends clear of them.
const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN = 14;
const MARGIN_TOP = 29.1;
const MARGIN_BOTTOM = 20.6;
const PX_PER_MM = 96 / 25.4;

const TYPES = ['AIR_ONEWAY', 'AIR_RETURN', 'AIR_MULTICITY', 'HOTEL', 'PACKAGE', 'DOCUMENT'];
const PRICE_MODES = ['HIDE', 'SOURCE', 'CUSTOM'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// The format's colours, the same for both logos.
const NAVY = '#1C3D66';
const GOLD = '#C9A253';
const GOLD_TEXT = '#E6CF97';
const INK = '#1E2A3A';
const TEXT = '#3A4657';
const GREY = '#6B7788';
const LINE = '#DCE6F2';
const LIGHT = '#EEF6FF';
const LIGHT_LINE = '#D6E6F7';

const MEAL_PLANS = {
  EP: 'Room only',
  RO: 'Room only',
  CP: 'Breakfast included',
  BB: 'Breakfast included',
  MAP: 'Breakfast + one major meal',
  HB: 'Breakfast + dinner',
  AP: 'All meals included',
  FB: 'All meals included',
  AI: 'All inclusive',
};

const SSR_TEXT = {
  WCHR: 'Wheelchair assistance',
  WCHS: 'Wheelchair assistance (cannot climb stairs)',
  WCHC: 'Wheelchair assistance (fully immobile)',
  MAAS: 'Meet and assist',
  UMNR: 'Unaccompanied minor',
  BSCT: 'Bassinet',
  BLND: 'Visually impaired passenger',
  DEAF: 'Hearing impaired passenger',
  PETC: 'Pet in cabin',
  EXST: 'Extra seat',
  CBBG: 'Cabin baggage seat',
  XBAG: 'Excess baggage',
  VGML: 'Vegetarian meal (vegan)',
  VLML: 'Vegetarian meal (lacto-ovo)',
  AVML: 'Asian vegetarian meal',
  VJML: 'Vegetarian Jain meal',
  JNML: 'Jain meal',
  HNML: 'Hindu meal',
  MOML: 'Muslim meal',
  KSML: 'Kosher meal',
  DBML: 'Diabetic meal',
  CHML: 'Child meal',
  BBML: 'Baby meal',
  GFML: 'Gluten-free meal',
  LSML: 'Low-salt meal',
  LFML: 'Low-fat meal',
  NLML: 'Low-lactose meal',
  BLML: 'Bland meal',
  SFML: 'Seafood meal',
  FPML: 'Fruit platter meal',
  RVML: 'Raw vegetarian meal',
  VOML: 'Vegetarian oriental meal',
};

const CURRENCY_SYMBOL = { INR: '₹', USD: '$', EUR: '€', GBP: '£', AED: 'AED ', SGD: 'S$', AUD: 'A$', CAD: 'C$', JPY: '¥', THB: 'THB ', MYR: 'RM ' };

// ---------------------------------------------------------------- small helpers

class JobError extends Error {}
const fail = (message) => {
  throw new JobError(message);
};
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const pad2 = (n) => String(n).padStart(2, '0');
const list = (v) => (blank(v) ? [] : (Array.isArray(v) ? v : [v]).filter((x) => !blank(x)));
const upper = (v) => String(v ?? '').trim().toUpperCase();
const titleCase = (s) => String(s).toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
const age = (x) => `${x} ${Number(x) === 1 ? 'yr' : 'yrs'}`;

/** What the report needs: fields printed as a dash or left out, warnings, and SPECIAL NOTES lines. */
class Ctx {
  missing = new Map();
  omitted = [];
  warnings = [];
  notes = [];

  dash(field, where) {
    const at = this.missing.get(field) ?? [];
    if (where && !at.includes(where)) at.push(where);
    this.missing.set(field, at);
    return DASH;
  }

  val(v, field, where) {
    return blank(v) ? this.dash(field, where) : esc(v);
  }

  omit(what) {
    if (!this.omitted.includes(what)) this.omitted.push(what);
  }

  warn(message) {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }

  note(html, warn = false) {
    if (!this.notes.some((n) => n.html === html)) this.notes.push({ html, warn });
  }
}

// ---------------------------------------------------------------- dates, times, money, names

function when(s, what) {
  if (blank(s)) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(String(s).trim());
  if (!m) fail(`${what}: "${s}" is not YYYY-MM-DD or YYYY-MM-DDTHH:MM`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const hasTime = m[4] !== undefined;
  const hh = hasTime ? Number(m[4]) : 0;
  const mi = hasTime ? Number(m[5]) : 0;
  const day = Date.UTC(y, mo - 1, d);
  const check = new Date(day);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || hh > 23 || mi > 59) fail(`${what}: "${s}" is not a real date or time`);
  return { y, mo, d, hh, mi, hasTime, day, at: Date.UTC(y, mo - 1, d, hh, mi) };
}

const fmtDate = (p) => `${pad2(p.d)} ${MON[p.mo - 1]} ${p.y}`;
const dayName = (p) => DAY[new Date(p.day).getUTCDay()];
const fmtDayDate = (p) => `${dayName(p).slice(0, 3)}, ${fmtDate(p)}`;
const fmtLongDate = (p) => `${dayName(p)}, ${fmtDate(p)}`;
const fmtTime = (p) => `${pad2(p.hh)}:${pad2(p.mi)}`;
const fileDate = (p) => `${pad2(p.d)}${MON[p.mo - 1]}${p.y}`;
const daysBetween = (a, b) => Math.round((b.day - a.day) / 86400000);
const fmtMinutes = (min) => {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h ${pad2(m)}m` : `${m}m`;
};

/** A time as the source writes it, in 24-hour HH:MM where the form is recognisable. */
function clock(t) {
  if (blank(t)) return null;
  const s = String(t).trim();
  let m = /^(\d{1,2})[:.](\d{2})(?:\s*(?:hrs?|hours))?$/i.exec(s);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) return `${pad2(Number(m[1]))}:${m[2]}`;
  m = /^(\d{1,2})(?:[:.](\d{2}))?\s*([AP])\.?\s*M\.?$/i.exec(s);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) {
    const h = (Number(m[1]) % 12) + (m[3].toUpperCase() === 'P' ? 12 : 0);
    return `${pad2(h)}:${m[2] ?? '00'}`;
  }
  m = /^(\d{2})(\d{2})\s*(?:hrs?|hours)$/i.exec(s);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) return `${m[1]}:${m[2]}`;
  if (/^(12\s*)?noon$/i.test(s)) return '12:00';
  return s;
}

function amount(v, what) {
  if (blank(v)) return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[,\s₹]/g, ''));
  if (!Number.isFinite(n)) fail(`${what}: "${v}" is not a number`);
  return n;
}

/** "₹ 1,25,000" for rupees, with paise only when there are some ("₹ 6,901.60"); other currencies keep their symbol. */
function money(n, currency = 'INR', symbol = undefined) {
  const [int, frac] = Math.abs(n).toFixed(2).split('.');
  const cur = upper(currency || 'INR');
  const rest = int.slice(0, -3);
  const grouped = cur === 'INR' ? `${rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},` : ''}${int.slice(-3)}` : int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const mark = cur === 'INR' ? '₹' : (symbol ?? CURRENCY_SYMBOL[cur] ?? cur).trim();
  return `${mark} ${n < 0 ? '−' : ''}${grouped}${frac === '00' ? '' : `.${frac}`}`;
}

const TITLES = { MR: 'Mr', MRS: 'Mrs', MS: 'Ms', MISS: 'Miss', MSTR: 'Mstr', MASTER: 'Master', DR: 'Dr', PROF: 'Prof', CAPT: 'Capt' };
const titleWord = (t) => (blank(t) ? '' : TITLES[upper(t).replace(/\./g, '')] ?? String(t).trim());

/** All-capitals names become Title Case ("RIYA" -> "Riya"); anything else is kept as written. */
function softCase(s) {
  const v = String(s ?? '').trim();
  if (!v || v !== v.toUpperCase()) return v;
  return v.toLowerCase().replace(/(^|[\s\-'’])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
}

/** "Mr Rohan Sharma" (the user's format). All-capitals names are softened, the spelling is the source's. */
function personName(p) {
  if (typeof p === 'string') return p.trim();
  return [titleWord(p?.title), softCase(p?.first), softCase(p?.last)].filter(Boolean).join(' ');
}

function terminal(t) {
  if (blank(t)) return null;
  const s = String(t).trim();
  const m = /^(?:terminal|term\.?|t)\s*[-:]?\s*([0-9]{1,2}[A-Z]?|[A-Z])$/i.exec(s) ?? /^([0-9]{1,2}[A-Z]?)$/i.exec(s);
  return m ? `T${m[1].toUpperCase()}` : s;
}
const terminalText = (t) => (/^T\w{1,3}$/.test(t) ? `Terminal ${t.slice(1)}` : t);

function statusOf(raw) {
  // Not stated in the source: it prints as "—", with no badge and no watermark.
  if (blank(raw)) return { text: 'not stated in the source', label: DASH, tone: 'neutral', ok: true, unknown: true };
  const text = upper(raw);
  const tone = text === 'CONFIRMED' ? 'green' : text.startsWith('CANCEL') ? 'red' : 'amber';
  return { text, label: titleCase(text), tone, ok: text === 'CONFIRMED' };
}

const maskPassport = (p) => {
  const s = String(p).replace(/\s+/g, '');
  return 'X'.repeat(Math.max(s.length - 4, 0)) + s.slice(-4);
};

// ---------------------------------------------------------------- icons

const ICONS = {
  plane: { fill: true, d: '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>' },
  bed: { d: '<path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/>' },
  clock: { d: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>' },
  moon: { d: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>' },
  star: { fill: true, d: '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.9-6.2-3.3L5.8 21.1 7 14.2l-5-4.9 6.9-1z"/>' },
};

/** Inline SVG with its colour in attributes, so it also works inside the header and footer templates. */
function icon(name, color, size = 3.8, extra = '') {
  const ic = ICONS[name];
  const paint = ic.fill ? `fill="${color}" stroke="none"` : `fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
  return `<svg viewBox="0 0 24 24" ${paint} style="width:${size}mm;height:${size}mm;flex:none;${extra}">${ic.d}</svg>`;
}

// ---------------------------------------------------------------- inputs

function readJson(file, what) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    fail(`Cannot read the ${what} file: ${file}`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    fail(`The ${what} file is not valid JSON (${file}): ${e.message}`);
  }
}

// What a copy prints of the company. A logo may carry its own (config/profiles.json).
const PROFILE_TEXT = { name: 'Company name', phone: 'Phone', website: 'Website' };
const unfilled = (v) => blank(v) || /\{\{/.test(String(v));

/** The company with the chosen logo. A phone or website that is not filled in is simply not printed. */
function resolveProfile(profiles, request) {
  const keys = Object.keys(profiles).filter((k) => !k.startsWith('_'));
  // With a single company profile the request need not name it; with several it must.
  if (blank(request?.company) && keys.length !== 1) fail('Company is missing from the request: ask which company profile to use.');
  const company = blank(request?.company) ? keys[0] : String(request.company);
  const key = keys.find((k) => upper(k) === upper(company) || upper(profiles[k].name) === upper(company));
  if (!key) fail(`No company profile "${company}" in config/profiles.json (have: ${keys.join(', ')}).`);
  const p = { ...profiles[key] };

  const logos = p.logos ?? {};
  const logoKeys = Object.keys(logos);
  if (!logoKeys.length) fail(`Profile ${key} has no logos.`);
  const wanted = blank(request.logo) ? p.default_logo ?? logoKeys[0] : String(request.logo);
  const fileOf = (k) => (typeof logos[k] === 'string' ? logos[k] : logos[k]?.file);
  const logoKey = logoKeys.find((k) => upper(k) === upper(wanted)) ?? logoKeys.find((k) => upper(path.parse(String(fileOf(k))).name) === upper(wanted));
  if (!logoKey) fail(`Profile ${key} has no logo "${wanted}" (have: ${logoKeys.map((k) => `${k} = ${fileOf(k)}`).join(', ')}).`);
  const spec = typeof logos[logoKey] === 'string' ? { file: logos[logoKey] } : logos[logoKey];
  if (unfilled(spec.file)) fail(`Logo ${logoKey} of profile ${key} has no file yet.`);
  const logoPath = path.resolve(ROOT, spec.file);
  if (!fs.existsSync(logoPath)) fail(`Logo file not found: ${logoPath}`);

  // A logo's own name, tagline, phone and website come before the company's.
  for (const f of [...Object.keys(PROFILE_TEXT), 'tagline']) if (!blank(spec[f])) p[f] = String(spec[f]);
  for (const f of Object.keys(PROFILE_TEXT)) if (unfilled(p[f])) p[f] = null;
  p.name ??= spec.label ?? '';
  return { key, ...p, logoKey, logoPath, logoWidth: spec.width ?? 108 };
}

function dataUri(file) {
  const ext = path.extname(file).toLowerCase();
  const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.gif': 'image/gif' }[ext];
  if (!mime) fail(`Unsupported image type ${ext} (use PNG, JPG, WEBP or SVG): ${file}`);
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}

const AIRLINE_DIR = path.join(ROOT, 'assets', 'airlines');

/**
 * The airline's own logo: the job's airline_logo (an image data: URI, or a file in assets/airlines),
 * else assets/airlines/<code>.png|jpg|webp|svg. Other paths are ignored, so a job cannot pull an
 * arbitrary file into the page.
 */
function airlineLogo(seg) {
  if (!blank(seg.airline_logo)) {
    const v = String(seg.airline_logo).trim();
    if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/.test(v)) return v.replace(/\s+/g, '');
    const p = path.resolve(ROOT, v);
    if (p.startsWith(AIRLINE_DIR + path.sep) && fs.existsSync(p)) return dataUri(p);
  }
  const code = airlineCode(seg);
  if (!code) return null;
  for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'svg']) {
    const p = path.join(AIRLINE_DIR, `${code}.${ext}`);
    if (fs.existsSync(p)) return dataUri(p);
  }
  return null;
}

function airlineCode(seg) {
  if (!blank(seg.airline_code)) return upper(seg.airline_code);
  const m = /^([A-Z0-9]{2})\s*-?\s*\d/i.exec(String(seg.flight ?? '').trim());
  return m ? upper(m[1]) : null;
}

// Indian airports (IATA), the same list as app/readers/mmt.py. A flight touching any other airport
// is international: it decides the terms printed and the connection minimum.
const INDIA_AIRPORTS = new Set(
  `AGR AGX AJL AKD AMD ATQ AYJ BBI BDQ BEK BEP BHJ BHO BHU BKB BLR BOM BPM BUP CBD CCJ CCU CDP CJB
  CNN COK DBD DBR DED DEL DGH DHM DIB DIU DMU GAU GAY GDB GOI GOP GOX GWL HBX HGI HJR HSR HSS HYD IDR
  IMF ISK IXA IXB IXC IXD IXE IXG IXH IXI IXJ IXK IXL IXM IXN IXP IXQ IXR IXS IXT IXU IXV IXW IXY IXZ
  JAI JDH JGA JGB JLR JRG JRH JSA KJB KLH KNU KQH KUU LKO LUH MYQ MZU NAG NDC NMI NVY PAB PAT PBD PGH
  PNQ PNY PUT PYG RAJ RDP REW RJA RMD RPR RQY RUP SAG SDW SHL SLV STV SXR SXV TCR TEI TEZ TIR TNI TRV
  MAA HDO DXN KTU GBI AIP RRK IXX PYB TJV SSE COH LTU OMN TRZ UDR VDY VGA VNS VTZ ZER`.split(/\s+/),
);

/** The company's terms and conditions (config/terms.json), printed under Important Information. */
let termsCache = null;
const companyTerms = () => (termsCache ??= readJson(path.join(ROOT, 'config', 'terms.json'), 'terms'));

// ---------------------------------------------------------------- the booking model

function prepareAir(job, ctx) {
  const air = job.air;
  if (!air) fail(`A ${job.type} job needs an "air" section.`);
  const journeys = list(air.journeys);
  if (!journeys.length) fail('air.journeys is empty: there must be at least one journey with segments.');
  const segs = [];
  journeys.forEach((j, ji) => {
    const s = list(j.segments);
    if (!s.length) fail(`air.journeys[${ji}] has no segments.`);
    s.forEach((seg) => {
      seg._id = seg.id ?? `S${segs.length + 1}`;
      seg._label = blank(seg.flight) ? seg._id : String(seg.flight);
      seg._dep = when(seg.dep, `${seg._label} departure`);
      seg._arr = when(seg.arr, `${seg._label} arrival`);
      seg._journey = ji;
      segs.push(seg);
    });
    j._label = blank(j.label) ? (journeys.length === 1 ? 'Onward' : job.type === 'AIR_RETURN' || job.type === 'PACKAGE' ? (ji === 0 ? 'Onward' : 'Return') : `Journey ${ji + 1}`) : titleCase(j.label);
  });
  // Domestic or international: the job says so; the airport codes check it, or decide when it doesn't.
  const codes = [...new Set(segs.flatMap((s) => [s.from?.code, s.to?.code]).filter((c) => !blank(c)).map(upper))];
  const abroad = codes.filter((c) => !INDIA_AIRPORTS.has(c));
  const isWord = () => abroad.length > 1 ? `${abroad.join(', ')} are not Indian airports` : `${abroad[0]} is not an Indian airport`;
  if (typeof air.international === 'boolean') {
    air._intl = air.international;
    if (!air._intl && abroad.length) ctx.warn(`Marked domestic, but ${isWord()}: the domestic terms are printed. Check "International".`);
    if (air._intl && codes.length && !abroad.length) ctx.warn('Marked international, but every airport is in India: the international terms are printed. Check "International".');
  } else if (codes.length) {
    // Every airport known and in India leaves no doubt. The list could miss an Indian airport, so "abroad" is said.
    air._intl = abroad.length > 0;
    if (air._intl) ctx.warn(`Domestic or international is not stated: international, because ${isWord()}. Check "International".`);
    else if (segs.some((s) => blank(s.from?.code) || blank(s.to?.code))) ctx.warn('Domestic or international is not stated: domestic, because every airport with a code is in India. Check "International".');
  } else {
    air._intl = true;
    ctx.warn('Domestic or international is not stated and there are no airport codes: the international terms are printed. Check "International".');
  }

  const pax = list(air.passengers);
  if (!pax.length) fail('air.passengers is empty.');
  pax.forEach((p, i) => {
    p._n = i + 1;
    p._name = personName(p);
  });

  // Connections inside a journey: computed from the source's own local times at the same airport.
  for (const j of journeys) {
    j._connections = [];
    const s = list(j.segments);
    for (let i = 1; i < s.length; i += 1) {
      const prev = s[i - 1];
      const next = s[i];
      const c = { at: prev.to?.code ?? next.from?.code, city: prev.to?.city };
      if (prev._arr?.hasTime && next._dep?.hasTime) {
        c.minutes = Math.round((next._dep.at - prev._arr.at) / 60000);
        if (c.minutes < 0) ctx.warn(`Connection at ${c.at}: ${next._label} leaves before ${prev._label} lands. Check the times in the source.`);
      } else {
        ctx.warn(`Connection at ${c.at}: times missing, layover not calculated.`);
      }
      const intl = Boolean(prev.intl ?? air._intl) || Boolean(next.intl ?? air._intl);
      c.stopover = c.minutes >= 24 * 60;
      c.short = c.minutes !== undefined && c.minutes >= 0 && !c.stopover && c.minutes < (intl ? 120 : 90);
      c.intl = intl;
      if (prev.to?.code && next.from?.code && upper(prev.to.code) !== upper(next.from.code)) c.airportChange = [upper(prev.to.code), upper(next.from.code)];
      const t1 = terminal(prev.to?.terminal);
      const t2 = terminal(next.from?.terminal);
      if (!c.airportChange && t1 && t2 && t1 !== t2) c.terminalChange = [t1, t2];
      j._connections.push(c);
    }
  }

  const pnrs = [...new Set([air.pnr, ...journeys.map((j) => j.pnr)].filter((v) => !blank(v)).map(String))];
  return { air, journeys, segs, pax, pnrs, status: statusOf(air.status) };
}

function prepareHotels(job, ctx) {
  const hotels = list(job.hotels ?? job.hotel);
  if (!hotels.length) fail(`A ${job.type} job needs a "hotels" list.`);
  hotels.forEach((h, i) => {
    h._label = blank(h.name) ? `Hotel ${i + 1}` : String(h.name);
    h._in = when(h.checkin?.date, `${h._label} check-in`);
    h._out = when(h.checkout?.date, `${h._label} check-out`);
    h._nights = h._in && h._out ? daysBetween(h._in, h._out) : null;
    const given = blank(h.nights) ? null : Number(h.nights);
    if (h._nights !== null && h._nights <= 0) ctx.warn(`${h._label}: check-out is not after check-in. Check the dates in the source.`);
    if (h._nights !== null && given !== null && given !== h._nights) {
      ctx.warn(`${h._label}: the source says ${given} night(s) but its dates give ${h._nights}. The copy shows ${h._nights}; confirm before sending.`);
    }
    if (h._nights === null && given !== null) h._nights = given;
    h._status = statusOf(h.status);
    h._rooms = list(h.rooms);
  });
  return hotels.sort((a, b) => (a._in?.day ?? 0) - (b._in?.day ?? 0));
}

// ---------------------------------------------------------------- page blocks

const code = (v) => `<span class="code">${esc(v)}</span>`;
const DOT = '<span class="dot">·</span>';

/** A heading in small capitals with a line to the right edge, then its blocks. It stays with the first. */
function section(title, blocks) {
  if (!blocks.length) return '';
  const [first, ...rest] = blocks;
  return `<div class="keep">${heading(title)}${first}</div>${rest.join('')}`;
}

const heading = (title) => `<h2><span>${title}</span></h2>`;

/** The passenger or guest the copy is made out to: the first adult, or the lead guest. */
function leadPerson(model) {
  if (model.air) return model.air.pax.find((p) => upper(p.type) === 'ADT') ?? model.air.pax[0];
  const guests = list(model.hotels?.[0]?._rooms?.[0]?.guests);
  return guests.find((g) => g?.lead) ?? guests[0];
}

/** The dark strip at the top: who, the airline PNR or confirmation number, and our booking ID. */
function heroStrip(kind, model, job, profile, ctx) {
  const lead = personName(leadPerson(model));
  const cells = [[kind === 'HOTEL' ? 'Lead guest' : 'Lead passenger', lead ? `<b class="who${lead.length > 26 ? ' long' : ''}">${esc(lead)}</b>` : ctx.dash('Lead name', 'top strip')]];
  const codes = (label, values, field) => cells.push([label, `<b class="ref${values.join(' ').length > 9 ? ' long' : ''}">${values.length ? someOf(values) : ctx.dash(field, 'top strip')}</b>`]);
  if (model.air) codes('Airline PNR', model.air.pnrs, 'Airline PNR');
  if (model.hotels) codes(kind === 'PKG' ? 'Hotel confirmation' : 'Confirmation no.', [...new Set(model.hotels.flatMap(confirmationsOf))], 'Hotel confirmation no.');
  if (!blank(job.request.booking_id)) cells.push([`${esc(profile.name)} booking ID`, `<b class="who">${code(job.request.booking_id)}</b>`]);
  else if (kind !== 'PKG') cells.push(['Booking status', `<b class="who">${model.overall.unknown ? ctx.dash('Booking status', 'top strip') : esc(model.overall.label)}</b>`]);
  return `<div class="hero keep">${cells.map(([label, value]) => `<div><small>${label}</small>${value}</div>`).join('')}</div>`;
}

/** Four numbers at most: "101, 102, 103 and 9 more". The others stand on the cards, or with their rooms. */
const someOf = (values) => (values.length > 4 ? `${values.slice(0, 3).map(code).join(', ')} <small>and ${values.length - 3} more</small>` : values.map(code).join(', '));

/** "Booked on Tue, 22 Dec 2026, 14:48": on the first card, unless the request leaves it out. */
function bookedOn(job, ctx) {
  if (job.request.show_booking_date === false) return '';
  const booked = when(job.booking_date, 'booking_date');
  if (!booked) {
    ctx.omit('Booking date (not in the source)');
    return '';
  }
  return `Booked on ${fmtDayDate(booked)}${booked.hasTime ? `, ${fmtTime(booked)}` : ''}`;
}

const dotted = (parts) => parts.filter(Boolean).join(` ${DOT} `);
const pill = (text, cls = '') => `<span class="pill ${cls}">${text}</span>`;
const statusPill = (s) => (s.unknown || s.ok ? '' : pill(esc(s.label), s.tone));

function stopsText(seg) {
  if (blank(seg.stops) || Number(seg.stops) === 0 || /^non.?stop$/i.test(String(seg.stops))) return '';
  if (typeof seg.stops === 'number') return `${seg.stops} stop${seg.stops > 1 ? 's' : ''}${blank(seg.via) ? '' : ` via ${seg.via}`}`;
  return String(seg.stops);
}

const refundText = (rules) => (blank(rules?.refundable) || String(rules.refundable).length > 24 ? null : String(rules.refundable).trim().replace(/\.$/, ''));

function refundPill(rules) {
  const text = refundText(rules);
  if (!text) return '';
  return pill(esc(text), /^(?:fully\s+)?refundable$/i.test(text.trim()) ? 'green' : 'amber');
}

/** The top band of a card: a picture, a title with a line or two under it, and pills. */
function cardHead(picture, title, lines, pills) {
  return `<div class="c-head">${picture}<div class="c-title"><b>${title}</b>${lines.filter(Boolean).map((l) => `<div>${l}</div>`).join('')}</div><div class="pills">${pills.join('')}</div></div>`;
}

function flightCard(seg, journey, model, job, ctx) {
  const where = seg._label;
  const logo = airlineLogo(seg);
  const badge = logo ? `<img class="badge" src="${logo}" alt="">` : `<div class="badge">${esc(airlineCode(seg) ?? '✈')}</div>`;
  const pnr = model.air.pnrs.length > 1 ? (journey.pnr ?? model.air.air.pnr) : null;
  const first = seg === model.air.segs[0];
  const cabin = blank(seg.cabin) ? '' : `${esc(seg.cabin)}${blank(seg.fare_brand) ? '' : ` (${esc(seg.fare_brand)})`}`;
  if (!cabin) ctx.omit(`Cabin (${where}: not in the source)`);
  const details = dotted([
    blank(seg.operated_by) ? '' : `Operated by ${esc(seg.operated_by)}`,
    blank(seg.aircraft) ? '' : esc(seg.aircraft),
    blank(seg.rbd) ? '' : `Class ${esc(seg.rbd)}`,
    blank(seg.fare_basis) ? '' : `Fare basis ${esc(seg.fare_basis)}`,
  ]);
  const head = cardHead(
    badge,
    dotted([ctx.val(seg.airline, 'Airline', where), ctx.val(seg.flight, 'Flight number', where)]),
    [dotted([`${esc(journey._label)} Journey`, first ? bookedOn(job, ctx) : '', pnr ? `PNR ${code(pnr)}` : '']), details],
    [blank(seg.status) ? '' : statusPill(statusOf(seg.status)), first ? refundPill(model.air.air.rules) : '', cabin ? pill(cabin, 'line') : ''],
  );

  const plus = seg._dep && seg._arr ? daysBetween(seg._dep, seg._arr) : 0;
  const end = (ap, t, side) => {
    const name = side === 'from' ? 'Departure' : 'Arrival';
    const term = terminal(ap?.terminal);
    if (!term) ctx.omit(`Terminal at ${upper(ap?.code) || name.toLowerCase()} (${where}: not in the source)`);
    if (blank(ap?.airport)) ctx.omit(`Airport name of ${upper(ap?.code) || name.toLowerCase()} (${where}: not in the source)`);
    return `<div class="end ${side}">
      <div class="iata">${blank(ap?.code) ? ctx.dash('Airport code', where) : esc(upper(ap.code))}</div>
      <div class="time">${t?.hasTime ? fmtTime(t) : ctx.dash(`${name} time`, where)}${side === 'to' && plus ? `<sup>${plus > 0 ? '+' : ''}${plus}</sup>` : ''}</div>
      <div class="date">${t ? fmtLongDate(t) : ctx.dash(`${name} date`, where)}</div>
      ${blank(ap?.city) ? '' : `<div class="city">${esc(softCase(ap.city))}</div>`}
      ${blank(ap?.airport) ? '' : `<div class="airport">${esc(softCase(ap.airport))}</div>`}
      ${term ? `<span class="term">${esc(terminalText(term))}</span>` : ''}
    </div>`;
  };
  const stops = stopsText(seg);
  const sector = `${esc(upper(seg.from?.code) || DASH)} → ${esc(upper(seg.to?.code) || DASH)}`;
  return `<div class="card keep">${head}
    <div class="c-body">${end(seg.from, seg._dep, 'from')}
      <div class="mid"><b>${blank(seg.duration) ? ctx.dash('Flight duration', where) : esc(seg.duration)}</b>${routeLine('plane')}<small>${sector}</small>${stops ? `<em>${esc(stops)}</em>` : ''}</div>
      ${end(seg.to, seg._arr, 'to')}</div>
    ${baggageBand(seg, model, ctx)}</div>`;
}

const routeLine = (name) => `<div class="route"><i></i>${icon(name, NAVY, 3.1, name === 'plane' ? 'transform:rotate(90deg);' : '')}<i></i></div>`;

const bagOf = (p, seg) => p.baggage?.[seg._id] ?? seg.baggage ?? {};
const bagKey = (b) => `${b.checkin ?? ''}|${b.cabin ?? ''}`;
/** True when every passenger has the same allowance on this flight; else the table says who has what. */
const sameBaggage = (seg, pax) => new Set(pax.map((p) => bagKey(bagOf(p, seg)))).size === 1;

function baggageBand(seg, model, ctx) {
  const { pax } = model.air;
  const row = (right) => `<div class="c-foot"><strong>Baggage allowance · per passenger</strong><span>${right}</span></div>`;
  if (!sameBaggage(seg, pax)) return row('As shown for each passenger below');
  const b = bagOf(pax[0], seg);
  const one = (label, v) => `<span><b>${label}:</b> ${blank(v) ? ctx.dash(`${label} baggage`, seg._label) : esc(v)}</span>`;
  return row(`${one('Check-in', b.checkin)}<i></i>${one('Cabin', b.cabin)}`);
}

function connectionStrip(c) {
  const where = esc(c.city ? `${c.city} (${upper(c.at)})` : upper(c.at));
  const parts = [`${c.stopover ? 'Stopover' : 'Layover'} in ${where}`];
  if (c.minutes !== undefined && c.minutes >= 0) parts.push(`<b>${fmtMinutes(c.minutes)}</b>`);
  if (c.terminalChange) parts.push(`Change of terminal ${esc(c.terminalChange[0])} → ${esc(c.terminalChange[1])}`);
  if (c.airportChange) parts.push(`Change of airport ${esc(c.airportChange[0])} → ${esc(c.airportChange[1])}`);
  if (c.short) parts.push('<b class="warn">Short connection – proceed quickly</b>');
  return `<div class="layover">${icon('clock', GOLD, 3.2)}<span>${dotted(parts)}</span></div>`;
}

/** One card per flight; a layover strip stays with the flight that follows it. */
function flightCards(model, job, ctx) {
  return model.air.journeys.flatMap((j) => list(j.segments).map((seg, i) => {
    const card = flightCard(seg, j, model, job, ctx);
    return i ? `<div class="keep">${connectionStrip(j._connections[i - 1])}${card}</div>` : card;
  }));
}

/** The table with the dark head. Up to 8 rows stay on one page; a longer one goes on, head repeated. */
function table(heads, rows) {
  const html = `<div class="t-box${rows.length <= 8 ? ' keep' : ''}"><table><thead><tr>${heads.map(([text, width]) => `<th style="width:${width}%">${text}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  return { html, long: rows.length > 8 };
}

/** A heading and its table; a table that runs over the page keeps the heading with its first rows. */
const tableSection = (title, t) => (t.long ? `<div class="stay-with">${heading(title)}</div>${t.html}` : section(title, [t.html]));

const line = (text) => `<div class="t-main">${text}</div>`;
const sub = (text) => `<div class="t-sub">${text}</div>`;
const PAX_WORD = { ADT: ['Adult', 'Adults'], CHD: ['Child', 'Children'], INF: ['Infant', 'Infants'] };
const count = (n, [one, many]) => `${n} ${n === 1 ? one : many}`;
const sectorOf = (s) => `${esc(upper(s.from?.code))}–${esc(upper(s.to?.code))}`;

function passengerCell(p, model, ctx) {
  const where = `Passenger ${p._n}`;
  const type = upper(p.type);
  if (!type) ctx.omit(`Passenger type (${where}: not in the source)`);
  const dob = when(p.dob, `${where} date of birth`);
  const lines = [dotted([PAX_WORD[type]?.[0] ?? esc(type), dob ? `DOB ${pad2(dob.d)}-${pad2(dob.mo)}-${dob.y}` : ''])];
  if (type === 'INF') {
    const adult = model.air.pax[Number(p.infant_with) - 1];
    if (adult) lines.push(`Travelling with ${esc(adult._name)}`);
    else ctx.warn(`Passenger ${p._n} is an infant but the job does not say which adult they travel with (infant_with).`);
  }
  if (!blank(p.ff)) lines.push(`Frequent flyer ${code(p.ff)}`);
  if (!blank(p.passport)) lines.push(`Passport ${code(maskPassport(p.passport))}`);
  const { segs } = model.air;
  const differs = segs.filter((s) => !sameBaggage(s, model.air.pax));
  const bagText = (s) => {
    const b = bagOf(p, s);
    return `Check-in ${blank(b.checkin) ? DASH : esc(b.checkin)}, cabin ${blank(b.cabin) ? DASH : esc(b.cabin)}`;
  };
  const each = differs.length !== segs.length || new Set(differs.map(bagText)).size > 1;
  for (const s of each ? differs : differs.slice(0, 1)) lines.push(`${each && segs.length > 1 ? `${sectorOf(s)}: ` : 'Baggage: '}${bagText(s)}`);
  return `<div class="t-name">${blank(p._name) ? ctx.dash('Passenger name', where) : esc(p._name)}</div>${lines.filter(Boolean).map(sub).join('')}`;
}

function ticketCell(p, model, ctx) {
  const tickets = list(p.eticket).map(String);
  if (!tickets.length) return `<b class="t-code">${ctx.dash('Ticket no.', `Passenger ${p._n}`)}</b>`;
  // One ticket per journey: say which is which.
  const { journeys } = model.air;
  const each = tickets.length > 1 && tickets.length === journeys.length;
  return tickets.map((t, i) => `<div class="t-code">${each ? `<small>${esc(journeys[i]._label)}</small> ` : ''}${code(t)}</div>`).join('');
}

function seatCell(p, model, ctx) {
  const { segs } = model.air;
  const has = segs.filter((s) => [p.seats, p.meals, p.extra_baggage].some((x) => !blank(x?.[s._id])));
  if (!has.length) {
    ctx.omit('Seats and meals (not in the source: printed as "Not selected", "Meal: N/A")');
    return line('Not selected') + sub('Meal: N/A');
  }
  return segs.map((s) => {
    const [seat, meal, bag] = [p.seats, p.meals, p.extra_baggage].map((x) => (/^(?:n\/?a|none|no seat selected|not selected)$/i.test(String(x?.[s._id] ?? '').trim()) ? null : x?.[s._id]));
    return line(`${segs.length > 1 ? `<small>${sectorOf(s)}</small> ` : ''}${blank(seat) ? 'Not selected' : /^\d/.test(seat) ? `Seat ${esc(seat)}` : esc(seat)}`)
      + sub(dotted([`Meal: ${blank(meal) ? 'N/A' : esc(meal)}`, blank(bag) ? '' : `Extra baggage: ${esc(bag)}`]));
  }).join('');
}

const IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/;

function passengerSection(model, ctx) {
  const { pax } = model.air;
  const counts = Object.entries(PAX_WORD).map(([k, words]) => [pax.filter((p) => upper(p.type) === k).length, words]).filter(([n]) => n);
  const known = counts.reduce((s, [n]) => s + n, 0) === pax.length;
  const title = `Passenger details · ${known ? counts.map(([n, words]) => count(n, words)).join(', ') : count(pax.length, ['Passenger', 'Passengers'])}`;
  // The airline's own barcode, taken from the supplier's PDF. It is never made up.
  const barcodes = pax.some((p) => IMAGE.test(p.barcode ?? ''));
  if (!barcodes) ctx.omit('Barcode column (no barcode for each passenger in the source)');
  const rows = pax.map((p) => {
    const cells = [passengerCell(p, model, ctx), ticketCell(p, model, ctx), seatCell(p, model, ctx)];
    if (barcodes) cells.push(IMAGE.test(p.barcode ?? '') ? `<img class="barcode" src="${p.barcode.replace(/\s+/g, '')}" alt="">` : DASH);
    return cells;
  });
  const widths = barcodes ? [32.7, 24.9, 23.7, 18.7] : [38, 29, 33];
  const heads = ['Passenger', 'E-ticket no.', 'Seat / Meal', 'Barcode'].slice(0, widths.length);
  return tableSection(title, table(heads.map((h, i) => [h, widths[i]]), rows));
}

// ---------------------------------------------------------------- hotels, in the same cards

/** How many rooms a line stands for: "4 × Classic Room" is four. */
const roomsIn = (r) => Number(/^(\d{1,2})\s*[x×]\s/i.exec(r?.type ?? '')?.[1] ?? 1);
const roomCount = (h) => h._rooms.reduce((n, r) => n + roomsIn(r), 0);

function mealText(r) {
  if (blank(r.meal_plan) && blank(r.meal_words)) return null;
  const plan = upper(r.meal_plan);
  const words = blank(r.meal_words) ? MEAL_PLANS[plan] : String(r.meal_words);
  if (blank(r.meal_plan)) return esc(words);
  return words ? `${esc(plan)} – ${esc(words)}` : esc(plan);
}

/** all: the voucher says only how many stay in all rooms together, which the card shows. */
function occupancy(r, ctx, where, all) {
  const ages = list(r.children_ages);
  const kids = blank(r.children) ? ages.length : Number(r.children);
  if (blank(r.adults) && !blank(all)) return '';
  const adults = blank(r.adults) ? `${ctx.dash('Adults', where)} Adults` : count(Number(r.adults), PAX_WORD.ADT);
  return kids ? `${adults}, ${count(kids, PAX_WORD.CHD)}${ages.length ? ` (${ages.map(age).join(', ')})` : ''}` : adults;
}

function hotelSections(model, job, ctx) {
  const many = model.hotels.length > 1;
  return model.hotels.flatMap((h, hi) => {
    const where = h._label;
    const stars = Math.max(0, Math.min(7, Math.round(Number(h.stars) || 0)));
    const payMode = upper(h.payment?.mode);
    const booked = !model.air && hi === 0 ? bookedOn(job, ctx) : '';
    // The strip has one hotel's numbers. More of them stand here, unless each is printed with its room.
    const confs = confirmationsOf(h);
    const byRoom = confs.length > 1 && h._rooms.some((r) => !blank(r.confirmation_no));
    const numbers = many && byRoom ? someOf(confs) : many || (confs.length > 4 && !byRoom) ? confs.map(code).join(', ') : '';
    const head = cardHead(
      `<div class="badge">${icon('bed', GOLD_TEXT, 5)}</div>`,
      `${ctx.val(h.name, 'Hotel name', where)}${stars ? `<span class="stars">${icon('star', GOLD, 2.9).repeat(stars)}</span>` : ''}`,
      [ctx.val(h.address, 'Hotel address', where), blank(h.landmark) ? '' : `Landmark: ${esc(h.landmark)}`, dotted([numbers ? `Confirmation no. ${numbers}` : '', booked])],
      [statusPill(h._status), payMode === 'PREPAID' ? pill('Prepaid', 'green') : payMode === 'PAY_AT_HOTEL' ? pill('Pay at hotel', 'amber') : ''],
    );
    const end = (label, d, time, side) => `<div class="end ${side}">
      <span class="term">${label}</span>
      <div class="iata">${d ? `${pad2(d.d)} ${MON[d.mo - 1]}` : ctx.dash(`${label} date`, where)}</div>
      <div class="time">${time ? esc(time) : ctx.dash(`${label} time`, where)}</div>
      <div class="date">${d ? fmtLongDate(d) : ''}</div>
    </div>`;
    const nights = h._nights === null ? ctx.dash('Nights', where) : count(h._nights, ['Night', 'Nights']);
    const contact = [['Phone', h.phone], ['Email', h.email]].filter(([, v]) => !blank(v)).map(([label, v]) => `<span><b>${label}:</b> ${esc(v)}</span>`);
    if (!contact.length) ctx.omit(`Hotel phone and email (${where}: not in the source)`);
    const card = `<div class="card keep">${head}
      <div class="c-body">${end('Check-in', h._in, clock(h.checkin?.time), 'from')}
        <div class="mid"><b>${nights}</b>${routeLine('moon')}${h._rooms.length ? `<small>${dotted([count(roomCount(h), ['Room', 'Rooms']), h._rooms.some((r) => blank(r.adults)) && !blank(h.people) ? esc(h.people) : ''])}</small>` : ''}</div>
        ${end('Check-out', h._out, clock(h.checkout?.time), 'to')}</div>
      ${contact.length ? `<div class="c-foot"><strong>Hotel contact</strong><span>${contact.join('<i></i>')}</span></div>` : ''}</div>`;

    // Rows that stand for several rooms ("4 × Classic Room") say how many each; otherwise rooms have a number.
    const grouped = h._rooms.some((r) => roomsIn(r) > 1);
    const named = h._rooms.some((r) => list(r.guests).length);
    const rows = h._rooms.map((r, i) => {
      const w = `${where}, room ${i + 1}`;
      const which = h._rooms.length < 2 || blank(r.type) || roomsIn(r) > 1 ? '' : grouped ? '1 × ' : `Room ${i + 1}: `;
      const guests = list(r.guests).map((g) => `<div class="t-name">${esc(personName(g))}${g?.lead ? ' <small>Lead guest</small>' : ''}</div>`).join('');
      if (blank(r.bed)) ctx.omit(`Bed type (${w}: not in the source)`);
      // A voucher often names the lead guest only: the other rooms then show how many stay in them.
      if (!guests && named) ctx.omit(`Guest names (${w}: not in the source)`);
      const people = occupancy(r, ctx, w, h.people);
      const under = people ? sub(people) : '';
      return [
        guests ? `${guests}${under}` : `<div class="t-name">${(named && people) || ctx.dash('Guest names', w)}</div>${named ? '' : under}`,
        [
          line(`<b>${which}${ctx.val(r.type, 'Room type', w)}</b>`),
          blank(r.bed) || upper(r.type).includes(upper(r.bed)) ? '' : sub(esc(r.bed)),
          byRoom ? sub(`Confirmation no. ${blank(r.confirmation_no) ? ctx.dash('Confirmation no.', w) : code(r.confirmation_no)}`) : '',
        ].join(''),
        line(mealText(r) ?? ctx.dash('Meal plan', w)),
      ];
    });
    if (!rows.length) ctx.dash('Room details', where);
    const inclusions = list(h.inclusions);
    return [
      card,
      rows.length ? tableSection(`${many ? `${esc(h._label)} · ` : ''}Guest &amp; room details`, table([['Guests', 38], ['Room', 34], ['Meal plan', 28]], rows)) : '',
      inclusions.length ? section('Inclusions', [infoCard(inclusions.map(esc))]) : '',
    ];
  });
}

// ---------------------------------------------------------------- the fare

function fareStrip(cells, [label, value]) {
  return `<div class="fare keep"><div class="parts">${cells.map(([l, v]) => `<div><small>${l}</small><b>${v}</b></div>`).join('')}</div><div class="total"><small>${label}</small><b>${value}</b></div></div>`;
}

function fareSection(job, model, ctx) {
  const blocks = [];
  const mode = upper(job.request.price);
  if (mode === 'SOURCE') {
    const sp = job.source_price;
    if (!sp) {
      blocks.push(fareStrip([], ['Total price', ctx.dash('Source price', 'fare details')]));
      ctx.warn('Price mode is SOURCE but the job has no source_price: the fare shows "—".');
    } else {
      const cur = sp.currency ?? 'INR';
      const lines = list(sp.lines).map((l) => ({ label: l.label, n: amount(l.amount, `source_price line "${l.label}"`) }));
      const total = amount(sp.total, 'source_price.total');
      const sum = lines.reduce((s, l) => s + (l.n ?? 0), 0);
      if (total !== null && lines.length && Math.abs(sum - total) > 0.5) ctx.warn(`Fare lines add up to ${money(sum, cur, sp.symbol)} but the total is ${money(total, cur, sp.symbol)}. Check the fare in the source.`);
      blocks.push(fareStrip(lines.map((l) => [esc(l.label), l.n === null ? DASH : money(l.n, cur, sp.symbol)]), [esc(/^total$/i.test(sp.total_label ?? 'total') ? 'Total price' : sp.total_label), total === null ? ctx.dash('Total price', 'fare details') : money(total, cur, sp.symbol)]));
    }
  } else if (mode === 'CUSTOM') {
    const c = job.request.custom ?? {};
    const n = amount(c.amount, 'request.custom.amount');
    if (n === null) fail('Price is CUSTOM but request.custom.amount is missing: ask the user for the amount.');
    const gst = amount(c.gst, 'request.custom.gst');
    const cur = c.currency ?? 'INR';
    const extra = upper(c.gst_mode) === 'EXTRA';
    const cells = gst === null ? [] : extra ? [['Amount', money(n, cur)], ['GST', money(gst, cur)]] : [['Includes GST', money(gst, cur)]];
    blocks.push(fareStrip(cells, ['Total amount paid', money(extra && gst !== null ? n + gst : n, cur)]));
  }
  // Amounts payable at the hotel are shown whatever the price mode.
  for (const h of model.hotels ?? []) {
    for (const p of list(h.payment?.pay_at_hotel)) {
      const n = amount(p.amount, `${h._label} pay_at_hotel`);
      const which = model.hotels.length > 1 ? ` (${esc(h._label)})` : '';
      blocks.push(`<div class="keep payhotel"><b>Payable at hotel: ${n === null ? DASH : money(n, p.currency ?? 'INR', p.symbol)}</b>${blank(p.note) ? '' : ` – ${esc(p.note)}`}${which}</div>`);
    }
  }
  const contact = blank(job.request.customer) ? '' : `<div class="contact">Booking contact <b>${esc(job.request.customer)}</b></div>`;
  if (!blocks.length) return contact;
  blocks[blocks.length - 1] += contact;
  return section('Fare details', blocks);
}

// ---------------------------------------------------------------- any other document, as it is

const PRICE = /(?:₹|\bRs\b\.?|\bINR\b|\bUSD\b|\bAED\b|\bEUR\b|\bGBP\b|\bSGD\b|\bTHB\b|[$€£฿])\s*\d|\d\s*(?:\/-|₹|INR\b)|\b(?:price|cost|total|fare|amount|rate)\b[^.]{0,40}\b\d{1,3}(?:,\d{2,3})+\b/i;
const CONDITION = /cancel|refund|penalt|amend|no.?show|date change/i; // these keep their amounts, whatever the price mode
const ID_LABEL = /\b(?:booking|trip|itinerary|order|transaction|voucher|quote)\s*(?:id|ref(?:erence)?|no\.?|number)\b/i;

/** The document's own lines in our layout, less the supplier's details and (price HIDE or CUSTOM) its prices. */
function documentSections(job, ctx, terms, names) {
  const blocked = terms.filter((t) => t.trim()).map(termPattern);
  const keepPrices = upper(job.request.price) === 'SOURCE';
  const removed = [];
  let prices = 0;
  // "our TripBanao representative" → "our representative": only a name before another word can go alone.
  const unnamed = (text) => names.filter((n) => n.trim()).reduce((s, n) => s.replace(new RegExp(`${termPattern(n).source}\\s+(?=[A-Za-z])`, 'gi'), ''), String(text));
  const clearOf = (text) => !ID_LABEL.test(text) && !isPayReminder(text) && !blocked.some((re) => re.test(text));
  const allowed = (text) => {
    if (!clearOf(text)) {
      removed.push(text.length > 90 ? `${text.slice(0, 90)}…` : text);
      return false;
    }
    if (keepPrices || CONDITION.test(text) || !PRICE.test(text)) return true;
    prices += 1;
    return false;
  };
  const html = [];
  for (const raw of list(job.document?.blocks)) {
    const b = { ...raw, h: raw.h && unnamed(raw.h), p: raw.p && unnamed(raw.p) };
    if (b.h) {
      if (allowed(b.h)) html.push({ head: true, html: b.big ? heading(esc(b.h)) : `<div class="doc-h">${esc(b.h)}</div>` });
    } else if (b.p) {
      // Sentence by sentence, so one supplier name does not take the whole paragraph with it.
      const text = String(b.p).split(/(?<=[.!?])(?<!\b(?:Rs|No|Nos|Mr|Mrs|Ms|Dr|St|approx)\.)\s+(?=[A-Z0-9])/i).filter(allowed).join(' ');
      // A name can also stand across two sentences.
      if (text && !blocked.some((re) => re.test(text))) html.push({ html: `<p class="doc-p keep">${esc(text)}</p>` });
    } else {
      // The supplier's cells go one by one; a price takes its whole line.
      const cells = list(b.cells).map(([x, t]) => [Number(x), unnamed(t)]).filter((c) => clearOf(c[1]) || allowed(c[1]));
      if (!cells.length || !allowed(cells.map((c) => c[1]).join(' '))) continue;
      const widths = cells.map((c, i) => Math.max(0.01, (cells[i + 1]?.[0] ?? 1) - c[0]));
      const columns = [Math.max(0, cells[0][0]), ...widths].map((w) => `minmax(0,${w.toFixed(3)}fr)`).join(' ');
      html.push({ html: `<div class="doc-row keep" style="grid-template-columns:${columns}"><span></span>${cells.map((c) => `<span>${esc(c[1])}</span>`).join('')}</div>` });
    }
  }
  if (!html.length) fail('Nothing of this document is left to print.');
  const gone = [...new Set(removed)];
  if (gone.length) ctx.warn(`Left out as supplier details: ${gone.join(' | ')}`);
  if (prices) ctx.warn(`${prices} line(s) with a price were left out. Look through the copy: a price written without a currency sign can remain.`);
  ctx.warn('This is not a ticket or voucher the reader knows, so its text was printed as it is. Pictures and colours in it are not carried over.');
  // A heading stays with what follows it.
  const out = [];
  let heads = '';
  for (const b of html) {
    if (b.head) heads += b.html;
    else {
      out.push(heads ? `<div class="keep">${heads}${b.html}</div>` : b.html);
      heads = '';
    }
  }
  return [...out, heads];
}

function collectNotes(job, model, ctx) {
  for (const n of list(job.request.notes)) ctx.note(esc(n));
  if (model.air) {
    for (const p of model.air.pax) {
      for (const s of list(p.ssr)) {
        const ssr = upper(s.code);
        const text = s.text ?? SSR_TEXT[ssr];
        const segs = list(s.segments).map((id) => model.air.segs.find((x) => x._id === id)?._label ?? id);
        ctx.note(`${esc(ssr)}${text ? ` – ${esc(text)}` : ''} &nbsp;•&nbsp; ${esc(p._name)}${segs.length ? ` &nbsp;•&nbsp; ${segs.map(esc).join(', ')}` : ''}`);
      }
    }
    for (const j of model.air.journeys) {
      for (const c of j._connections) {
        const at = esc(c.city ? `${c.city} (${upper(c.at)})` : upper(c.at));
        if (c.short) ctx.note(`Short connection in ${at}: only ${fmtMinutes(c.minutes)} between flights. Proceed quickly to the next departure gate.`, true);
        if (c.terminalChange) ctx.note(`Change of terminal in ${at}: arrive at ${esc(terminalText(c.terminalChange[0]))}, depart from ${esc(terminalText(c.terminalChange[1]))}.`, true);
        if (c.airportChange) ctx.note(`Change of airport: arrive at ${esc(c.airportChange[0])}, depart from ${esc(c.airportChange[1])}.`, true);
        if (c.short || c.terminalChange || c.airportChange) {
          const bits = [c.short && `short (${fmtMinutes(c.minutes)}; ${c.intl ? 'international' : 'domestic'} minimum ${c.intl ? '2h 00m' : '1h 30m'})`, c.terminalChange && `terminal change ${c.terminalChange.join(' → ')}`, c.airportChange && `airport change ${c.airportChange.join(' → ')}`];
          ctx.warn(`Connection in ${upper(c.at)}: ${bits.filter(Boolean).join(', ')}.`);
        }
      }
    }
  }
  for (const h of model.hotels ?? []) {
    for (const r of list(h.special_requests)) ctx.note(`${esc(r)} – Requested – subject to availability${model.hotels.length > 1 ? ` (${esc(h._label)})` : ''}`);
  }
  if (model.air && model.hotels) {
    const onward = list(model.air.journeys[0].segments);
    const lands = onward[onward.length - 1]._arr;
    const first = model.hotels[0];
    if (lands && first._in && lands.day !== first._in.day) {
      ctx.note(`Please note: the hotel check-in date (${fmtDate(first._in)}) is not the flight arrival date (${fmtDate(lands)}).`, true);
      ctx.warn(`Package date mismatch: check-in ${fmtDate(first._in)} vs arrival ${fmtDate(lands)}.`);
    }
    if (model.air.journeys.length > 1) {
      const leaves = list(model.air.journeys[model.air.journeys.length - 1].segments)[0]._dep;
      const last = model.hotels[model.hotels.length - 1];
      if (leaves && last._out && leaves.day !== last._out.day) {
        ctx.note(`Please note: the hotel check-out date (${fmtDate(last._out)}) is not the return flight date (${fmtDate(leaves)}).`, true);
        ctx.warn(`Package date mismatch: check-out ${fmtDate(last._out)} vs return flight ${fmtDate(leaves)}.`);
      }
    }
  }
}

/** Points in a card, two columns when there are more than a few. A very long card may run over the page. */
function infoCard(items) {
  const length = items.map((i) => plainText(i.html ?? i).length).reduce((a, b) => a + b, 0);
  const cls = [items.length > 3 ? 'two' : '', length < 3000 ? 'keep' : 'runs'].filter(Boolean).join(' ');
  return `<div class="info ${cls}"><ul>${items.map((i) => (typeof i === 'string' ? `<li>${i}</li>` : `<li class="${i.warn ? 'warn' : ''}">${i.html}</li>`)).join('')}</ul></div>`;
}

/** A section of points. A long card only keeps its heading with its first lines. */
function infoList(title, items) {
  if (!items.length) return '';
  const card = infoCard(items);
  return card.startsWith('<div class="info keep') || card.startsWith('<div class="info two keep') ? section(title, [card]) : `<div class="stay-with">${heading(title)}</div>${card}`;
}

/** The supplier's rules word for word. One that does not say what it is about gets that in front: "Cancellation: ₹3,500 …". */
const rulesOf = (subject, says, rules) => list(rules).map((r) => (says.test(r) ? String(r) : `${subject}: ${r}`));
const cancelRules = (rules) => rulesOf('Cancellation', /cancel|refund|no.?show/i, rules);
const changeRules = (rules) => rulesOf('Date change', /chang|re-?schedul|re-?issu|amend/i, rules);

function infoSections(model, ctx, kind) {
  const out = [];
  const pkg = kind === 'PKG';
  const forCustomer = (rules) => list(rules).filter((r) => {
    if (!isPayReminder(r)) return true;
    ctx.warn(`Left out, the supplier's payment reminder to you: “${r}”`);
    return false;
  });
  if (model.air) {
    const { rules = {}, info, _intl } = model.air.air;
    out.push(infoList(pkg ? 'Important information · Flights' : 'Important information', list(companyTerms()[_intl ? 'air_international' : 'air_domestic']).map(esc)));
    // This ticket's own rules.
    const own = [...(refundText(rules) || blank(rules.refundable) ? [] : [rules.refundable]), ...cancelRules(forCustomer(rules.cancellation)), ...changeRules(forCustomer(rules.change))];
    if (!own.length) ctx.omit('Cancellation / change rules (not in the source)');
    out.push(infoList('Rules of this ticket', [...own, ...forCustomer(info)].map(esc)));
  }
  const hotels = model.hotels ?? [];
  if (hotels.length) out.push(infoList(pkg ? 'Important information · Hotel' : 'Important information', list(companyTerms().hotel).map(esc)));
  for (const h of hotels) {
    // Each hotel's own cancellation policy and rules.
    const pol = h.policies ?? {};
    const cancel = cancelRules(forCustomer(pol.cancellation));
    if (!cancel.length) ctx.omit(`Hotel cancellation policy (${h._label}: not in the source)`);
    out.push(infoList(`Hotel policy${hotels.length > 1 ? ` · ${esc(h._label)}` : ''}`, [...cancel, ...forCustomer(pol.id), ...forCustomer(pol.other)].map(esc)));
  }
  return out;
}

// ---------------------------------------------------------------- header, footer, page

function headerInner(profile, logoUri, docTitle) {
  return `<div style="display:flex;height:8.2pt"><div style="width:70.7%;background:${NAVY}"></div><div style="flex:1;background:${GOLD}"></div></div>
    <div style="display:flex;justify-content:space-between;align-items:center;height:51pt;margin-top:11.3pt;padding:0 ${MARGIN}mm">
      <img src="${logoUri}" style="display:block;max-width:${profile.logoWidth}pt;max-height:51pt;margin-left:5pt;object-fit:contain">
      <span style="font-family:'Tinos Doc',serif;font-weight:700;font-size:24pt;letter-spacing:.04em;margin-right:-.04em;color:${NAVY};white-space:nowrap">${esc(docTitle)}</span>
    </div>`;
}

/** pages: "Page X of Y" is printed only when a copy has more than one page. */
function footerInner(profile, pages) {
  const number = pages ? `<div style="position:absolute;left:0;right:0;bottom:3.5pt;text-align:center;font-size:6.5pt;color:#B9C8DA">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>` : '';
  const contacts = [profile.phone && `<b style="color:${GOLD_TEXT}">${esc(profile.phone)}</b>`, profile.website && esc(profile.website)].filter(Boolean);
  const tagline = blank(profile.tagline) ? '' : `<span style="width:.7pt;height:9pt;background:#5E7A9B"></span><span style="font-size:7.3pt;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:${GOLD_TEXT}">${esc(profile.tagline)}</span>`;
  return `<div style="position:relative;display:flex;justify-content:space-between;align-items:center;height:44.8pt;padding:0 ${MARGIN}mm;background:${NAVY};color:#fff;white-space:nowrap">
      <div style="display:flex;align-items:center;gap:8.5pt"><span style="font-family:'Tinos Doc',serif;font-size:12pt">${esc(profile.name)}</span>${tagline}</div>
      <div style="font-size:8.5pt">${contacts.join('<span style="color:#9DB0C6"> &nbsp;·&nbsp; </span>')}</div>${number}
    </div>
    <div style="height:6pt;background:${GOLD}"></div>`;
}

// One file per weight: Chromium turns a variable font into drawings, which makes the PDF five times larger.
// Arimo and Tinos have the widths of Arial and Times New Roman, and Archivo Black stands in for Arial Black.
const FONTS = [
  ['Arimo Doc', 'Arimo-Regular', 400], ['Arimo Doc', 'Arimo-Bold', 700], ['Tinos Doc', 'Tinos-Regular', 400], ['Tinos Doc', 'Tinos-Bold', 700], ['Black Doc', 'ArchivoBlack-Regular', '400 900'],
];
let fontCss = null;
function fontFaces() {
  fontCss ??= FONTS.map(([family, file, weight]) => {
    const data = fs.readFileSync(path.join(ROOT, 'assets', 'fonts', `${file}.ttf`)).toString('base64');
    return { family, css: `@font-face{font-family:'${family}';src:url(data:font/ttf;base64,${data}) format('truetype');font-weight:${weight};font-style:normal}` };
  });
  const join = (keep) => fontCss.filter(keep).map((f) => f.css).join('');
  return { page: join(() => true), template: join((f) => f.family !== 'Black Doc') };
}

/** Chromium pads the header and footer by 5.3 mm; without that the coloured bars reach the paper's edge. */
function templateFrame(fonts, inner) {
  return `<style>${fonts.template}#header,#footer{padding:0 !important}</style><div style="width:100%;font-family:'Arimo Doc',Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact">${inner}</div>`;
}

const CSS = `
  @page { size: A4; }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font-family: 'Arimo Doc', Arial, sans-serif; font-size: 8.6pt; line-height: 1.3; color: ${INK}; }
  b, strong { font-weight: 700; }
  .keep { break-inside: avoid; }
  .stay-with { break-inside: avoid; break-after: avoid; }
  .code { white-space: nowrap; }
  .dot { margin: 0 .22em; }

  .wm { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-35deg); white-space: nowrap; font-weight: 700; letter-spacing: .04em; color: rgba(185, 28, 28, .13); z-index: 50; }

  h2 { display: flex; align-items: center; gap: 9pt; margin: 0; padding: 10.6pt 0 9.8pt; font-size: 7.5pt; line-height: 9pt; font-weight: 700; letter-spacing: .235em; text-transform: uppercase; color: ${NAVY}; }
  h2::after { content: ''; flex: 1; min-width: 10pt; border-top: .75pt solid ${LINE}; }

  .hero { display: flex; min-height: 54.7pt; border-radius: 8pt; background: ${NAVY}; color: #fff; }
  .hero > div { flex: 1 1 0; min-width: 0; padding: 11.2pt 10pt 9pt 17pt; border-left: .75pt solid #3D5A7D; }
  .hero > div:first-child { flex-grow: 1.1; border-left: 0; }
  .hero small { display: block; font-size: 6.8pt; line-height: 8pt; font-weight: 700; letter-spacing: .18em; text-transform: uppercase; color: ${GOLD_TEXT}; }
  .hero b { display: block; margin-top: 3.6pt; line-height: 1.15; }
  .hero .who { font-size: 12.9pt; }
  .hero .who.long { font-size: 10pt; }
  .hero .ref { font-size: 17.5pt; letter-spacing: .08em; margin-top: 2.4pt; color: ${GOLD_TEXT}; }
  .hero .ref.long { font-size: 11pt; letter-spacing: .03em; margin-top: 4pt; }

  .card { margin-top: 11.8pt; border: .75pt solid ${LINE}; border-radius: 8pt; overflow: hidden; }
  .c-head { display: flex; align-items: center; gap: 8.7pt; min-height: 42.5pt; padding: 6pt 17.5pt; background: ${LIGHT}; border-bottom: .75pt solid ${LIGHT_LINE}; }
  .badge { flex: none; width: 27.7pt; height: 27.7pt; border-radius: 4pt; object-fit: contain; }
  div.badge { display: flex; align-items: center; justify-content: center; background: ${NAVY}; color: ${GOLD_TEXT}; font-weight: 700; font-size: 11pt; }
  .c-title { flex: 1; min-width: 0; font-size: 8pt; line-height: 1.3; color: ${GREY}; }
  .c-title > b { display: block; margin-bottom: 1.6pt; font-size: 11pt; line-height: 1.2; color: ${NAVY}; }
  .stars { margin-left: 4pt; white-space: nowrap; }
  .stars svg { vertical-align: -1pt; }
  .pills { display: flex; align-items: center; gap: 6pt; flex: none; }
  .pill { padding: 4pt 8.8pt; border-radius: 20pt; font: 7pt/9.4pt 'Black Doc', sans-serif; letter-spacing: .14em; text-transform: uppercase; color: #fff; }
  .pill.green { background: #23875E; } .pill.amber { background: #B45309; } .pill.red { background: #B91C1C; }
  .pill.line { padding: 2.4pt 8.4pt; border: .9pt solid ${GOLD}; background: #fff; color: ${NAVY}; font-family: 'Arimo Doc', Arial, sans-serif; font-weight: 700; }

  .c-body { display: flex; justify-content: space-between; padding: 6.4pt 20pt 8.2pt; }
  .end { width: 33%; }
  .end.to { text-align: right; }
  .iata { font: 700 23pt/27pt 'Tinos Doc', serif; color: ${NAVY}; }
  .time { margin-top: 3.4pt; font: 14pt/17pt 'Black Doc', sans-serif; color: ${INK}; }
  .time sup { font-size: 7.5pt; color: #A97E22; margin-left: 1.5pt; line-height: 0; }
  .date { margin-top: 1.8pt; font-size: 8.6pt; color: ${GREY}; }
  .city { margin-top: 3.6pt; font-size: 9.6pt; line-height: 11.4pt; font-weight: 700; color: ${NAVY}; }
  .airport { margin-top: 1pt; font-size: 7.8pt; color: ${GREY}; }
  .term { display: inline-block; margin-top: 4.2pt; padding: 2pt 7pt; border-radius: 2.6pt; background: ${NAVY}; color: ${GOLD_TEXT}; font-size: 7pt; line-height: 7.9pt; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
  .mid { align-self: center; width: 150pt; padding: 0 1.5pt; text-align: center; }
  .mid b { font: 10.2pt/13pt 'Black Doc', sans-serif; color: ${NAVY}; }
  .route { display: flex; align-items: center; justify-content: center; gap: 5.5pt; margin: 7.4pt 0 7pt; }
  .route i { flex: 1; border-top: .9pt dashed ${GOLD}; }
  .mid small { display: block; font-size: 7.4pt; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; color: ${GREY}; }
  .mid em { display: block; margin-top: 2pt; font-size: 7.6pt; font-style: normal; color: ${GREY}; }

  .c-foot { display: flex; justify-content: space-between; align-items: center; gap: 10pt; min-height: 28.6pt; padding: 5pt 20pt; background: ${LIGHT}; border-top: .75pt solid ${LIGHT_LINE}; font-size: 8.7pt; color: ${NAVY}; }
  .c-foot strong { flex: none; font: 7pt/10pt 'Black Doc', sans-serif; letter-spacing: .15em; text-transform: uppercase; }
  .c-foot > span { display: flex; align-items: center; text-align: right; font-weight: 700; }
  .c-foot b { font-family: 'Black Doc', sans-serif; }
  .c-foot i { height: 10pt; margin: 0 11.5pt; border-left: .75pt solid ${LIGHT_LINE}; }

  .layover { display: flex; align-items: center; justify-content: center; gap: 5pt; margin-top: 8pt; padding: 5pt 12pt; border: .75pt dashed ${GOLD}; border-radius: 6pt; background: #FFFCF5; font-size: 8.2pt; color: ${TEXT}; }
  .layover + .card { margin-top: 8pt; }
  .warn { color: #B45309; }

  .t-box { border: .75pt solid ${LINE}; border-radius: 8pt; overflow: hidden; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th { height: 22.5pt; padding: 0 9.6pt; background: ${NAVY}; color: ${GOLD_TEXT}; font-size: 6.6pt; letter-spacing: .16em; text-transform: uppercase; text-align: left; }
  td { height: 32.7pt; padding: 4.6pt 9.6pt; border-top: .75pt solid ${LINE}; vertical-align: middle; overflow-wrap: anywhere; }
  tr { break-inside: avoid; }
  tbody tr:nth-child(odd) { background: #F5F9FE; }
  .t-name, .t-code { font-size: 8.6pt; font-weight: 700; color: ${NAVY}; }
  .t-main { font-size: 8.5pt; }
  .t-sub + .t-main { margin-top: 3pt; }
  .t-sub { font-size: 7.4pt; color: ${GREY}; }
  td small { font-size: 7.2pt; font-weight: 400; color: ${GREY}; }
  .barcode { display: block; width: 67.8pt; height: 22.8pt; }

  .fare { display: flex; border: .75pt solid ${LIGHT_LINE}; border-radius: 8pt; overflow: hidden; background: ${LIGHT}; }
  .fare .parts { flex: 1; display: flex; flex-wrap: wrap; }
  .fare .parts > div { flex: 1 1 auto; border-right: .75pt solid ${LIGHT_LINE}; margin-bottom: -1px; border-bottom: .75pt solid ${LIGHT_LINE}; }
  .fare .parts > div, .fare .total { min-height: 48.6pt; padding: 9.6pt 11.2pt 8pt; }
  .fare .total { display: flex; flex-direction: column; justify-content: flex-start; min-width: 84pt; background: ${NAVY}; }
  .fare small { display: block; font-size: 6.3pt; line-height: 7.6pt; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; color: ${GREY}; }
  .fare b { display: block; margin-top: 4.8pt; font: 700 10.5pt/13pt 'Black Doc', 'Arimo Doc', sans-serif; white-space: nowrap; color: ${NAVY}; }
  .fare .total small { color: ${GOLD_TEXT}; }
  .fare .total b { font-size: 13pt; line-height: 16pt; color: #fff; }
  .payhotel { margin-top: 7pt; border: .9pt solid #F59E0B; border-radius: 6pt; background: #FFFBEB; color: #B45309; padding: 6pt 11pt; }
  h2 + .payhotel { margin-top: 0; }
  .contact { margin-top: 6pt; text-align: right; font-size: 8pt; line-height: 10pt; color: ${GREY}; }
  .contact b { margin-left: 2pt; color: ${NAVY}; }

  .info { border: .75pt solid ${LINE}; border-radius: 8pt; padding: 8.6pt 16.5pt 8.2pt; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
  .info ul { margin: 0; padding: 0; list-style: none; }
  .info.two ul { columns: 2; column-gap: 20pt; }
  .info.runs ul { columns: 1; }
  .info li { position: relative; padding-left: 13.4pt; margin-bottom: 2.6pt; font-size: 7.9pt; line-height: 11.2pt; color: ${TEXT}; break-inside: avoid; }
  .info li::before { content: ''; position: absolute; left: 1.2pt; top: 4.6pt; width: 4.4pt; height: 4.4pt; background: ${GOLD}; transform: rotate(45deg); }
  .info li.warn { color: #B45309; font-weight: 700; }

  .doc-h { margin: 8pt 0 2pt; font-size: 10pt; font-weight: 700; color: ${NAVY}; }
  .doc-p { margin: 3.6pt 0; font-size: 8.8pt; line-height: 1.5; color: ${TEXT}; }
  .doc-row:has(+ .doc-p) { break-after: avoid; }
  .doc-row { display: grid; padding: 1.7pt 0; font-size: 8.6pt; color: ${TEXT}; overflow-wrap: anywhere; }
  .doc-row > span:not(:last-child) { padding-right: 6pt; }
`;

function buildDocument(job, profiles, ctx, opts) {
  if (!job.request) fail('The job has no "request" section.');
  if (!TYPES.includes(upper(job.type))) fail(`type must be one of ${TYPES.join(', ')} (got "${job.type ?? ''}"). OTHER or unreadable documents are not built.`);
  job.type = upper(job.type);
  const price = upper(job.request.price);
  if (!PRICE_MODES.includes(price)) fail('Price mode is missing or unknown: ask the user for HIDE, SOURCE or CUSTOM.');
  const profile = resolveProfile(profiles, job.request);
  const kind = job.type.startsWith('AIR') ? 'AIR' : job.type === 'HOTEL' ? 'HOTEL' : job.type === 'DOCUMENT' ? 'DOC' : 'PKG';

  const model = {};
  if (kind === 'AIR' || kind === 'PKG') model.air = prepareAir(job, ctx);
  if (kind === 'HOTEL' || kind === 'PKG') model.hotels = prepareHotels(job, ctx);
  const statuses = [model.air?.status, ...(model.hotels ?? []).map((h) => h._status)].filter(Boolean);
  model.overall = statuses.find((s) => s.tone === 'red') ?? statuses.find((s) => !s.ok) ?? statuses.find((s) => s.unknown) ?? statuses[0] ?? { ok: true };
  if (model.overall.unknown) ctx.warn('The source does not say whether the booking is confirmed: the copy does not say it either.');
  for (const s of statuses) if (!s.ok) ctx.warn(`Status is ${s.text}, not CONFIRMED: the copy carries a "NOT CONFIRMED" watermark.`);
  collectNotes(job, model, ctx);

  const sections = [];
  if (kind !== 'DOC') sections.push(heroStrip(kind, model, job, profile, ctx));
  if (model.air) sections.push(...flightCards(model, job, ctx), passengerSection(model, ctx));
  if (model.hotels) sections.push(...hotelSections(model, job, ctx));
  if (kind === 'DOC') sections.push(...documentSections(job, ctx, opts.terms, opts.names));
  sections.push(fareSection(kind === 'DOC' && price === 'SOURCE' ? { ...job, request: { ...job.request, price: 'HIDE' } } : job, model, ctx));
  sections.push(infoList('Special notes', ctx.notes));
  if (kind !== 'DOC') sections.push(...infoSections(model, ctx, kind));

  // File name: <LASTNAME>_<PNR or ConfNo>_<AIR|HOTEL|PKG>_<travel date>.pdf
  const lead = leadPerson(model);
  const leadLast = typeof lead === 'string' ? lead.split(/[\s/]+/)[0] : lead?.last;
  const ref = model.air ? model.air.pnrs[0] : model.hotels && confirmationsOf(model.hotels[0])[0];
  const start = model.air ? model.air.segs[0]._dep : model.hotels?.[0]._in;
  const clean = (s) => upper(s).replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'NA';
  const title = opts.terms.some((t) => t.trim() && termPattern(t).test(String(job.document?.title))) ? '' : job.document?.title;
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // the date in India
  const fileName = kind === 'DOC' ? `${clean(title).slice(0, 40)}_DOC_${fileDate(when(today, 'today'))}.pdf` : `${clean(leadLast)}_${clean(ref)}_${kind}_${start ? fileDate(start) : 'NODATE'}.pdf`;

  const wm = model.overall.ok ? '' : `NOT CONFIRMED – ${model.overall.text}`;
  const wmSize = wm ? Math.min(64, Math.round(900 / wm.length)) : 0;
  const fonts = fontFaces();
  const docTitle = { AIR: 'Flight E-Ticket', HOTEL: 'Hotel Voucher', PKG: 'Travel Package', DOC: 'Travel Document' }[kind];
  const head = headerInner(profile, dataUri(profile.logoPath), docTitle);

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(fileName.replace(/\.pdf$/, ''))}</title>
<style>${fonts.page}${CSS}</style></head><body>
${wm ? `<div class="wm" style="font-size:${wmSize}pt">${esc(wm)}</div>` : ''}
${sections.join('\n')}
</body></html>`;

  const codes = [];
  if (!blank(job.request.booking_id)) codes.push({ label: 'Our booking ID', value: String(job.request.booking_id) });
  if (model.air) {
    model.air.pnrs.forEach((v) => codes.push({ label: 'Airline PNR', value: v }));
    model.air.pax.forEach((p) => list(p.eticket).forEach((t) => codes.push({ label: `Ticket no. (passenger ${p._n})`, value: String(t) })));
    model.air.segs.forEach((s) => !blank(s.flight) && codes.push({ label: 'Flight number', value: String(s.flight) }));
  }
  (model.hotels ?? []).forEach((h) => confirmationsOf(h).forEach((value) => codes.push({ label: `Confirmation no. (${h._label})`, value })));

  return {
    html,
    headerTemplate: templateFrame(fonts, head),
    footerTemplate: (pages) => templateFrame(fonts, footerInner(profile, pages)),
    fileName,
    codes,
    kind,
    model,
    profile,
    visibleText: `${html.replace(/<style[\s\S]*?<\/style>/g, ' ')} ${head} ${footerInner(profile, false)}`,
  };
}

// ---------------------------------------------------------------- supplier firewall

function plainText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

/**
 * What must never print. The agency's own phone number may: a supplier's voucher often carries it as the
 * booker's, and the footer prints it.
 */
function blockedTerms(firewall, job, profiles) {
  const phone = (v) => (/[A-Za-z]/.test(v ?? '') ? '' : String(v ?? '').replace(/\D/g, '').slice(-10));
  const own = Object.values(profiles).flatMap((p) => [p?.phone, ...Object.values(p?.logos ?? {}).map((l) => l?.phone)]).map(phone).filter((d) => d.length === 10);
  return [...list(firewall.blocked_terms), ...list(firewall.supplier_names), ...list(job._firewall).filter((t) => !own.includes(phone(t)))].map(String);
}

function termPattern(term) {
  const t = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![A-Za-z0-9])${t}(?![A-Za-z0-9])`, 'i');
}

function firewallCheck(doc, terms) {
  const text = plainText(doc.visibleText);
  const hits = terms.filter((t) => t.trim() && termPattern(t).test(text));
  if (hits.length) fail(`Supplier firewall: the copy would print ${hits.map((h) => `"${h}"`).join(', ')}. Remove it from the job (or fix config/firewall.json if it is a false match); nothing was written.`);
}

// ---------------------------------------------------------------- printing

function findBrowser() {
  const local = process.env.LOCALAPPDATA ?? '';
  const candidates = [
    process.env.PDF_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(local, 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ].filter(Boolean);
  const exe = candidates.find((p) => fs.existsSync(p));
  if (!exe) fail('No Edge or Chrome found. Install one, or set PDF_BROWSER to its path.');
  return exe;
}

class Cdp {
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error(`Could not connect to the browser at ${url}`)), { once: true });
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.calls = new Map();
    this.waiters = new Set();
    ws.addEventListener('message', (ev) => this.#receive(ev));
    ws.addEventListener('close', () => {
      for (const c of this.calls.values()) c.reject(new Error('The browser connection closed.'));
      this.calls.clear();
    });
  }

  #receive(ev) {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
    if (msg.id !== undefined) {
      const call = this.calls.get(msg.id);
      if (!call) return;
      this.calls.delete(msg.id);
      if (msg.error) call.reject(new Error(`${call.method}: ${msg.error.message}`));
      else call.resolve(msg.result);
    } else {
      for (const w of [...this.waiters]) w(msg);
    }
  }

  /** ms: when the connection is lost without a word (the PC went to sleep), the copy must fail, not wait for ever. */
  send(method, params = {}, sessionId = undefined, ms = 60000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error(`The browser stopped answering (${method}). Make the copy again.`));
      }, ms);
      const end = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      this.calls.set(id, { resolve: end(resolve), reject: end(reject), method });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  once(method, sessionId, ms = 60000) {
    return new Promise((resolve, reject) => {
      const finish = (fn, v) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        fn(v);
      };
      const waiter = (msg) => {
        if (msg.method === method && msg.sessionId === sessionId) finish(resolve, msg.params);
      };
      const timer = setTimeout(() => finish(reject, new Error(`Timed out waiting for ${method}`)), ms);
      this.waiters.add(waiter);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

function devtoolsUrl(child, ms = 30000) {
  return new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`The browser did not start within ${ms / 1000}s.\n${log.slice(-800)}`)), ms);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      log += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (status) => {
      clearTimeout(timer);
      reject(new Error(`The browser exited early (code ${status}).\n${log.slice(-800)}`));
    });
  });
}

const waitExit = (child, ms) =>
  new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    const t = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(t);
      resolve(true);
    });
  });

async function evaluate(send, expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`Page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}

/** True in a Vercel or AWS Lambda function, where the browser is @sparticuz/chromium. */
const serverless = () => process.platform === 'linux' && Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) && !process.env.PDF_BROWSER;

let unpacking = null;

/**
 * Where @sparticuz/chromium is, unpacked once for all requests of this function. Its own
 * executablePath() answers as soon as the file exists, even half written, and starting that fails
 * with ETXTBSY: a copy asked for while the function was still waking up was lost.
 */
function unpackChromium(chromium) {
  unpacking ??= chromium.executablePath().catch((error) => {
    unpacking = null;
    fs.rmSync(path.join(os.tmpdir(), 'chromium'), { force: true }); // never leave half a browser for the next try
    throw error;
  });
  return unpacking;
}

/** The browser to print with and its flags: Edge or Chrome on a PC, @sparticuz/chromium on the server. */
async function browserLaunch() {
  // Since Edge 159 (Dec 2026), Edge on Windows starts a second copy of itself and the first one exits
  // at once: without this flag the DevTools address never arrives and that copy is left running.
  if (!serverless()) return { exe: findBrowser(), args: ['--headless=new', '--disable-gpu', '--edge-skip-compat-layer-relaunch'] };
  const { default: chromium } = await import('@sparticuz/chromium');
  chromium.setGraphicsMode = false; // no WebGL needed: skips unpacking SwiftShader
  // The page is our own HTML with data: URIs only, so web security stays on.
  const args = chromium.args.filter((a) => !['--disable-web-security', '--allow-running-insecure-content'].includes(a));
  return { exe: await unpackChromium(chromium), args };
}

/** On the website: unpacks Chromium before the first copy is asked for (GET /api/render?warm). */
export async function warmBrowser() {
  if (serverless()) await browserLaunch();
}

async function printPdf(doc, outFile) {
  const launch = await browserLaunch();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'custcopy-'));
  const htmlPath = path.join(tmp, 'page.html');
  fs.writeFileSync(htmlPath, doc.html, 'utf8');
  const args = [
    ...launch.args,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-pings',
    '--remote-debugging-port=0',
    `--user-data-dir=${path.join(tmp, 'profile')}`,
    'about:blank',
  ];
  const child = spawn(launch.exe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp;
  let file = null;
  try {
    cdp = await Cdp.connect(await devtoolsUrl(child));
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (m, p = {}) => cdp.send(m, p, sessionId);
    await send('Page.enable');
    await send('Emulation.setEmulatedMedia', { media: 'print' });
    const loaded = cdp.once('Page.loadEventFired', sessionId);
    await send('Page.navigate', { url: pathToFileURL(htmlPath).href });
    await loaded;

    // Measure at the printed body width. The width is set on the page, not with
    // Emulation.setDeviceMetricsOverride: clearing that override before printing makes Chromium
    // draw the header and footer templates in system fonts instead of their embedded fonts.
    const bodyWidthPx = Math.round((PAGE_W - 2 * MARGIN) * PX_PER_MM);
    const usable = PAGE_H - MARGIN_TOP - MARGIN_BOTTOM;
    const m = await evaluate(send, `Promise.all(["12pt 'Tinos Doc'", "bold 12pt 'Tinos Doc'"].map((f) => document.fonts.load(f))).then(() => document.fonts.ready).then(() => {
      document.documentElement.style.width = '${bodyWidthPx}px';
      const tall = [...document.querySelectorAll('.keep')]
        .map((el) => ({ h: el.getBoundingClientRect().height / ${PX_PER_MM}, text: el.innerText.trim().slice(0, 60).replace(/\\s+/g, ' ') }))
        .filter((b) => b.h > ${usable.toFixed(2)});
      document.documentElement.style.width = '';
      return { tall, fonts: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family) };
    })`);

    const inch = (mmv) => mmv / 25.4;
    const print = async (numbered) => {
      const { data } = await send('Page.printToPDF', {
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: doc.headerTemplate,
        footerTemplate: doc.footerTemplate(numbered),
        paperWidth: inch(PAGE_W),
        paperHeight: inch(PAGE_H),
        marginTop: inch(MARGIN_TOP),
        marginBottom: inch(MARGIN_BOTTOM),
        marginLeft: inch(MARGIN),
        marginRight: inch(MARGIN),
        preferCSSPageSize: false,
        scale: 1,
      });
      return Buffer.from(data, 'base64');
    };
    // Only a copy of several pages carries page numbers: the format has none on its single page.
    let pdf = await print(false);
    if (pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length > 1) pdf = await print(true);
    file = writeOutput(outFile, pdf);
    return { file, fonts: m.fonts, tall: m.tall, html: htmlPath, tmp };
  } finally {
    try {
      await cdp?.send('Browser.close', {}, undefined, 3000);
    } catch {
      // the browser may already be gone
    }
    cdp?.close();
    if (!(await waitExit(child, 5000))) {
      child.kill();
      await waitExit(child, 2000);
    }
    if (!file) {
      // Nothing was printed: the booking must not stay behind in the temporary folder.
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // the browser can hold its files a little longer; the reason for the failure matters more
      }
    }
  }
}

/** Writes the PDF; if that name is open in a PDF viewer (locked on Windows), writes name-v2.pdf etc. */
function writeOutput(file, bytes) {
  for (let v = 1; v < 20; v += 1) {
    const target = v === 1 ? file : file.replace(/\.pdf$/i, `-v${v}.pdf`);
    try {
      fs.writeFileSync(target, bytes);
      return target;
    } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
    }
  }
  fail(`Could not write ${file}: it seems locked. Close the PDF and run again.`);
}

// ---------------------------------------------------------------- verification and report

function findPython() {
  for (const exe of ['python', 'python3', 'py']) {
    const r = spawnSync(exe, ['-I', '-c', 'import pdfplumber, pypdfium2'], { encoding: 'utf8' });
    if (r.status === 0) return exe;
  }
  return null;
}

function verifyPdf(pdfFile, doc, terms) {
  const py = findPython();
  if (!py) return { skipped: 'Python with pdfplumber and pypdfium2 not found: PDF text check and previews skipped.' };
  const spec = path.join(os.tmpdir(), `custcopy-verify-${process.pid}.json`);
  fs.writeFileSync(spec, JSON.stringify({ codes: doc.codes, blocked: terms }), 'utf8');
  const previews = path.join(ROOT, 'work', 'previews');
  const r = spawnSync(py, ['-I', path.join(ROOT, 'tools', 'verify.py'), pdfFile, '--spec', spec, '--previews', previews, '--json'], { encoding: 'utf8' });
  fs.rmSync(spec, { force: true });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { skipped: `verify.py failed: ${(r.stderr || r.stdout || '').trim().slice(-600)}` };
  }
}

/** The REPORT (master prompt section 8) as data: the window shows it, formatReport prints it. */
function reportData(job, doc, ctx, printed, verified) {
  const rep = job._report ?? {};
  const m = doc.model;
  const counts = [];
  if (m.air) counts.push(`${m.air.pax.length} passenger(s)`, `${m.air.segs.length} flight segment(s)`, `${m.air.journeys.length} journey(s)`);
  if (m.hotels) {
    counts.push(`${m.hotels.length} hotel(s)`, `${m.hotels.reduce((s, h) => s + roomCount(h), 0)} room(s)`);
    counts.push(`${m.hotels.map((h) => (h._nights === null ? '?' : h._nights)).join(' + ')} night(s)`);
  }
  const warnings = [...ctx.warnings, ...list(rep.ocr_doubts).map((x) => `OCR doubt: ${x}`), ...list(rep.notes)];
  printed.tall.forEach((t) => warnings.push(`A block is taller than one page and will split: "${t.text}…" (${Math.round(t.h)} mm)`));
  const checks = [{ label: 'Supplier firewall', ok: true, text: `passed (${doc.firewallTerms} terms checked before printing)` }];
  if (verified.skipped) checks.push({ label: null, ok: null, text: verified.skipped });
  else {
    const found = verified.codes.filter((c) => c.found).length;
    const lost = verified.codes.filter((c) => !c.found).map((c) => `${c.label} ${c.value}`);
    checks.push(
      { label: 'Codes found verbatim in the PDF text', ok: !lost.length, text: `${found}/${verified.codes.length}${lost.length ? ` MISSING: ${lost.join(', ')}` : ''}` },
      { label: 'Blocklist in PDF text', ok: !verified.blocked_hits.length, text: verified.blocked_hits.length ? `FOUND ${verified.blocked_hits.join(', ')}` : 'clean' },
      { label: '"Page X of Y" on every page of a longer copy', ok: Boolean(verified.page_numbers_ok), text: !verified.page_numbers_ok ? 'NO' : verified.pages > 1 ? 'yes' : 'one page, no number' },
      { label: 'Text extracts cleanly (no private-use glyphs)', ok: !verified.pua_chars.length, text: verified.pua_chars.length ? `NO ${verified.pua_chars.join(' ')}` : 'yes' },
    );
    // Only the bundled fonts look the same on every computer and on the server.
    const fonts = list(verified.fonts);
    const other = fonts.filter((f) => !/^(Arimo|Tinos|ArchivoBlack)\b/.test(f));
    checks.push({ label: 'Fonts in the PDF', ok: !other.length, text: other.length ? `NOT BUNDLED: ${other.join(', ')} (all: ${fonts.join(', ')})` : fonts.join(', ') });
    if (verified.previews?.length) checks.push({ label: 'Previews', ok: null, text: verified.previews.join(', ') });
  }
  if (verified.skipped) checks.push({ label: 'Fonts loaded', ok: null, text: [...new Set(printed.fonts)].join(', ') || 'none (system fallback)' });
  return {
    file: path.basename(printed.file),
    saved: printed.file,
    pages: verified.pages ?? null,
    previews: verified.previews ?? [],
    detectedType: rep.detected_type ?? job.type,
    profile: { key: doc.profile.key, name: doc.profile.name, logo: doc.profile.logoKey },
    price: upper(job.request.price),
    counts,
    missing: [...ctx.missing.entries()].map(([f, at]) => (!at.length ? f : at.length > 4 ? `${f} (${at.length} places: ${at.slice(0, 3).join('; ')}; ...)` : `${f} (${at.join('; ')})`)),
    omitted: [...ctx.omitted],
    removed: list(rep.removed),
    warnings,
    checks,
  };
}

function formatReport(r) {
  const out = [];
  const bullets = (items) => items.forEach((x) => out.push(`    • ${x}`));
  out.push(`REPORT: ${r.file}${r.pages ? ` (${r.pages} page${r.pages > 1 ? 's' : ''})` : ''}`);
  out.push(`Saved to: ${r.saved}`);
  out.push(`- Document type detected: ${r.detectedType}`);
  out.push(`- Company profile: ${r.profile.key} (${r.profile.name}), logo ${r.profile.logo}; price mode ${r.price}`);
  out.push(`- Counts: ${r.counts.join(', ')}`);
  out.push(`- Fields shown as "—": ${r.missing.length ? '' : 'none'}`);
  bullets(r.missing);
  if (r.omitted.length) {
    out.push('- Left out (nothing to show):');
    bullets(r.omitted);
  }
  out.push(`- Items removed as supplier data: ${r.removed.length ? '' : 'none listed in the job'}`);
  bullets(r.removed);
  out.push(`- Warnings: ${r.warnings.length ? '' : 'none'}`);
  bullets(r.warnings);
  out.push('- Checks:');
  bullets(r.checks.map((c) => (c.label ? `${c.label}: ${c.text}` : c.text)));
  return out.join('\n');
}

// ---------------------------------------------------------------- main

function parseArgs(argv) {
  const args = { job: null, out: path.join(ROOT, 'output'), keepHtml: false, verify: true, logo: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') args.out = path.resolve(argv[++i]);
    else if (a === '--logo') args.logo = argv[++i];
    else if (a === '--keep-html') args.keepHtml = true;
    else if (a === '--no-verify') args.verify = false;
    else if (!a.startsWith('--') && !args.job) args.job = path.resolve(a);
    else fail(`Unknown argument: ${a}`);
  }
  if (!args.job) fail('Usage: node render.mjs <job.json> [--logo <key>] [--out <dir>] [--keep-html] [--no-verify]');
  return args;
}

/**
 * Builds, prints and checks one customer copy. The command line (main below) and the window
 * (app/server.mjs) both use it. Throws JobError when the copy must not be built (STOPPED).
 * Returns the saved file, the REPORT as data and as text, and ok = false when verification failed.
 */
export async function renderJob(job, { out = path.join(ROOT, 'output'), verify = true, keepHtml = false, logo = null, profiles = null, verifier = null } = {}) {
  if (logo && job.request) job.request.logo = logo;
  profiles ??= loadProfiles();
  const firewall = readJson(path.join(ROOT, 'config', 'firewall.json'), 'firewall');
  const ctx = new Ctx();
  const terms = blockedTerms(firewall, job, profiles);
  const doc = buildDocument(job, profiles, ctx, { terms, names: [...list(firewall.supplier_names), ...list(job._firewall).filter((t) => /^[A-Za-z .-]+$/.test(t))].map(String) });
  firewallCheck(doc, terms);
  doc.firewallTerms = terms.length;

  fs.mkdirSync(out, { recursive: true });
  const printed = await printPdf(doc, path.join(out, doc.fileName));
  try {
    if (keepHtml) fs.copyFileSync(printed.html, printed.file.replace(/\.pdf$/i, '.html'));
  } finally {
    fs.rmSync(printed.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  // The web version checks the PDF in JavaScript (web/server/verify.mjs); the PC uses tools/verify.py.
  const verified = !verify ? { skipped: 'Verification skipped (--no-verify).' } : verifier ? await verifier(printed.file, doc, terms) : verifyPdf(printed.file, doc, terms);
  const data = reportData(job, doc, ctx, printed, verified);
  return { file: printed.file, report: data, text: formatReport(data), ok: verified.skipped ? null : Boolean(verified.ok) };
}

/** config/profiles.json, the company profile(s). */
export function loadProfiles() {
  return readJson(path.join(ROOT, 'config', 'profiles.json'), 'profiles');
}

/** The company's name and logos, for the page. */
export function companyStatus(key, profiles = null) {
  profiles ??= loadProfiles();
  const keys = Object.keys(profiles).filter((k) => !k.startsWith('_'));
  const p = profiles[key ?? keys[0]];
  if (!p) fail(`No company profile "${key}" in config/profiles.json.`);
  const logos = Object.entries(p.logos ?? {}).map(([k, v]) => ({ key: k, file: typeof v === 'string' ? v : v?.file, label: typeof v === 'string' ? null : v?.label ?? null }));
  return { key: key ?? keys[0], name: p.name, logos, defaultLogo: p.default_logo ?? logos[0]?.key };
}

export { JobError, ROOT, PROFILE_TEXT, findPython, findBrowser };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const job = readJson(args.job, 'job');
  const result = await renderJob(job, { out: args.out, verify: args.verify, keepHtml: args.keepHtml, logo: args.logo });
  console.log(result.text);
  if (result.ok === false) {
    console.error('\nVERIFY FAILED: do not send this copy until the problems above are fixed.');
    process.exitCode = 3;
  }
}

const runDirectly = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (runDirectly) main().catch((e) => {
  if (e instanceof JobError) {
    console.error(`STOPPED: ${e.message}`);
    process.exitCode = 2;
  } else {
    console.error(e.stack ?? String(e));
    process.exitCode = 1;
  }
});
