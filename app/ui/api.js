// Calls to the server: the PC window (app/server.mjs) or the website (api/). Both have the same routes.
import { $ } from './dom.js';

const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content ?? '';
export const WEB = meta('mode') === 'web';
export const VERSION = meta('version');
const TOKEN = WEB ? '' : meta('token');

/** A problem to show as it is. handled: something else already told the person. */
export class AppError extends Error {
  constructor(message, more = {}) {
    super(message);
    Object.assign(this, more);
  }
}

// main.js sets these: what to do when the session ends or a temporary password must be changed.
export const on = { signedOut: () => {}, mustChange: () => {} };

const STATUS_TEXT = {
  413: 'The file is too large for the website (4 MB at most). Take a screenshot of the ticket and paste it instead.',
  502: 'The server had a problem. Try again in a moment.',
  504: 'The server took too long. Try again.',
};
const UNREACHABLE = WEB
  ? 'The website could not be reached. Check the internet connection and try again.'
  : 'The Customer Copy program has stopped. Close this window and open it again from the desktop shortcut.';

export function offline(is) {
  $('#offline').textContent = is ? UNREACHABLE : '';
  $('#offline').hidden = !is;
}

/** GET without a body, POST with one: an object goes as JSON, a File or Blob as it is. */
export async function api(path, body) {
  const headers = WEB ? { 'X-Requested-With': 'bnt' } : { 'X-Token': TOKEN };
  const file = body instanceof Blob;
  if (body !== undefined) headers['Content-Type'] = file ? 'application/octet-stream' : 'application/json';
  let res;
  try {
    res = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers, body: file ? body : body && JSON.stringify(body), cache: 'no-store', credentials: 'same-origin' });
  } catch {
    offline(true);
    throw new AppError(UNREACHABLE);
  }
  offline(false);
  const data = await res.json().catch(() => null); // null: a timeout page, not JSON
  if (res.ok) return data;
  const handled = (res.status === 401 && data?.login) || (res.status === 403 && data?.mustChange);
  if (res.status === 401 && data?.login) on.signedOut();
  if (res.status === 403 && data?.mustChange) on.mustChange();
  throw new AppError(data?.error ?? STATUS_TEXT[res.status] ?? `Something went wrong (error ${res.status}).`, { handled, status: res.status });
}

/** The PC window: its server stops when no window has called it for two minutes. */
export function keepAwake() {
  let missed = 0;
  setInterval(async () => {
    const alive = await fetch('/api/ping', { method: 'POST', headers: { 'X-Token': TOKEN } }).then((r) => r.ok, () => false);
    missed = alive ? 0 : missed + 1;
    offline(missed >= 2);
  }, 20_000);
}

/** The website's PDF reader and copy maker sleep when idle: wakes them before they are needed. */
let warmed = 0;
export function warmUp() {
  if (!WEB || Date.now() - warmed < 120_000) return;
  warmed = Date.now();
  for (const path of ['/api/pdf?warm', '/api/render?warm']) fetch(path, { headers: { 'X-Requested-With': 'bnt' } }).catch(() => {});
}
