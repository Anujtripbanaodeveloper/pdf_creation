/**
 * Everything the web version keeps, in one private Vercel Blob store (BLOB_READ_WRITE_TOKEN):
 *
 *   users/<username>.json      one account: name, role, password hash, sign-in state
 *   settings/<name>.json       company details (overriding config/profiles.json), the Claude key
 *   copies/<key>.json          one customer copy: the PDF, its booking data, options and REPORT
 *
 * A copy is deleted 5 hours after it was made (the user's rule, 16 Dec 2026): it is refused from
 * then on, and sweepExpired() deletes it. With a database (web/server/db.mjs, DATABASE_URL) each
 * copy also has a booking record there, which stays when the PDF goes; the History lists those.
 *
 * Reads skip the CDN cache (useCache: false), so a change is seen at once, and updates are
 * conditional on the ETag that was read, so two people saving at once cannot overwrite each
 * other. Hobby plans allow 2,000 uploads and listings a month, so each copy is one blob.
 */
import crypto from 'node:crypto';
import { put, get, list, del, BlobPreconditionFailedError } from '@vercel/blob';
import { dbOn, recordCopy, forgetCopy, expiredKeys, markPdfDeleted, listRecords, importOld, importDone, logDbError, KEEP_PDF_HOURS } from './db.mjs';

const PRIVATE = { access: 'private' };

export class StoreConflict extends Error {}

async function readJson(pathname) {
  const r = await get(pathname, { ...PRIVATE, useCache: false });
  if (!r || r.statusCode !== 200) return null;
  const text = await new Response(r.stream).text();
  return { data: JSON.parse(text), etag: r.blob.etag };
}

/** etag: update only if unchanged since read; create: fail if it exists already. */
async function writeJson(pathname, data, { etag = null, create = false } = {}) {
  try {
    const r = await put(pathname, JSON.stringify(data), {
      ...PRIVATE,
      contentType: 'application/json',
      addRandomSuffix: false,
      allowOverwrite: !create,
      cacheControlMaxAge: 60,
      ...(etag ? { ifMatch: etag } : {}),
    });
    return r.etag;
  } catch (e) {
    if (e instanceof BlobPreconditionFailedError || (create && /already exists/i.test(e?.message ?? ''))) throw new StoreConflict(pathname);
    throw e;
  }
}

// ---------------------------------------------------------------- users

export const USERNAME = /^[a-z0-9][a-z0-9.-]{1,31}$/;
const userPath = (u) => `users/${u}.json`;
const userCache = new Map();
const USER_CACHE_MS = 20_000;

/** The account, or null. maxAgeMs: accept a copy read this long ago (for the check on every request). */
export async function getUser(username, { maxAgeMs = 0 } = {}) {
  if (!USERNAME.test(String(username ?? ''))) return null;
  const hit = userCache.get(username);
  if (hit && maxAgeMs && Date.now() - hit.at < maxAgeMs) return hit.user;
  const r = await readJson(userPath(username));
  const user = r ? { ...r.data, _etag: r.etag } : null;
  userCache.set(username, { at: Date.now(), user });
  return user;
}

export async function saveUser(user, { create = false } = {}) {
  const { _etag, ...data } = user;
  const etag = await writeJson(userPath(data.username), data, { etag: create ? null : _etag, create });
  const saved = { ...data, _etag: etag };
  userCache.set(data.username, { at: Date.now(), user: saved });
  return saved;
}

export async function deleteUser(username) {
  await del(userPath(username));
  userCache.delete(username);
}

