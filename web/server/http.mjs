/**
 * Small helpers for the web version's functions (api/*.mjs), which use the fetch Web standard:
 * a Request comes in, a Response goes out.
 */
import { JobError } from '../../render.mjs';
import { ReaderError } from '../../app/readers/claude.mjs';
import { OptionsError } from '../../app/options.mjs';

/** A problem the person can act on: shown as it is, with this HTTP status. */
export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...BASE_HEADERS, ...headers } });
}

export function bytes(body, contentType, headers = {}) {
  return new Response(body, { status: 200, headers: { 'Content-Type': contentType, ...BASE_HEADERS, ...headers } });
}

/**
 * Requests that change something must come from this site's own page. The session cookie is
 * SameSite=Strict already; this also refuses cross-site requests by their browser headers.
 */
export function sameSite(request) {
  const site = request.headers.get('sec-fetch-site');
  // 'none' is a link typed or bookmarked by the person: fine for opening a PDF, not for changes.
  if (site && site !== 'same-origin' && !(site === 'none' && request.method === 'GET')) throw new HttpError(403, 'This request did not come from the Customer Copy page.');
  const origin = request.headers.get('origin');
  if (origin) {
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      // not a URL
    }
    if (originHost !== host) throw new HttpError(403, 'This request did not come from the Customer Copy page.');
  }
  if (request.method === 'POST' && request.headers.get('x-requested-with') !== 'bnt') throw new HttpError(403, 'This request did not come from the Customer Copy page.');
}

async function readLimited(request, limit) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > limit) throw new HttpError(413, `The file is too large (${Math.floor(limit / 1024 / 1024)} MB at most).`);
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > limit) throw new HttpError(413, `The file is too large (${Math.floor(limit / 1024 / 1024)} MB at most).`);
  return body;
}

export async function readBody(request, limit) {
  return readLimited(request, limit);
}

export async function readJson(request, limit = 3 * 1024 * 1024) {
  const body = await readLimited(request, limit);
  try {
    const data = JSON.parse(body.toString('utf8') || '{}');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
    return data;
  } catch {
    throw new HttpError(400, 'Bad request.');
  }
}

export function cookie(request, name) {
  for (const part of String(request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * Wraps a route: known errors become a JSON message; anything else is logged (without request
 * data, which can hold passengers' details) and answered with a plain message.
 */
export async function guarded(route, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
    if (e instanceof OptionsError) return json({ error: e.message }, 400);
    if (e instanceof ReaderError) return json({ error: e.message }, 400);
    if (e instanceof JobError) return json({ error: `The copy was not made: ${e.message}` }, 422);
    // A JSON SyntaxError quotes the text it failed on, which can be booking data: log only where
    // it happened. Other messages come from this code, the Blob store or the browser.
    const frames = String(e?.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 8).join('\n');
    const message = e?.name === 'SyntaxError' ? '(message not logged)' : String(e?.message ?? e).slice(0, 300);
    console.error(`[${route}]`, e?.name ?? 'Error', e?.code ?? '', message, `\n${frames}`);
    return json({ error: 'Something went wrong on the server. Try again; if it keeps happening, tell the admin.' }, 500);
  }
}
