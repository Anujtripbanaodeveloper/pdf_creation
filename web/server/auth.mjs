/**
 * Sign-in for the web version. Making a copy needs no sign-in (the user's choice, 16 Dec 2026):
 * accounts are for the admins, who see the History and change the Settings. Passwords are hashed
 * with scrypt, and the session is a signed cookie (HttpOnly, Secure, SameSite=Strict, 12 hours).
 * The cookie carries the account's session number, so changing a password, resetting it or
 * switching an account off signs that person out everywhere. SESSION_SECRET (an environment
 * variable on Vercel) signs the cookie and the copy tokens.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, cookie } from './http.mjs';
import { getUser, saveUser, StoreConflict } from './store.mjs';

const scrypt = promisify(crypto.scrypt);
export const COOKIE = 'bnt_session';
const TTL_S = 12 * 3600;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const LOCK_AFTER = 5;

export function secret() {
  const s = process.env.SESSION_SECRET ?? '';
  if (s.length < 32) throw new Error('SESSION_SECRET is missing or too short (32 characters at least).');
  return s;
}

/** A key for one purpose, derived from SESSION_SECRET. */
export const derivedKey = (purpose) => crypto.createHmac('sha256', secret()).update(purpose).digest();

// ---------------------------------------------------------------- passwords

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password.normalize('NFKC'), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function checkPassword(password, stored) {
  const [kind, N, r, p, salt, hash] = String(stored ?? '').split('$');
  if (kind !== 'scrypt' || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = await scrypt(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(got, expected);
}

const DUMMY = 'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/** A temporary password for a new or reset account, easy to read out: xxxx-xxxx-xxxx. */
export function tempPassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const part = () => Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join('');
  return `${part()}-${part()}-${part()}`;
}

export function passwordProblem(password, username) {
  const pw = String(password ?? '');
  if (pw.length < 10) return 'Use at least 10 characters.';
  if (pw.length > 200) return 'That password is too long.';
  if (username && pw.toLowerCase().includes(String(username).toLowerCase())) return 'Do not use your username in the password.';
  return null;
}

// ---------------------------------------------------------------- session cookie

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', derivedKey('bnt-session')).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function readToken(token) {
  const [body, sig] = String(token ?? '').split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', derivedKey('bnt-session')).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p && typeof p.u === 'string' && Number(p.exp) > Date.now() / 1000 ? p : null;
  } catch {
    return null;
  }
}

export function sessionCookie(user) {
  const now = Math.floor(Date.now() / 1000);
  const token = sign({ u: user.username, v: user.sv, iat: now, exp: now + TTL_S });
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${TTL_S}`;
}

export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

/**
 * The signed-in person for this request, or a 401. While a temporary password is in use, only
 * the routes that set a new one are allowed (mustChangeOk). Returns { user, renew }: renew is a
 * fresh cookie once half of the 12 hours have passed.
 */
export async function requireUser(request, { mustChangeOk = false, admin = false } = {}) {
  const s = readToken(cookie(request, COOKIE));
  if (!s) throw new HttpError(401, 'Please sign in.', { login: true });
  const user = await getUser(s.u, { maxAgeMs: 20_000 });
  if (!user || !user.active || user.sv !== s.v) throw new HttpError(401, 'Please sign in again.', { login: true });
  if (user.mustChange && !mustChangeOk) throw new HttpError(403, 'Choose your own password first.', { mustChange: true });
  if (admin && user.role !== 'admin') throw new HttpError(403, 'Only an admin can do this.');
  const renew = s.exp - Date.now() / 1000 < TTL_S / 2 ? sessionCookie(user) : null;
  return { user, renew };
}

/** The signed-in person, or { user: null } for everyone else: the website works without a sign-in. */
export async function optionalUser(request) {
  try {
    return await requireUser(request, { mustChangeOk: true });
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) return { user: null, renew: null };
    throw e;
  }
}

// ---------------------------------------------------------------- copy tokens

// The browser that made a copy gets a token for it, good for 24 hours: it shows the PDF, and
// lets that browser replace the copy ("Update the copy") or delete it, with no sign-in. The rest
// of the History stays for signed-in people.
const COPY_TTL_S = 24 * 3600;
const copySig = (key, exp) => crypto.createHmac('sha256', derivedKey('bnt-copy')).update(`${key}|${exp}`).digest();

export function copyToken(key) {
  const exp = Math.floor(Date.now() / 1000) + COPY_TTL_S;
  return `${exp}.${copySig(key, exp).toString('base64url')}`;
}

export function copyTokenOk(key, token) {
  const [exp, sig] = String(token ?? '').split('.');
  if (!/^\d{9,12}$/.test(exp ?? '') || !sig || Number(exp) < Date.now() / 1000) return false;
  const expected = copySig(key, exp);
  const got = Buffer.from(sig, 'base64url');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// ---------------------------------------------------------------- signing in

/** Checks a username and password; counts wrong passwords and locks the account for a while after 5. */
export async function signIn(username, password) {
  const name = String(username ?? '').trim().toLowerCase();
  const user = await getUser(name);
  if (!user || !user.active) {
    await checkPassword(String(password ?? ''), DUMMY); // same time as a real check
    throw new HttpError(401, 'Wrong username or password.');
  }
  const now = Date.now();
  if (user.lockedUntil && user.lockedUntil > now) {
    const mins = Math.ceil((user.lockedUntil - now) / 60000);
    throw new HttpError(429, `Too many wrong passwords. Try again in ${mins} minute${mins > 1 ? 's' : ''}, or ask an admin to reset the password.`);
  }
  const ok = await checkPassword(String(password ?? ''), user.hash);
  if (!ok) {
    const fails = (user.fails ?? 0) + 1;
    const lockedUntil = fails >= LOCK_AFTER ? now + Math.min(24 * 60, 15 * 2 ** (fails - LOCK_AFTER)) * 60000 : null;
    try {
      await saveUser({ ...user, fails, lockedUntil });
    } catch (e) {
      if (!(e instanceof StoreConflict)) throw e;
    }
    throw new HttpError(401, 'Wrong username or password.');
  }
  // Written only when there is something to reset: each write counts against the Blob plan.
  if (user.fails || user.lockedUntil) return saveUser({ ...user, fails: 0, lockedUntil: null });
  return user;
}

/** A user record for a new account (role: admin or staff), with a temporary password. */
export async function newAccount({ username, name, role }) {
  const password = tempPassword();
  const user = {
    username,
    name: String(name ?? '').trim().slice(0, 80) || username,
    role: role === 'admin' ? 'admin' : 'staff',
    active: true,
    hash: await hashPassword(password),
    mustChange: true,
    sv: 1,
    fails: 0,
    lockedUntil: null,
    created: new Date().toISOString(),
  };
  return { user, password };
}

/** What the page may see of an account. */
export const publicUser = (u) => ({ username: u.username, name: u.name, role: u.role, active: u.active, mustChange: Boolean(u.mustChange), created: u.created ?? null, locked: Boolean(u.lockedUntil && u.lockedUntil > Date.now()) });
