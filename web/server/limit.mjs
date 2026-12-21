/**
 * How often one internet address may use each part of the website, so that nobody can flood it, guess
 * passwords or use up the plan's allowance. An office shares one address, so the numbers leave
 * room for a whole team. Counted in this function's memory; making a copy and signing in are also
 * counted in the database, which every running copy of the function shares. Addresses are kept
 * only as a keyed hash.
 */
import crypto from 'node:crypto';
import { derivedKey } from './auth.mjs';
import { countHit, dbOn, logDbError } from './db.mjs';
import { HttpError } from './http.mjs';

const WINDOW_S = 60;
const PER_MINUTE = { render: 30, login: 10, password: 10, account: 30, company: 20, cleanup: 5, copy: 120 };
const OTHERS = 90;
const SHARED = ['render', 'login'];
const DB_WAIT_MS = 1500; // a slow database never holds up a copy

const counts = new Map();

function countHere(key, win) {
  if (counts.size > 5000) counts.clear();
  const seen = counts.get(key);
  const n = seen?.win === win ? seen.n + 1 : 1;
  counts.set(key, { win, n });
  return n;
}

const countShared = (key, win) => Promise.race([
  countHit(key, win).catch((e) => {
    logDbError('limit', e);
    return 0;
  }),
  new Promise((done) => {
    setTimeout(done, DB_WAIT_MS, 0).unref();
  }),
]);

/** Refuses the request (429) when its address has used this route too often in the last minute. */
export async function limit(request, route) {
  // Vercel writes these headers itself; a visitor cannot choose them.
  const address = request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? 'unknown';
  const key = `${route}:${crypto.createHmac('sha256', derivedKey('bnt-limit')).update(address).digest('base64url').slice(0, 22)}`;
  const now = Math.floor(Date.now() / 1000);
  const win = now - (now % WINDOW_S);
  const most = PER_MINUTE[route] ?? OTHERS;
  let n = countHere(key, win);
  if (n <= most && dbOn() && SHARED.includes(route)) n = Math.max(n, await countShared(key, win));
  if (n > most) throw new HttpError(429, 'Too many requests at once. Wait a minute and try again.', { retryAfter: win + WINDOW_S - now });
}