export async function listUsers() {
  const names = [];
  let cursor;
  do {
    const page = await list({ prefix: 'users/', limit: 1000, cursor });
    for (const b of page.blobs) {
      const m = /^users\/([^/]+)\.json$/.exec(b.pathname);
      if (m) names.push(m[1]);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  const users = await Promise.all(names.map((n) => getUser(n)));
  return users.filter(Boolean);
}

// ---------------------------------------------------------------- settings

const settingsCache = new Map();

export async function getSettings(name, { maxAgeMs = 15_000 } = {}) {
  const hit = settingsCache.get(name);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.data;
  const r = await readJson(`settings/${name}.json`);
  const data = r?.data ?? {};
  settingsCache.set(name, { at: Date.now(), data });
  return data;
}

export async function saveSettings(name, data) {
  await writeJson(`settings/${name}.json`, data);
  settingsCache.set(name, { at: Date.now(), data });
  return data;
}

// ---------------------------------------------------------------- copies

// copies/<13-digit reverse time>_<6 random>_<maker>_<file name without .pdf>.json
// The reverse time makes the store's name order newest first; the name carries what the
// history list shows, so listing needs no extra reads. <maker> is the name typed under
// "Made by", as nameSlug() writes it; the copy itself keeps the name as typed.
const COPY_KEY = /^copies\/(\d{13})_([a-z0-9]{6})_([a-z0-9][a-z0-9.-]{1,31})_([A-Za-z0-9_-]{1,160})\.json$/;
const REV = 9_999_999_999_999;

/** "Priya Sharma" → "priya-sharma", for a copy's name in the store; "guest" when nothing is left. */
export function nameSlug(name) {
  const s = String(name ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '');
  return USERNAME.test(s) ? s : 'guest';
}

export function parseCopyKey(key) {
  const m = COPY_KEY.exec(String(key ?? ''));
  if (!m) return null;
  return { key: m[0], at: new Date(REV - Number(m[1])).toISOString(), by: m[3], file: `${m[4]}.pdf` };
}

export const KEEP_PDF_MS = KEEP_PDF_HOURS * 60 * 60 * 1000;
/** True once a copy is more than 5 hours old: its PDF is no longer given out, and is deleted. */
export const pdfExpired = (info) => Date.now() - Date.parse(info.at) > KEEP_PDF_MS;

export async function saveCopy({ by, fileName, record, pdf }) {
  const base = fileName.replace(/\.pdf$/i, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 160);
  const rand = crypto.randomBytes(6).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 6);
  const key = `copies/${String(REV - Date.now()).padStart(13, '0')}_${rand}_${by}_${base}.json`;
  await writeJson(key, { ...record, pdf: pdf.toString('base64') }, { create: true });
  const info = parseCopyKey(key);
  // The record is a help, not the copy: a database that is down never stops a copy being made.
  if (dbOn()) await recordCopy(info, record).catch((e) => logDbError('record', e));
  return info;
}

/** Every copy in the Blob store (one listing per 1,000 copies). */
async function allBlobCopies() {
  const out = [];
  let cursor;
  do {
    const page = await list({ prefix: 'copies/', limit: 1000, cursor });
    out.push(...page.blobs.map((b) => parseCopyKey(b.pathname)).filter(Boolean));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return out;
}

const FILE_RE = /^(.*)_([^_]+)_(AIR|HOTEL|PKG)_(\d{2})([A-Za-z]{3})(\d{4})(?:-v\d+)?\.pdf$/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** What a copy's file name says (LASTNAME_PNR_AIR_20Dec2026.pdf), for copies made before the database. */
function fileFacts(file) {
  const m = FILE_RE.exec(file);
  if (!m) return {};
  const month = MONTHS.indexOf(m[5].toLowerCase()) + 1;
  return {
    lead_name: m[1].replace(/[-_]+/g, ' '),
    reference: m[2] === 'NA' ? null : m[2],
    booking_type: { AIR: 'AIR', HOTEL: 'HOTEL', PKG: 'PACKAGE' }[m[3]],
    travel_date: month ? `${m[6]}-${String(month).padStart(2, '0')}-${m[4]}` : null,
  };
}

let imported = false;

/**
 * The History, newest first. From the database when there is one (q searches every copy there);
 * otherwise from the Blob store, where only copies younger than 5 hours are left.
 */
export async function listCopies({ cursor = undefined, limit = 50, q = '' } = {}) {
  if (dbOn()) {
    try {
      if (!imported && !(await importDone())) await importOld(await allBlobCopies(), fileFacts);
      imported = true;
      return { ...(await listRecords({ cursor: cursor ?? null, limit, q })), records: true };
    } catch (e) {
      logDbError('history', e);
    }
  }
  // The Blob store's own cursor is not a key: a page of records never continues here.
  const page = await list({ prefix: 'copies/', limit, cursor: cursor && !cursor.startsWith('copies/') ? cursor : undefined });
  const items = page.blobs.map((b) => parseCopyKey(b.pathname)).filter((c) => c && !pdfExpired(c));
  items.sort((a, b) => (a.key < b.key ? -1 : 1));
  return { items, cursor: page.hasMore ? page.cursor : null, records: false };
}

export async function getCopy(key) {
  const info = parseCopyKey(key);
  if (!info || pdfExpired(info)) return null;
  const r = await readJson(key);
  return r?.data ?? null;
}

/** Deleted on purpose (the Delete button, or "Update the copy"): the PDF and its record. */
export async function deleteCopy(key) {
  if (!parseCopyKey(key)) return;
  await del(key);
  if (dbOn()) await forgetCopy(key).catch((e) => logDbError('forget', e));
}

let lastSweep = 0;

/**
 * Deletes the PDFs of copies more than 5 hours old; their records stay. With a database this is one
 * query, so it runs whenever the site is used (at most every 10 minutes). Listing the Blob store
 * counts against its monthly allowance, so that happens only with all: true (the daily cleanup).
 */
export async function sweepExpired({ all = false } = {}) {
  if (!all && Date.now() - lastSweep < 10 * 60 * 1000) return 0;
  lastSweep = Date.now();
  const keys = new Set();
  if (dbOn()) {
    try {
      for (const k of await expiredKeys()) keys.add(k);
    } catch (e) {
      logDbError('sweep', e);
    }
  }
  if (all) for (const c of await allBlobCopies()) if (pdfExpired(c)) keys.add(c.key);
  const gone = [...keys];
  if (!gone.length) return 0;
  await del(gone);
  if (dbOn()) await markPdfDeleted(gone).catch((e) => logDbError('mark', e));
  console.log('[sweep]', JSON.stringify({ deleted: gone.length }));
  return gone.length;
}
