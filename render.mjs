#!/usr/bin/env node
/*
 * render.mjs: builds a branded CUSTOMER COPY (A4 PDF) from a job file.
 *
 *   node render.mjs jobs/<job>.json [--sample] [--logo <key>] [--out output] [--keep-html] [--no-verify]
 *
 * The job holds the booking exactly as the supplier document shows it (format: CLAUDE.md and
 * samples/). The company and logo come from config/profiles.json, the supplier blocklist from
 * config/firewall.json. The look follows reference/format-reference_BOM-DXB.pdf (the format the
 * user chose), with the company's branding in place of the supplier's.
 *
 * The page is laid out in HTML and printed by headless Edge or Chrome over the DevTools protocol,
 * so nothing needs installing (Node 22+ for its built-in WebSocket). After printing,
 * tools/verify.py re-reads the PDF: every code must be there exactly, nothing on the blocklist may
 * be, and each page gets a PNG preview in work/previews/.
 *
 * --sample lets a profile that is not filled in yet print, with "[Phone]"-style gaps and a SAMPLE
 * watermark, so the layout can be checked before the company details arrive.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DASH = '—';

// Page geometry in mm. Chrome draws the header template 5.3 mm below the top edge of the page and
// the footer template 5.3 mm above the bottom edge; the template paddings make up the rest of the
// 15 mm margin. The body's top and bottom margins are measured from the real header and footer.
const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN = 15;
const TEMPLATE_PAD = MARGIN - 5.3;
const GAP_BELOW_HEADER = 4;
const GAP_ABOVE_FOOTER = 3.5;
const PX_PER_MM = 96 / 25.4;

const TYPES = ['AIR_ONEWAY', 'AIR_RETURN', 'AIR_MULTICITY', 'HOTEL', 'PACKAGE', 'DOCUMENT'];
const PRICE_MODES = ['HIDE', 'SOURCE', 'CUSTOM'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// The reference format's neutral colours; brand colours come from the profile or the logo.
const GREY_TEXT = '#616161';
const LABEL = '#6B7280';
const RULE = '#CCCCCC';
const HEAD_BG = '#F2F2F2';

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
const PAX_TAG = { ADT: 'A', CHD: 'C', INF: 'I' };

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
const fmtDayDate = (p) => `${DOW[new Date(p.day).getUTCDay()]}, ${fmtDate(p)}`;
const fmtTime = (p) => `${pad2(p.hh)}:${pad2(p.mi)}`;
const fmtDateTime = (p) => (p.hasTime ? `${fmtDate(p)}, ${fmtTime(p)}` : fmtDate(p));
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

/** ₹1,25,000.00 for rupees; other currencies keep their symbol with 1,250.00 grouping. */
function money(n, currency = 'INR', symbol = undefined) {
  const sign = n < 0 ? '-' : '';
  const [int, frac] = Math.abs(n).toFixed(2).split('.');
  const cur = upper(currency || 'INR');
  if (cur === 'INR') {
    const last3 = int.slice(-3);
    const rest = int.slice(0, -3);
    return `${sign}₹${rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},` : ''}${last3}.${frac}`;
  }
  return `${sign}${symbol ?? CURRENCY_SYMBOL[cur] ?? `${cur} `}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

const TITLES = { MR: 'Mr', MRS: 'Mrs', MS: 'Ms', MISS: 'Miss', MSTR: 'Mstr', MASTER: 'Master', DR: 'Dr', PROF: 'Prof', CAPT: 'Capt' };
const titleWord = (t) => (blank(t) ? '' : TITLES[upper(t).replace(/\./g, '')] ?? String(t).trim());

/** All-capitals first names become Title Case ("RIYA" -> "Riya"); anything else is kept as written. */
function softCase(s) {
  const v = String(s ?? '').trim();
  if (!v || v !== v.toUpperCase()) return v;
  return v.toLowerCase().replace(/(^|[\s\-'’])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
}

/** LAST / First Title, spelled as the source spells it. */
function personName(p) {
  if (typeof p === 'string') return p.trim();
  const last = upper(p?.last);
  const rest = [softCase(p?.first), titleWord(p?.title)].filter(Boolean).join(' ');
  return last && rest ? `${last} / ${rest}` : last || rest;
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
  phone: { d: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/>' },
  mail: { d: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>' },
  pin: { d: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/>' },
  meal: { d: '<path d="M7 3v6a2 2 0 0 0 4 0V3"/><path d="M9 9v12"/><path d="M17 21V3c-2.2 1.3-3.3 4-3.3 8H17"/>' },
  seat: { d: '<path d="M7 4v8a2 2 0 0 0 2 2h7"/><path d="M16 14l1.5 6"/><path d="M9.5 14 8 20"/><path d="M5 20h14"/>' },
  bag: { d: '<rect x="5" y="7" width="14" height="13" rx="2"/><path d="M9 7V4.5h6V7"/><path d="M9.5 11v5"/><path d="M14.5 11v5"/>' },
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

const PROFILE_TEXT = { name: 'Company name', address: 'Address', phone: 'Phone', email: 'Email', website: 'Website', gstin: 'GSTIN', emergency: '24x7 number', footer_note: 'Footer note' };
const isColour = (c) => /^#[0-9a-f]{6}$/i.test(String(c ?? ''));
const unfilled = (v) => blank(v) || /\{\{/.test(String(v));

function resolveProfile(profiles, request, sample) {
  const keys = Object.keys(profiles).filter((k) => !k.startsWith('_'));
  // With a single company profile the request need not name it; with several it must.
  if (blank(request?.company) && keys.length !== 1) fail('Company is missing from the request: ask which company profile to use.');
  const company = blank(request?.company) ? keys[0] : String(request.company);
  const key = keys.find((k) => upper(k) === upper(company) || upper(profiles[k].name) === upper(company));
  if (!key) fail(`No company profile "${company}" in config/profiles.json (have: ${keys.join(', ')}).`);
  const p = { ...profiles[key] };

  const gaps = Object.keys(PROFILE_TEXT).filter((f) => unfilled(p[f]));
  if (gaps.length && !sample) fail(`Profile ${key} is not filled in yet (config/profiles.json): ${gaps.map((f) => PROFILE_TEXT[f]).join(', ')}. Ask the user for these details (or run with --sample for a layout preview).`);
  for (const f of gaps) p[f] = `[${PROFILE_TEXT[f]}]`;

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

  // Colours: the chosen logo's own palette first, then the profile's.
  const pick = (f, fallback) => [spec[f], p[f]].find(isColour) ?? fallback;
  const brand = pick('brand', null);
  if (!brand) fail(`Profile ${key}: no brand colour (set "brand" like "#0E4566" on the profile or the logo).`);
  const palette = {
    brand,
    brandLight: pick('brand_light', '#E7EDF2'),
    accent: pick('accent', brand),
  };
  const bar = list(spec.bar ?? p.bar).filter(isColour);
  palette.bar = bar.length ? bar : [palette.accent, palette.brand];
  // A logo may print its own brand name (MagicFares) in place of the company name.
  const name = blank(spec.name) ? p.name : String(spec.name);
  return { key, ...p, name, logoKey, logoPath, palette, sample: Boolean(sample), gaps };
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
  TRZ UDR VDY VGA VNS VTZ ZER`.split(/\s+/),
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
    air._intl = abroad.length > 0;
    ctx.warn(`Domestic or international is not stated: ${air._intl ? `international, because ${isWord()}` : 'domestic, because every airport is in India'}. Check "International".`);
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

function pill(text, cls) {
  return `<span class="pill ${cls}">${text}</span>`;
}

function codePills(values, ctx, field) {
  if (!values.length) return ctx.dash(field, 'booking summary');
  return values.map((v) => pill(`<span class="mono">${esc(v)}</span>`, 'code')).join(' ');
}

function bookingSummary(kind, model, job, ctx) {
  const booked = when(job.booking_date, 'booking_date');
  const issued = when(job.issued, 'issued');
  let bookedCell = booked ? esc(fmtDateTime(booked)) : ctx.dash('Booking date', 'booking summary');
  if (issued && (!booked || issued.day !== booked.day)) bookedCell += `<div class="sub">Issued: ${fmtDate(issued)}</div>`;
  if (!issued) ctx.omit('Issue date (not in the source)');
  const st = model.overall;
  const statusCell = st.unknown ? ctx.dash('Booking status', 'booking summary') : pill(esc(st.label), st.tone);
  const confs = (model.hotels ?? []).map((h) => h.confirmation_no).filter((v) => !blank(v)).flatMap((v) => String(v).split(/,\s+/));
  let cols;
  if (kind === 'AIR') {
    const tripType = model.air.air.trip_type ?? { AIR_ONEWAY: 'One way', AIR_RETURN: 'Return', AIR_MULTICITY: 'Multi-city' }[job.type];
    cols = [
      ['Booking Date', bookedCell],
      ['Trip Type', esc(tripType)],
      ['Airline PNR', codePills(model.air.pnrs, ctx, 'Airline PNR')],
      ['Booking Status', statusCell],
    ];
  } else if (kind === 'HOTEL') {
    const nights = model.hotels.reduce((s, h) => (h._nights === null || s === null ? null : s + h._nights), 0);
    cols = [
      ['Booking Date', bookedCell],
      ['Nights', nights === null ? ctx.dash('Nights', 'booking summary') : `${nights} Night${nights === 1 ? '' : 's'}`],
      ['Confirmation No.', codePills(confs, ctx, 'Hotel confirmation no.')],
      ['Booking Status', statusCell],
    ];
  } else {
    cols = [
      ['Booking Date', bookedCell],
      ['Airline PNR', codePills(model.air.pnrs, ctx, 'Airline PNR')],
      ['Hotel Confirmation No.', codePills(confs, ctx, 'Hotel confirmation no.')],
      ['Booking Status', statusCell],
    ];
  }
  const customer = blank(job.request.customer) ? '' : `<div class="prepared"><span class="muted">Prepared for:</span> <b>${esc(job.request.customer)}</b></div>`;
  return `<div class="keep inner top">
    <table class="grid summary"><thead><tr>${cols.map((c) => `<th>${c[0]}</th>`).join('')}</tr></thead>
    <tbody><tr>${cols.map((c) => `<td>${c[1]}</td>`).join('')}</tr></tbody></table>${customer}
  </div>`;
}

function band(title, right = '') {
  return `<div class="band"><span class="band-title">${title}</span>${right ? `<span class="band-right">${right}</span>` : ''}</div>`;
}

/** A band kept on the same page as its first block. */
function section(title, blocks, right = '') {
  if (!blocks.length) return '';
  const [first, ...rest] = blocks;
  return `<div class="section"><div class="keep">${band(title, right)}${first}</div>${rest.join('')}</div>`;
}

function stopsText(seg) {
  if (blank(seg.stops)) return '';
  if (Number(seg.stops) === 0) return 'Non-stop';
  if (typeof seg.stops === 'number') return `${seg.stops} stop${seg.stops > 1 ? 's' : ''}${blank(seg.via) ? '' : ` via ${seg.via}`}`;
  return String(seg.stops);
}

function flightRow(seg, ctx, pal) {
  const where = seg._label;
  const plus = seg._dep && seg._arr ? daysBetween(seg._dep, seg._arr) : 0;
  const plusTag = plus ? `<sup class="plus">${plus > 0 ? '+' : ''}${plus}</sup>` : '';
  const logo = airlineLogo(seg);
  const code = airlineCode(seg);
  const badge = logo ? `<div class="al-badge img"><img src="${logo}" alt=""></div>` : `<div class="al-badge">${esc(code ?? '✈')}</div>`;
  const cabin = blank(seg.cabin) ? ctx.dash('Cabin', where) : esc(seg.cabin);
  const fareBrand = blank(seg.fare_brand) ? '' : ` (${esc(seg.fare_brand)})`;
  const rbd = !blank(seg.rbd);
  const segStatus = statusOf(seg.status);
  const segChip = !blank(seg.status) && !segStatus.ok ? `<div><span class="chip ${segStatus.tone}">${esc(segStatus.label)}</span></div>` : '';

  const end = (ap, t, side) => {
    const iata = blank(ap?.code) ? ctx.dash('Airport code', where) : esc(upper(ap.code));
    const time = t?.hasTime ? `<b>${fmtTime(t)}</b>` : `<b>${ctx.dash(side === 'from' ? 'Departure time' : 'Arrival time', where)}</b>`;
    const date = t ? fmtDayDate(t) : ctx.dash(side === 'from' ? 'Departure date' : 'Arrival date', where);
    const whenHtml = side === 'from' ? `${time} ${date}` : `${date} ${time}${plusTag}`;
    const term = terminal(ap?.terminal);
    const termHtml = term ? esc(terminalText(term)) : `Terminal ${ctx.dash('Terminal', `${upper(ap?.code)} (${where})`)}`;
    const airport = blank(ap?.airport) ? ctx.dash('Airport name', where) : esc(ap.airport);
    return `<div class="ep ${side}">
      <div class="when">${whenHtml}</div>
      <div class="city">${blank(ap?.city) ? iata : `${esc(ap.city)} (${iata})`}</div>
      <div class="ap">${airport}</div>
      <div class="ap">${termHtml}</div>
    </div>`;
  };

  const duration = blank(seg.duration) ? ctx.dash('Flight duration', where) : esc(seg.duration);
  const stops = stopsText(seg);
  return `<div class="flight">
    <div class="al">${badge}<div>
      <div class="al-name">${ctx.val(seg.airline, 'Airline', where)}</div>
      <div class="al-no">${ctx.val(seg.flight, 'Flight number', where)}${blank(seg.aircraft) ? '' : ` · ${esc(seg.aircraft)}`}</div>
      <div class="al-cabin">${cabin}${fareBrand}</div>
      ${rbd || !blank(seg.fare_basis) ? `<div class="al-op">${[blank(seg.rbd) ? '' : `<span class="nowrap">Class ${esc(seg.rbd)}</span>`, blank(seg.fare_basis) ? '' : `<span class="nowrap">Fare basis ${esc(seg.fare_basis)}</span>`].filter(Boolean).join(' · ')}</div>` : ''}
      ${blank(seg.operated_by) ? '' : `<div class="al-op">Operated by ${esc(seg.operated_by)}</div>`}
      ${segChip}
    </div></div>
    ${end(seg.from, seg._dep, 'from')}
    <div class="mid">${icon('plane', pal.brand, 5.2, 'transform:rotate(90deg);')}<div class="dur">${duration}</div>${stops ? `<div class="stops">${esc(stops)}</div>` : ''}</div>
    ${end(seg.to, seg._arr, 'to')}
  </div>`;
}

function connectionStrip(c, pal) {
  const where = esc(c.city ? `${c.city} (${upper(c.at)})` : upper(c.at));
  const parts = [`${c.stopover ? 'Stopover' : 'Layover'} in ${where}`];
  if (c.minutes !== undefined && c.minutes >= 0) parts.push(`<b>${fmtMinutes(c.minutes)}</b>`);
  if (c.terminalChange) parts.push(`Change of terminal ${esc(c.terminalChange[0])} → ${esc(c.terminalChange[1])}`);
  if (c.airportChange) parts.push(`Change of airport ${esc(c.airportChange[0])} → ${esc(c.airportChange[1])}`);
  const warn = c.short ? '<span class="warn">Short connection – proceed quickly</span>' : '';
  return `<div class="layover">${icon('clock', pal.brand, 3.4)}<span>${parts.join(' &nbsp;•&nbsp; ')}</span>${warn}</div>`;
}

function tableBlock(title, table, rows) {
  // A table of up to 9 rows stays on one page with its title; longer ones continue on the next
  // page with the header row repeated.
  const head = `<div class="sub-band">${title}</div>`;
  return rows <= 9 ? `<div class="keep inner">${head}${table}</div>` : `<div class="inner"><div class="keep">${head}</div>${table}</div>`;
}

function baggageFor(p, segs) {
  return segs.map((s) => {
    const b = p.baggage?.[s._id] ?? s.baggage ?? {};
    return { s, checkin: b.checkin, cabin: b.cabin };
  });
}

/** Ticket numbers for one journey: one per journey when the job lists one per journey, else all. */
function ticketsFor(p, j, model) {
  const tickets = list(p.eticket);
  const ji = model.air.journeys.indexOf(j);
  return tickets.length === model.air.journeys.length && tickets.length > 1 ? [tickets[ji]] : tickets;
}

/** What a journey's passenger table would print, to see whether every journey prints the same. */
function passengerSignature(j, model) {
  return JSON.stringify(model.air.pax.map((p) => [ticketsFor(p, j, model), [...new Set(baggageFor(p, list(j.segments)).map((b) => `${b.checkin ?? ''}|${b.cabin ?? ''}`))]]));
}

function passengerTable(j, model, ctx, title, segs = list(j.segments)) {
  // j picks the ticket numbers; segs are the flights the baggage column covers.
  const pax = model.air.pax;
  const showDob = pax.some((p) => !blank(p.dob));
  const showFf = pax.some((p) => !blank(p.ff));
  if (!showDob) ctx.omit('Date of birth column (not in the source)');
  if (!showFf) ctx.omit('FF no. column (no frequent flyer numbers in the source)');
  const rows = pax.map((p) => {
    const where = `Passenger ${p._n}`;
    const type = upper(p.type);
    const tag = PAX_TAG[type] ? ` <span class="ptype">(${PAX_TAG[type]})</span>` : type ? ` <span class="ptype">(${esc(type)})</span>` : '';
    if (!type) ctx.dash('Passenger type', where);
    let nameCell = `${blank(p._name) ? ctx.dash('Passenger name', where) : esc(p._name)}${tag}`;
    if (type === 'INF') {
      const adult = model.air.pax[Number(p.infant_with) - 1];
      if (adult) nameCell += `<div class="sub">Infant travelling with ${esc(adult._name)}</div>`;
      else ctx.warn(`Passenger ${p._n} is an infant but the job does not say which adult they travel with (infant_with).`);
    }
    if (!blank(p.passport)) nameCell += `<div class="sub">Passport <span class="mono">${esc(maskPassport(p.passport))}</span></div>`;
    const dob = when(p.dob, `${where} date of birth`);
    const forJourney = ticketsFor(p, j, model);
    const ticketCell = forJourney.length ? forJourney.map((t) => `<div class="mono">${esc(t)}</div>`).join('') : ctx.dash('Ticket no.', where);
    const bags = baggageFor(p, segs);
    const same = bags.every((b) => b.checkin === bags[0].checkin && b.cabin === bags[0].cabin);
    const bagText = (b) => `${blank(b.checkin) ? ctx.dash('Check-in baggage', `${where}, ${b.s._label}`) : esc(b.checkin)} | ${blank(b.cabin) ? ctx.dash('Cabin baggage', `${where}, ${b.s._label}`) : esc(b.cabin)}`;
    const bagCell = same ? bagText(bags[0]) : bags.map((b) => `<div class="nowrap"><span class="muted">${esc(upper(b.s.from?.code))}–${esc(upper(b.s.to?.code))}</span> ${bagText(b)}</div>`).join('');
    const cells = [`<td>${nameCell}</td>`];
    if (showDob) cells.push(`<td>${dob ? fmtDate(dob) : ctx.dash('Date of birth', where)}</td>`);
    cells.push(`<td>${ticketCell}</td>`, `<td>${bagCell}</td>`);
    if (showFf) cells.push(`<td>${blank(p.ff) ? (type === 'INF' ? DASH : ctx.dash('FF no.', where)) : `<span class="mono">${esc(p.ff)}</span>`}</td>`);
    return `<tr>${cells.join('')}</tr>`;
  });
  const heads = ['<th style="width:34%">Passenger Name</th>'];
  if (showDob) heads.push('<th style="width:15%">Date of Birth</th>');
  heads.push('<th>Ticket No</th>', '<th style="width:20%">Baggage<div class="th-sub">(Check-in | Cabin)</div></th>');
  if (showFf) heads.push('<th style="width:15%">FF No.</th>');
  const table = `<table class="grid"><thead><tr>${heads.join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
  return tableBlock(title, table, rows.length);
}

function extrasTable(segs, model, ctx, title) {
  const pax = model.air.pax;
  // Only the kinds of extra the source gives for this journey get a line; within those, a gap is "—".
  const kinds = [
    { key: 'meals', icon: 'meal', field: 'Meal' },
    { key: 'seats', icon: 'seat', field: 'Seat' },
    { key: 'extra_baggage', icon: 'bag', field: 'Extra baggage' },
  ].filter((k) => pax.some((p) => segs.some((s) => !blank(p[k.key]?.[s._id]))));
  if (!kinds.length) {
    ctx.omit(`${title} (no seat, meal or extra baggage details in the source)`);
    return '';
  }
  const grey = '#9CA3AF';
  const rows = pax
    .filter((p) => upper(p.type) !== 'INF' || kinds.some((k) => segs.some((s) => !blank(p[k.key]?.[s._id]))))
    .map((p) => {
      const cells = segs.map((s) => {
        const where = `Passenger ${p._n}, ${s._label}`;
        const lines = kinds.map((k) => {
          const v = p[k.key]?.[s._id];
          return `<div class="x">${icon(k.icon, grey, 3)}<span>${blank(v) ? ctx.dash(k.field, where) : esc(v)}</span></div>`;
        });
        return `<td>${lines.join('')}</td>`;
      });
      return `<tr><td>${esc(p._name)}</td>${cells.join('')}</tr>`;
    });
  const sectorName = (s) => `${esc(s.from?.city ?? upper(s.from?.code))} - ${esc(s.to?.city ?? upper(s.to?.code))}`;
  const nameWidth = segs.length >= 4 ? 24 : segs.length === 3 ? 28 : segs.length === 2 ? 34 : 50;
  const table = `<table class="grid extras"><thead><tr><th style="width:${nameWidth}%">Passenger Name</th>${segs.map((s) => `<th>${sectorName(s)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
  return tableBlock(title, table, rows.length);
}

function journeySections(model, ctx, pal) {
  const journeys = model.air.journeys;
  // When every journey would print the same passenger table (same tickets, same baggage), print it
  // once after the last journey, with one Extras table across all flights (up to four columns).
  const together = journeys.length > 1 && journeys.every((j) => passengerSignature(j, model) === passengerSignature(journeys[0], model));
  return journeys.map((j, ji) => {
    const segs = list(j.segments);
    const blocks = [];
    segs.forEach((seg, i) => {
      if (i === 0) blocks.push(flightRow(seg, ctx, pal));
      else blocks.push(`<div class="keep">${connectionStrip(j._connections[i - 1], pal)}${flightRow(seg, ctx, pal)}</div>`);
    });
    if (!together) {
      blocks.push(passengerTable(j, model, ctx, `Passenger Details (${esc(j._label)})`));
      const extras = extrasTable(segs, model, ctx, journeys.length > 1 ? `Extras (${esc(j._label)})` : 'Extras');
      if (extras) blocks.push(extras);
    } else if (ji === journeys.length - 1) {
      blocks.push(passengerTable(journeys[0], model, ctx, `Passenger Details (${journeys.map((x) => esc(x._label)).join(' & ')})`, model.air.segs));
      const groups = model.air.segs.length <= 4 ? [[model.air.segs, 'Extras']] : journeys.map((x) => [list(x.segments), `Extras (${esc(x._label)})`]);
      for (const [g, title] of groups) {
        const extras = extrasTable(g, model, ctx, title);
        if (extras) blocks.push(extras);
      }
    }
    const pnr = blank(j.pnr) ? (model.air.pnrs.length === 1 ? model.air.pnrs[0] : null) : j.pnr;
    return section(`${esc(j._label)} Journey`, blocks, pnr ? `PNR: <span class="mono">${esc(pnr)}</span>` : '');
  });
}

function mealText(r) {
  if (blank(r.meal_plan) && blank(r.meal_words)) return null;
  const code = upper(r.meal_plan);
  const words = blank(r.meal_words) ? MEAL_PLANS[code] : String(r.meal_words);
  if (blank(r.meal_plan)) return esc(words);
  return words ? `${esc(code)} – ${esc(words)}` : esc(code);
}

function occupancy(r) {
  const adults = blank(r.adults) ? null : Number(r.adults);
  const ages = list(r.children_ages);
  const kids = blank(r.children) ? ages.length : Number(r.children);
  const a = adults === null ? `${DASH} Adults` : `${adults} Adult${adults === 1 ? '' : 's'}`;
  if (!kids) return a;
  const agesText = ages.length ? ` (${ages.map(age).join(', ')})` : '';
  return `${a}, ${kids} Child${kids === 1 ? '' : 'ren'}${agesText}`;
}

function hotelSections(model, ctx, pal) {
  const many = model.hotels.length > 1;
  return model.hotels.map((h) => {
    const where = h._label;
    const stars = blank(h.stars) ? '' : `<span class="stars">${'★'.repeat(Math.max(0, Math.min(7, Math.round(Number(h.stars)))))}</span>`;
    const contact = [
      `<span class="nowrap">${icon('phone', pal.brand, 3)} ${ctx.val(h.phone, 'Hotel phone', where)}</span>`,
      blank(h.email) ? null : `<span class="nowrap">${icon('mail', pal.brand, 3)} ${esc(h.email)}</span>`,
    ].filter(Boolean);
    const payMode = upper(h.payment?.mode);
    const chips = [
      !h._status.unknown && (!h._status.ok || many) ? `<span class="chip ${h._status.tone}">${esc(h._status.label)}</span>` : '',
      payMode === 'PREPAID' ? '<span class="chip neutral">Prepaid</span>' : payMode === 'PAY_AT_HOTEL' ? '<span class="chip amber">Pay at hotel</span>' : '',
    ].join('');
    const inTime = clock(h.checkin?.time);
    const outTime = clock(h.checkout?.time);
    const nights = h._nights === null ? ctx.dash('Nights', where) : `${h._nights} Night${h._nights === 1 ? '' : 's'}`;

    const info = `<div class="hotel-info">
      <div class="al-badge">${icon('bed', pal.brand, 5.2)}</div>
      <div class="h-main">
        <div class="h-top"><div class="h-name">${ctx.val(h.name, 'Hotel name', where)}${stars}</div><div class="chips">${chips}</div></div>
        <div class="h-line">${icon('pin', pal.brand, 3)}<span>${ctx.val(h.address, 'Hotel address', where)}</span></div>
        <div class="h-line">${contact.join('<span class="sep">•</span>')}</div>
        ${blank(h.landmark) ? '' : `<div class="h-line"><span class="muted">Landmark:</span> ${esc(h.landmark)}</div>`}
      </div>
    </div>
    <div class="stay">
      <div class="in"><div class="lbl">Check-in</div><div class="d">${h._in ? fmtDayDate(h._in) : ctx.dash('Check-in date', where)}</div><div class="t">from ${inTime ? esc(inTime) : ctx.dash('Check-in time', where)}</div></div>
      <div class="mid">${icon('moon', pal.brand, 4.6)}<div class="dur"><b>${nights}</b></div></div>
      <div class="out"><div class="lbl">Check-out</div><div class="d">${h._out ? fmtDayDate(h._out) : ctx.dash('Check-out date', where)}</div><div class="t">by ${outTime ? esc(outTime) : ctx.dash('Check-out time', where)}</div></div>
    </div>`;

    const blocks = [info];
    const roomRows = h._rooms.map((r, i) => {
      const w = `${where}, room ${i + 1}`;
      return `<tr><td>${i + 1}</td><td>${ctx.val(r.type, 'Room type', w)}</td><td>${ctx.val(r.bed, 'Bed type', w)}</td><td>${mealText(r) ?? ctx.dash('Meal plan', w)}</td><td>${esc(occupancy(r))}</td></tr>`;
    });
    if (!roomRows.length) ctx.dash('Room details', where);
    else {
      const t = `<table class="grid"><thead><tr><th style="width:8%">Room</th><th style="width:27%">Room Type</th><th style="width:15%">Bed</th><th style="width:27%">Meal Plan</th><th>Occupancy</th></tr></thead><tbody>${roomRows.join('')}</tbody></table>`;
      blocks.push(tableBlock('Room Details', t, roomRows.length));
    }
    const guestRows = h._rooms.map((r, i) => {
      const w = `${where}, room ${i + 1}`;
      const guests = list(r.guests).map((g) => `<div>${esc(personName(g))}${g?.lead ? ' <span class="muted">(Lead guest)</span>' : ''}</div>`);
      const ages = list(r.children_ages);
      const kids = blank(r.children) ? ages.length : Number(r.children);
      const kidsText = kids ? `${kids}${ages.length ? ` <span class="muted">(${ages.map((a) => esc(age(a))).join(', ')})</span>` : ''}` : '0';
      if (blank(r.adults)) ctx.dash('Adults', w);
      return `<tr><td>${i + 1}</td><td>${guests.length ? guests.join('') : ctx.dash('Guest names', w)}</td><td>${blank(r.adults) ? DASH : esc(r.adults)}</td><td>${kidsText}</td></tr>`;
    });
    if (guestRows.length) {
      const t = `<table class="grid"><thead><tr><th style="width:8%">Room</th><th>Guest Name(s)</th><th style="width:12%">Adults</th><th style="width:22%">Children (Ages)</th></tr></thead><tbody>${guestRows.join('')}</tbody></table>`;
      blocks.push(tableBlock('Guest Details', t, guestRows.length));
    }
    const inc = list(h.inclusions);
    if (inc.length) blocks.push(`<div class="keep inner"><div class="sub-band">Inclusions</div><div class="plain">${inc.map(esc).join(' &nbsp;•&nbsp; ')}</div></div>`);
    const right = many ? `Confirmation No.: <span class="mono">${ctx.val(h.confirmation_no, 'Hotel confirmation no.', where)}</span>` : '';
    return section(many ? `Hotel Details – ${esc(h._label)}` : 'Hotel Details', blocks, right);
  });
}

function fareSection(job, model, ctx) {
  const blocks = [];
  const mode = upper(job.request.price);
  const row = (label, value, cls = '') => `<div class="frow ${cls}"><span class="l">${label}</span><span class="v">${value}</span></div>`;
  if (mode === 'SOURCE') {
    const sp = job.source_price;
    if (!sp) {
      blocks.push(`<div class="keep inner fare">${row('Total Price', ctx.dash('Source price', 'fare details'), 'total')}</div>`);
      ctx.warn('Price mode is SOURCE but the job has no source_price: the fare shows "—".');
    } else {
      const cur = sp.currency ?? 'INR';
      const lines = list(sp.lines).map((l) => ({ label: l.label, n: amount(l.amount, `source_price line "${l.label}"`) }));
      const total = amount(sp.total, 'source_price.total');
      const sum = lines.reduce((s, l) => s + (l.n ?? 0), 0);
      if (total !== null && lines.length && Math.abs(sum - total) > 0.5) ctx.warn(`Fare lines add up to ${money(sum, cur, sp.symbol)} but the total is ${money(total, cur, sp.symbol)}. Check the fare in the source.`);
      const rows = lines.map((l) => row(esc(l.label), l.n === null ? DASH : money(l.n, cur, sp.symbol)));
      rows.push(row(esc(sp.total_label ?? 'Total Price'), total === null ? ctx.dash('Total price', 'fare details') : money(total, cur, sp.symbol), 'total'));
      blocks.push(`<div class="keep inner fare">${rows.join('')}</div>`);
    }
  } else if (mode === 'CUSTOM') {
    const c = job.request.custom ?? {};
    const n = amount(c.amount, 'request.custom.amount');
    if (n === null) fail('Price is CUSTOM but request.custom.amount is missing: ask the user for the amount.');
    const gst = amount(c.gst, 'request.custom.gst');
    const cur = c.currency ?? 'INR';
    let rows;
    if (gst === null) rows = [row('Total amount paid', money(n, cur), 'total')];
    else if (upper(c.gst_mode) === 'EXTRA') rows = [row('Amount', money(n, cur)), row('GST', money(gst, cur)), row('Total amount paid', money(n + gst, cur), 'total')];
    else rows = [row('Total amount paid', money(n, cur), 'total'), row('Includes GST', money(gst, cur), 'gst')];
    blocks.push(`<div class="keep inner fare">${rows.join('')}</div>`);
  }
  // Amounts payable at the hotel are shown whatever the price mode.
  for (const h of model.hotels ?? []) {
    for (const p of list(h.payment?.pay_at_hotel)) {
      const n = amount(p.amount, `${h._label} pay_at_hotel`);
      const which = model.hotels.length > 1 ? ` <span class="small">(${esc(h._label)})</span>` : '';
      blocks.push(`<div class="keep payhotel"><b>Payable at hotel: ${n === null ? DASH : money(n, p.currency ?? 'INR', p.symbol)}</b>${blank(p.note) ? '' : ` &nbsp;–&nbsp; ${esc(p.note)}`}${which}</div>`);
    }
  }
  return section('FARE DETAILS', blocks);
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
  const clearOf = (text) => !ID_LABEL.test(text) && !blocked.some((re) => re.test(text));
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
      if (allowed(b.h)) html.push({ head: true, html: b.big ? `<div class="section">${band(esc(b.h))}</div>` : `<div class="inner"><div class="doc-h">${esc(b.h)}</div></div>` });
    } else if (b.p) {
      // Sentence by sentence, so one supplier name does not take the whole paragraph with it.
      const text = String(b.p).split(/(?<=[.!?])(?<!\b(?:Rs|No|Nos|Mr|Mrs|Ms|Dr|St|approx)\.)\s+(?=[A-Z0-9])/i).filter(allowed).join(' ');
      // A name can also stand across two sentences.
      if (text && !blocked.some((re) => re.test(text))) html.push({ html: `<div class="keep inner"><p class="doc-p">${esc(text)}</p></div>` });
    } else {
      // The supplier's cells go one by one; a price takes its whole line.
      const cells = list(b.cells).map(([x, t]) => [Number(x), unnamed(t)]).filter((c) => clearOf(c[1]) || allowed(c[1]));
      if (!cells.length || !allowed(cells.map((c) => c[1]).join(' '))) continue;
      const widths = cells.map((c, i) => Math.max(0.01, (cells[i + 1]?.[0] ?? 1) - c[0]));
      const columns = [Math.max(0, cells[0][0]), ...widths].map((w) => `minmax(0,${w.toFixed(3)}fr)`).join(' ');
      html.push({ html: `<div class="keep inner"><div class="doc-row" style="grid-template-columns:${columns}"><span></span>${cells.map((c) => `<span>${esc(c[1])}</span>`).join('')}</div></div>` });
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
        const code = upper(s.code);
        const text = s.text ?? SSR_TEXT[code];
        const segs = list(s.segments).map((id) => model.air.segs.find((x) => x._id === id)?._label ?? id);
        ctx.note(`${esc(code)}${text ? ` – ${esc(text)}` : ''} &nbsp;•&nbsp; ${esc(p._name)}${segs.length ? ` &nbsp;•&nbsp; ${segs.map(esc).join(', ')}` : ''}`);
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

/** A long list that may run on to the next page, as blocks: its heading stays with the first points, and no point is split. */
function flowList(head, items, keepFirst = 2) {
  const lead = items.slice(0, keepFirst);
  const rest = items.slice(keepFirst);
  return [`<div class="keep inner bullets">${head}${bulletList(lead)}</div>`, ...(rest.length ? [`<div class="inner bullets flow">${bulletList(rest)}</div>`] : [])];
}

function bulletList(items) {
  return `<ul>${items.map((i) => (typeof i === 'string' ? `<li>${i}</li>` : `<li class="${i.cls ?? ''}">${i.html}</li>`)).join('')}</ul>`;
}

function notesSection(ctx) {
  if (!ctx.notes.length) return '';
  return section('Special Notes', [`<div class="keep inner bullets">${bulletList(ctx.notes.map((n) => ({ html: n.html, cls: n.warn ? 'warn' : '' })))}</div>`]);
}

function infoSection(model, ctx, kind) {
  const blocks = [];
  if (model.air) {
    const rules = model.air.air.rules ?? {};
    const sub = [...(blank(rules.refundable) ? [] : [esc(rules.refundable)]), ...list(rules.cancellation).map(esc), ...list(rules.change).map(esc)];
    const cancel = sub.length ? `Cancellation / change on this ticket:${bulletList(sub)}` : `Cancellation / change on this ticket: ${ctx.dash('Cancellation / change rules', 'important information')}`;
    // The company's own terms for a domestic or an international trip, then this ticket's rules.
    const intl = model.air.air._intl;
    const items = [
      ...list(companyTerms()[intl ? 'air_international' : 'air_domestic']).map(esc),
      cancel,
      ...list(model.air.air.info).map(esc),
    ];
    const head = `${kind === 'PKG' ? 'Flights · ' : ''}Terms &amp; Conditions (${intl ? 'International' : 'Domestic'})`;
    blocks.push(...flowList(`<div class="info-h">${head}</div>`, items));
  }
  const hotels = model.hotels ?? [];
  if (hotels.length) {
    // The company's hotel terms once, then each hotel's own times, cancellation policy and rules.
    const head = `${kind === 'PKG' ? (hotels.length > 1 ? 'Hotels · ' : 'Hotel · ') : ''}Terms &amp; Conditions`;
    blocks.push(...flowList(`<div class="info-h">${head}</div>`, list(companyTerms().hotel).map(esc)));
  }
  for (const h of hotels) {
    const pol = h.policies ?? {};
    const inTime = clock(h.checkin?.time);
    const outTime = clock(h.checkout?.time);
    const cancel = list(pol.cancellation);
    const items = [
      `Check-in from ${inTime ? esc(inTime) : DASH}, check-out by ${outTime ? esc(outTime) : DASH}.`,
      cancel.length ? `Cancellation policy:${bulletList(cancel.map(esc))}` : `Cancellation policy: ${ctx.dash('Hotel cancellation policy', h._label)}`,
      ...list(pol.id).map(esc),
      ...list(pol.other).map(esc),
    ];
    blocks.push(`<div class="keep inner bullets"><div class="info-h">${esc(h._label)}</div>${bulletList(items)}</div>`);
  }
  return section('Important Information', blocks);
}

// ---------------------------------------------------------------- header, footer, page

function headerInner(profile, logoUri, docTitle) {
  const pal = profile.palette;
  const sep = '&nbsp;&nbsp;·&nbsp;&nbsp;';
  const line = (html) => `<div style="font-size:8.5pt;line-height:1.45;color:${GREY_TEXT}">${html}</div>`;
  return `<div style="display:flex;justify-content:space-between;align-items:center;gap:8mm;padding:0 5mm">
      <div style="min-width:0">
        <div style="display:flex;align-items:center;gap:3mm">
          <span style="font-size:19pt;font-weight:400;color:${GREY_TEXT};line-height:1.15">${esc(docTitle)}</span>
          <span style="font-size:6.8pt;font-weight:600;letter-spacing:.14em;color:${LABEL};border:.6pt solid #B8BEC7;border-radius:1mm;padding:.5mm 1.6mm">CUSTOMER COPY</span>
        </div>
        <div style="font-size:11pt;font-weight:700;color:${pal.brand};text-transform:uppercase;letter-spacing:.02em;margin:1.4mm 0 .5mm">${esc(profile.name)}</div>
        ${line(`Email: ${esc(profile.email)}${sep}Website: ${esc(profile.website)}`)}
        ${line(`Phone: ${esc(profile.phone)}`)}
        ${line(`Address: ${esc(profile.address)}`)}
      </div>
      <img src="${logoUri}" style="display:block;flex:none;max-width:45mm;max-height:18mm;object-fit:contain">
    </div>
    <div style="border-top:1pt dashed ${GREY_TEXT};margin-top:3mm"></div>`;
}

function footerInner(profile) {
  const sep = '&nbsp; • &nbsp;';
  const bar = profile.palette.bar.map((c) => `<div style="flex:1;background:${c}"></div>`).join('');
  return `<div style="border-top:.5pt solid #D1D5DB;padding-top:1.6mm;text-align:center;font-size:8pt;line-height:1.4;color:${LABEL}">
      <div>${esc(profile.name)}${sep}${esc(profile.address)}${sep}GSTIN: ${esc(profile.gstin)}</div>
      <div>24x7 Emergency: ${esc(profile.emergency)}${sep}${esc(profile.email)}</div>
      <div><i>${esc(profile.footer_note)}</i>${sep}This is a computer-generated document; no signature required.${sep}Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>
    </div>
    <div style="display:flex;height:2.4mm;margin-top:2mm">${bar}</div>`;
}

// One file per weight: Chromium turns a variable font into drawings, which makes the PDF five times larger.
const FONTS = [
  ['Inter Doc', 'Inter-Regular', 400], ['Inter Doc', 'Inter-Medium', 500], ['Inter Doc', 'Inter-SemiBold', '600 650'], ['Inter Doc', 'Inter-Bold', 700], ['Inter Doc', 'Inter-ExtraBold', 800],
  ['Mono Doc', 'RobotoMono-Medium', 500], ['Mono Doc', 'RobotoMono-Bold', '600 700'],
];
let fontCss = null;
function fontFaces() {
  fontCss ??= FONTS.map(([family, file, weight]) => {
    const data = fs.readFileSync(path.join(ROOT, 'assets', 'fonts', `${file}.ttf`)).toString('base64');
    return { family, weight, css: `@font-face{font-family:'${family}';src:url(data:font/ttf;base64,${data}) format('truetype');font-weight:${weight};font-style:normal}` };
  });
  const join = (keep) => fontCss.filter(keep).map((f) => f.css).join('');
  return { page: join(() => true), template: join((f) => f.family === 'Inter Doc' && [400, '600 650', 700].includes(f.weight)) };
}

function templateFrame(fonts, inner, paddingCss) {
  return `<style>${fonts.template}</style><div style="width:100%;box-sizing:border-box;padding:${paddingCss};font-family:'Inter Doc',Inter,Roboto,Helvetica,Arial,sans-serif;font-feature-settings:'calt' 0;-webkit-print-color-adjust:exact;print-color-adjust:exact">${inner}</div>`;
}

function css(pal) {
  return `
  @page { size: A4; }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font-family: 'Inter Doc', Inter, Roboto, Helvetica, Arial, sans-serif; font-size: 9.5pt; line-height: 1.4; color: #1F2937; font-feature-settings: 'calt' 0; }
  :root { --brand: ${pal.brand}; --brand-light: ${pal.brandLight}; --accent: ${pal.accent}; --grey: ${GREY_TEXT}; --label: ${LABEL}; --rule: ${RULE}; --head: ${HEAD_BG}; }
  b { font-weight: 650; }
  .mono { font-family: 'Mono Doc', 'Roboto Mono', Consolas, monospace; white-space: nowrap; font-weight: 500; }
  .nowrap { white-space: nowrap; }
  .muted { color: var(--label); }
  .small { font-size: 8.5pt; }
  .keep { break-inside: avoid; page-break-inside: avoid; }
  .measure { position: absolute; left: 0; top: 0; visibility: hidden; width: ${PAGE_W}mm; padding: 0 ${MARGIN}mm; }
  .inner { padding: 0 5mm; }
  .inner.top { padding-top: 1mm; }

  .wm { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-35deg); white-space: nowrap; font-weight: 800; letter-spacing: .04em; color: rgba(185, 28, 28, .11); z-index: 50; pointer-events: none; }
  .wm.sample { color: rgba(107, 114, 128, .14); }

  .pill { display: inline-block; border-radius: 1.2mm; padding: .5mm 2.4mm; color: #fff; font-weight: 600; font-size: 8.8pt; line-height: 1.35; }
  .pill.code { background: var(--accent); }
  .pill.code .mono { font-weight: 600; letter-spacing: .05em; }
  .pill.green { background: #008000; } .pill.amber { background: #B45309; } .pill.red { background: #B91C1C; }
  .prepared { margin-top: 2.4mm; font-size: 9.5pt; }

  table.grid { width: 100%; border-collapse: collapse; table-layout: fixed; }
  table.grid th { background: var(--head); color: var(--grey); font-weight: 650; font-size: 9pt; text-align: left; padding: 1.8mm 2.6mm; border: .75pt solid var(--rule); vertical-align: middle; }
  table.grid th .th-sub { font-weight: 400; font-size: 7.8pt; }
  table.grid td { padding: 1.9mm 2.6mm; border: .75pt solid var(--rule); vertical-align: middle; font-size: 9.3pt; }
  table.grid tr { break-inside: avoid; }
  table.summary td { font-size: 9.5pt; }
  .ptype { color: var(--label); font-size: 8.5pt; }
  .sub { font-size: 8.2pt; color: var(--label); margin-top: .3mm; }
  .x { display: flex; align-items: center; gap: 1.6mm; color: #4B5563; font-size: 8.8pt; line-height: 1.55; }

  .section { margin-top: 5mm; }
  .band { display: flex; justify-content: space-between; align-items: center; background: var(--brand-light); border-bottom: 1.5pt solid var(--brand); padding: 2.2mm 5mm; }
  .band-title { color: var(--brand); font-weight: 700; font-size: 11.5pt; }
  .band-right { color: var(--grey); font-weight: 650; font-size: 9.5pt; }
  .band-right .mono { font-weight: 650; }
  .sub-band { background: var(--head); color: var(--brand); font-weight: 700; font-size: 9.5pt; padding: 1.8mm 2.6mm; margin: 3mm 0 2mm; }

  .flight { display: grid; grid-template-columns: 43mm 1fr 21mm 1fr; gap: 3mm; align-items: start; padding: 4mm 5mm 2mm; }
  .al { display: flex; gap: 2.4mm; align-items: flex-start; }
  .al-badge { width: 9.5mm; height: 9.5mm; border-radius: 1.6mm; background: var(--brand-light); color: var(--brand); font-weight: 800; font-size: 9pt; display: flex; align-items: center; justify-content: center; flex: none; overflow: hidden; }
  .al-badge.img { background: transparent; }
  .al-badge img { width: 100%; height: 100%; object-fit: contain; }
  .al-name { color: var(--brand); font-weight: 700; font-size: 10pt; line-height: 1.25; }
  .al-no { color: var(--brand); font-size: 9pt; }
  .al-cabin { color: var(--accent); font-size: 9pt; }
  .al-op { color: var(--label); font-size: 8pt; }
  .chip { display: inline-block; margin-top: .6mm; font-size: 7.5pt; font-weight: 700; letter-spacing: .05em; padding: .3mm 1.6mm; border-radius: 1mm; border: .6pt solid currentColor; }
  .chip.green { color: #008000; } .chip.amber { color: #B45309; } .chip.red { color: #B91C1C; } .chip.neutral { color: #4B5563; }
  .ep .when { font-size: 9.3pt; color: #374151; white-space: nowrap; }
  .ep .when b { font-size: 11.5pt; color: #111827; }
  .ep .city { color: var(--brand); font-weight: 700; font-size: 11pt; margin-top: .7mm; }
  .ep .ap { color: var(--label); font-size: 8.3pt; line-height: 1.3; margin-top: .3mm; }
  .ep.to { text-align: right; }
  .plus { color: var(--accent); font-weight: 700; font-size: 8pt; margin-left: .4mm; }
  .mid { display: flex; flex-direction: column; align-items: center; padding-top: .6mm; }
  .mid .dur { font-size: 8.5pt; color: var(--label); margin-top: .4mm; white-space: nowrap; }
  .mid .stops { font-size: 8pt; color: var(--label); }

  .layover { margin: 1mm 5mm 1mm; background: #F3F4F6; border-radius: 1.4mm; padding: 1.6mm 3mm; font-size: 8.8pt; color: #374151; display: flex; align-items: center; gap: 2mm; flex-wrap: wrap; }
  .layover .warn { color: #B45309; font-weight: 700; margin-left: auto; }

  .hotel-info { display: flex; gap: 2.6mm; padding: 4mm 5mm 1mm; }
  .h-main { flex: 1; min-width: 0; }
  .h-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 3mm; }
  .h-name { color: var(--brand); font-weight: 700; font-size: 12pt; line-height: 1.25; }
  .stars { color: var(--accent); font-size: 10pt; letter-spacing: .3mm; margin-left: 1.6mm; }
  .chips { display: flex; gap: 1.4mm; flex: none; }
  .h-line { display: flex; align-items: center; gap: 1.4mm; flex-wrap: wrap; font-size: 9pt; color: #374151; margin-top: .8mm; }
  .h-line .sep { color: #D1D5DB; margin: 0 1.2mm; }
  .h-line span.nowrap { display: inline-flex; align-items: center; gap: 1.2mm; }
  .stay { display: grid; grid-template-columns: 1fr 26mm 1fr; gap: 3mm; align-items: center; padding: 3mm 5mm 1mm 16.9mm; }
  .stay .lbl { font-size: 8.3pt; color: var(--label); text-transform: uppercase; letter-spacing: .06em; font-weight: 600; }
  .stay .d { color: var(--brand); font-weight: 700; font-size: 11pt; margin-top: .3mm; }
  .stay .t { font-size: 9pt; color: #374151; }
  .stay .out { text-align: right; }
  .plain { font-size: 9.2pt; color: #374151; padding: 0 2.6mm; }

  .fare { padding-top: 3mm; }
  .frow { display: grid; grid-template-columns: 50% 50%; padding: 1.3mm 0; font-size: 9.5pt; }
  .frow .l { color: var(--grey); font-weight: 650; }
  .frow .v { color: #374151; }
  .frow.total .l, .frow.total .v { color: #111827; font-weight: 700; font-size: 10.3pt; }
  .frow.gst .l, .frow.gst .v { color: var(--label); font-weight: 400; font-size: 9pt; }
  .payhotel { margin: 2.6mm 5mm 0; border: 1pt solid #F59E0B; background: #FFFBEB; color: #B45309; border-radius: 1.6mm; padding: 2.2mm 3.5mm; font-size: 9.5pt; }
  .section > .keep > .payhotel:first-of-type { margin-top: 3mm; }

  .doc-h { color: var(--brand); font-weight: 700; font-size: 10.5pt; margin: 3mm 0 .8mm; }
  .doc-p { margin: 1.4mm 0; font-size: 9.3pt; color: #374151; line-height: 1.5; }
  .doc-row { display: grid; padding: .6mm 0; font-size: 9.1pt; color: #374151; overflow-wrap: anywhere; }
  .doc-row > span:not(:last-child) { padding-right: 2mm; }

  .bullets { padding-top: 2.6mm; }
  .bullets ul { margin: 0; padding-left: 4.4mm; }
  .bullets li { color: #4B5563; font-size: 9pt; line-height: 1.55; margin: .7mm 0; }
  .bullets li::marker { color: #C4C4C4; }
  .bullets li.warn { color: #B45309; font-weight: 600; }
  .bullets ul ul { margin-top: .3mm; }
  .bullets ul ul li { margin: .2mm 0; }
  .info-h { color: var(--brand); font-weight: 700; font-size: 9.5pt; margin: 1mm 0 .6mm; }
  .bullets + .bullets { padding-top: 1.6mm; }
  .bullets.flow, .bullets + .bullets.flow { padding-top: 0; }
  .bullets.flow li { break-inside: avoid; page-break-inside: avoid; }
  `;
}

function buildDocument(job, profiles, ctx, opts) {
  if (!job.request) fail('The job has no "request" section.');
  if (!TYPES.includes(upper(job.type))) fail(`type must be one of ${TYPES.join(', ')} (got "${job.type ?? ''}"). OTHER or unreadable documents are not built.`);
  job.type = upper(job.type);
  const price = upper(job.request.price);
  if (!PRICE_MODES.includes(price)) fail('Price mode is missing or unknown: ask the user for HIDE, SOURCE or CUSTOM.');
  const profile = resolveProfile(profiles, job.request, opts.sample);
  const pal = profile.palette;
  const kind = job.type.startsWith('AIR') ? 'AIR' : job.type === 'HOTEL' ? 'HOTEL' : job.type === 'DOCUMENT' ? 'DOC' : 'PKG';

  const model = {};
  if (kind === 'AIR' || kind === 'PKG') model.air = prepareAir(job, ctx);
  if (kind === 'HOTEL' || kind === 'PKG') model.hotels = prepareHotels(job, ctx);
  const statuses = [model.air?.status, ...(model.hotels ?? []).map((h) => h._status)].filter(Boolean);
  model.overall = statuses.find((s) => s.tone === 'red') ?? statuses.find((s) => !s.ok) ?? statuses.find((s) => s.unknown) ?? statuses[0] ?? { ok: true };
  if (model.overall.unknown) ctx.warn('The source does not say whether the booking is confirmed: the status prints as "—".');
  for (const s of statuses) if (!s.ok) ctx.warn(`Status is ${s.text}, not CONFIRMED: the copy carries a "NOT CONFIRMED" watermark.`);
  collectNotes(job, model, ctx);

  const sections = [];
  if (model.air) sections.push(...journeySections(model, ctx, pal));
  if (model.hotels) sections.push(...hotelSections(model, ctx, pal));
  if (kind === 'DOC') sections.push(...documentSections(job, ctx, opts.terms, opts.names));
  if (kind !== 'DOC' || price === 'CUSTOM') sections.push(fareSection(job, model, ctx));
  sections.push(notesSection(ctx));
  if (kind !== 'DOC') sections.push(infoSection(model, ctx, kind));

  // File name: <LASTNAME>_<PNR or ConfNo>_<AIR|HOTEL|PKG>_<travel date>.pdf
  const firstGuests = list(model.hotels?.[0]?._rooms?.[0]?.guests);
  const lead = model.air ? model.air.pax.find((p) => upper(p.type) === 'ADT') ?? model.air.pax[0] : firstGuests.find((g) => g?.lead) ?? firstGuests[0];
  const leadLast = typeof lead === 'string' ? lead.split(/[\s/]+/)[0] : lead?.last;
  const ref = model.air ? model.air.pnrs[0] : model.hotels?.[0].confirmation_no;
  const start = model.air ? model.air.segs[0]._dep : model.hotels?.[0]._in;
  const clean = (s) => upper(s).replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'NA';
  const title = opts.terms.some((t) => t.trim() && termPattern(t).test(String(job.document?.title))) ? '' : job.document?.title;
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // the date in India
  const fileName = kind === 'DOC' ? `${clean(title).slice(0, 40)}_DOC_${fileDate(when(today, 'today'))}.pdf` : `${clean(leadLast)}_${clean(ref)}_${kind}_${start ? fileDate(start) : 'NODATE'}.pdf`;

  const wmParts = [];
  if (profile.sample) wmParts.push('SAMPLE');
  if (!model.overall.ok) wmParts.push(`NOT CONFIRMED – ${model.overall.text}`);
  const wm = wmParts.join(' – ');
  const wmSize = wm ? Math.min(64, Math.round(900 / wm.length)) : 0;
  const fonts = fontFaces();
  const docTitle = { AIR: 'E-Ticket', HOTEL: 'Hotel Voucher', PKG: 'Travel Package', DOC: 'Travel Document' }[kind];
  const head = headerInner(profile, dataUri(profile.logoPath), docTitle);
  const foot = footerInner(profile);

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(fileName.replace(/\.pdf$/, ''))}</title>
<style>${fonts.page}${css(pal)}</style></head><body>
${wm ? `<div class="wm${model.overall.ok ? ' sample' : ''}" style="font-size:${wmSize}pt">${esc(wm)}</div>` : ''}
<div class="measure" id="m-head">${head}</div><div class="measure" id="m-foot">${foot}</div>
${kind !== 'DOC' ? bookingSummary(kind, model, job, ctx) : blank(job.request.customer) ? '' : `<div class="inner prepared"><span class="muted">Prepared for:</span> <b>${esc(job.request.customer)}</b></div>`}
${sections.join('\n')}
</body></html>`;

  const codes = [];
  if (model.air) {
    model.air.pnrs.forEach((v) => codes.push({ label: 'Airline PNR', value: v }));
    model.air.pax.forEach((p) => list(p.eticket).forEach((t) => codes.push({ label: `Ticket no. (passenger ${p._n})`, value: String(t) })));
    model.air.segs.forEach((s) => !blank(s.flight) && codes.push({ label: 'Flight number', value: String(s.flight) }));
  }
  (model.hotels ?? []).forEach((h) => !blank(h.confirmation_no) && String(h.confirmation_no).split(/,\s+/).forEach((value) => codes.push({ label: `Confirmation no. (${h._label})`, value })));

  return {
    html,
    headerTemplate: templateFrame(fonts, head, `${TEMPLATE_PAD}mm ${MARGIN}mm 0`),
    footerTemplate: templateFrame(fonts, foot, `0 ${MARGIN}mm ${TEMPLATE_PAD}mm`),
    fileName,
    codes,
    kind,
    model,
    profile,
    visibleText: `${html.replace(/<style[\s\S]*?<\/style>/g, ' ')} ${head} ${foot}`,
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

function blockedTerms(firewall, job) {
  return [...list(firewall.blocked_terms), ...list(firewall.supplier_names), ...list(job._firewall)].map(String);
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

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject, method });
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
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`The browser exited early (code ${code}).\n${log.slice(-800)}`));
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

/** The browser to print with and its flags: Edge or Chrome on a PC, @sparticuz/chromium on the server. */
async function browserLaunch() {
  // Since Edge 159 (Dec 2026), Edge on Windows starts a second copy of itself and the first one exits
  // at once: without this flag the DevTools address never arrives and that copy is left running.
  if (!serverless()) return { exe: findBrowser(), args: ['--headless=new', '--disable-gpu', '--edge-skip-compat-layer-relaunch'] };
  const { default: chromium } = await import('@sparticuz/chromium');
  chromium.setGraphicsMode = false; // no WebGL needed: skips unpacking SwiftShader
  // The page is our own HTML with data: URIs only, so web security stays on.
  const args = chromium.args.filter((a) => !['--disable-web-security', '--allow-running-insecure-content'].includes(a));
  return { exe: await chromium.executablePath(), args };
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
    // draw the header and footer templates in system fonts instead of their embedded Inter.
    const bodyWidthPx = Math.round((PAGE_W - 2 * MARGIN) * PX_PER_MM);
    const m = await evaluate(send, `document.fonts.ready.then(() => {
      document.documentElement.style.width = '${bodyWidthPx}px';
      const mm = (el) => el.getBoundingClientRect().height / ${PX_PER_MM};
      return { head: mm(document.getElementById('m-head')), foot: mm(document.getElementById('m-foot')), fonts: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family) };
    })`);
    const marginTop = MARGIN + m.head + GAP_BELOW_HEADER;
    const marginBottom = MARGIN + m.foot + GAP_ABOVE_FOOTER;
    const usable = PAGE_H - marginTop - marginBottom;
    const tall = await evaluate(send, `(() => {
      document.querySelectorAll('.measure').forEach((n) => n.remove());
      const tall = [...document.querySelectorAll('.keep')]
        .map((el) => ({ h: el.getBoundingClientRect().height / ${PX_PER_MM}, text: el.innerText.trim().slice(0, 60).replace(/\\s+/g, ' ') }))
        .filter((b) => b.h > ${usable.toFixed(2)});
      document.documentElement.style.width = '';
      return tall;
    })()`);

    const inch = (mmv) => mmv / 25.4;
    const { data } = await send('Page.printToPDF', {
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: doc.headerTemplate,
      footerTemplate: doc.footerTemplate,
      paperWidth: inch(PAGE_W),
      paperHeight: inch(PAGE_H),
      marginTop: inch(marginTop),
      marginBottom: inch(marginBottom),
      marginLeft: inch(MARGIN),
      marginRight: inch(MARGIN),
      preferCSSPageSize: false,
      scale: 1,
    });
    const written = writeOutput(outFile, Buffer.from(data, 'base64'));
    return { file: written, fonts: m.fonts, tall, html: htmlPath, tmp, margins: { top: marginTop, bottom: marginBottom } };
  } finally {
    try {
      await cdp?.send('Browser.close');
    } catch {
      // the browser may already be gone
    }
    cdp?.close();
    if (!(await waitExit(child, 5000))) child.kill();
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
    counts.push(`${m.hotels.length} hotel(s)`, `${m.hotels.reduce((s, h) => s + h._rooms.length, 0)} room(s)`);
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
      { label: '"Page X of Y" on every page', ok: Boolean(verified.page_numbers_ok), text: verified.page_numbers_ok ? 'yes' : 'NO' },
      { label: 'Text extracts cleanly (no private-use glyphs)', ok: !verified.pua_chars.length, text: verified.pua_chars.length ? `NO ${verified.pua_chars.join(' ')}` : 'yes' },
    );
    // Only the bundled fonts look the same on every computer and on the server.
    const fonts = list(verified.fonts);
    const other = fonts.filter((f) => !/^(Inter|RobotoMono)\b/.test(f));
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
    profile: { key: doc.profile.key, name: doc.profile.name, logo: doc.profile.logoKey, sample: doc.profile.sample, gaps: doc.profile.gaps.map((f) => PROFILE_TEXT[f]) },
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
  out.push(`- Company profile: ${r.profile.key} (${r.profile.name}), logo ${r.profile.logo}; price mode ${r.price}${r.profile.sample ? `; SAMPLE (profile gaps: ${r.profile.gaps.join(', ') || 'none'})` : ''}`);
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
  const args = { job: null, out: path.join(ROOT, 'output'), keepHtml: false, verify: true, sample: false, logo: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') args.out = path.resolve(argv[++i]);
    else if (a === '--logo') args.logo = argv[++i];
    else if (a === '--keep-html') args.keepHtml = true;
    else if (a === '--no-verify') args.verify = false;
    else if (a === '--sample') args.sample = true;
    else if (!a.startsWith('--') && !args.job) args.job = path.resolve(a);
    else fail(`Unknown argument: ${a}`);
  }
  if (!args.job) fail('Usage: node render.mjs <job.json> [--sample] [--logo <key>] [--out <dir>] [--keep-html] [--no-verify]');
  return args;
}

/**
 * Builds, prints and checks one customer copy. The command line (main below) and the window
 * (app/server.mjs) both use it. Throws JobError when the copy must not be built (STOPPED).
 * Returns the saved file, the REPORT as data and as text, and ok = false when verification failed.
 */
export async function renderJob(job, { out = path.join(ROOT, 'output'), sample = false, verify = true, keepHtml = false, logo = null, profiles = null, verifier = null } = {}) {
  if (logo && job.request) job.request.logo = logo;
  profiles ??= loadProfiles();
  const firewall = readJson(path.join(ROOT, 'config', 'firewall.json'), 'firewall');
  const ctx = new Ctx();
  const terms = blockedTerms(firewall, job);
  const doc = buildDocument(job, profiles, ctx, { sample, terms, names: [...list(firewall.supplier_names), ...list(job._firewall).filter((t) => /^[A-Za-z .-]+$/.test(t))].map(String) });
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
  return { file: printed.file, report: data, text: formatReport(data), sample: doc.profile.sample, ok: verified.skipped ? null : Boolean(verified.ok) };
}

/** config/profiles.json, the company profile(s). */
export function loadProfiles() {
  return readJson(path.join(ROOT, 'config', 'profiles.json'), 'profiles');
}

/** Which details of a company profile are still unfilled, and its logos, for the window. */
export function companyStatus(key, profiles = null) {
  profiles ??= loadProfiles();
  const keys = Object.keys(profiles).filter((k) => !k.startsWith('_'));
  const p = profiles[key ?? keys[0]];
  if (!p) fail(`No company profile "${key}" in config/profiles.json.`);
  const logos = Object.entries(p.logos ?? {}).map(([k, v]) => ({ key: k, file: typeof v === 'string' ? v : v?.file, label: typeof v === 'string' ? null : v?.label ?? null }));
  return { key: key ?? keys[0], name: p.name, gaps: Object.keys(PROFILE_TEXT).filter((f) => unfilled(p[f])).map((f) => ({ field: f, label: PROFILE_TEXT[f] })), logos, defaultLogo: p.default_logo ?? logos[0]?.key };
}

export { JobError, ROOT, PROFILE_TEXT, findPython, findBrowser };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const job = readJson(args.job, 'job');
  const result = await renderJob(job, { out: args.out, sample: args.sample, verify: args.verify, keepHtml: args.keepHtml, logo: args.logo });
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
