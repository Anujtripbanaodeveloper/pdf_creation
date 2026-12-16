'use strict';
/*
 * The Customer Copy page. The same page runs in two places:
 * - the PC window (mode "local", served by app/server.mjs): every request carries the token the
 *   server wrote into the page;
 * - the website (mode "web", built by web/build.mjs for Vercel): anyone with the link makes
 *   copies without signing in, typing their name under "Made by" (kept in the History, never
 *   printed). Admins sign in for the History and Settings: the session is an HttpOnly cookie.
 *   Every request carries the X-Requested-With header the server checks.
 */
const MODE = document.querySelector('meta[name="mode"]')?.content === 'web' ? 'web' : 'local';
const WEB = MODE === 'web';
const TOKEN = WEB ? '' : (document.querySelector('meta[name="token"]')?.content ?? '');
const WEB_MAX_UPLOAD = 4.4 * 1024 * 1024; // Vercel takes request bodies up to 4.5 MB
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  status: null,
  // The booking on screen: { id (PC only), file, reader, job (as read), unused, problems, check,
  // text and upload (web: the supplier file's text and the file, for "Read again with Claude"),
  // made (when it was opened from the history) }.
  doc: null,
  orig: null, // the booking as read, to compare the edits with
  job: null, // the booking as edited on the form: what the copy is made from
  removed: 0, // passengers, flights, rooms… removed from what was read
  changes: 0, // fields changed + items removed
  openNext: new Set(), // boxes to open on the next form render (just added)
  cleanFp: null, // the booking and options when last read or made: leaving asks if they differ
  madeFp: null, // the booking and options of the copy on screen: the copy is out of date if they differ
  result: null, // the copy just made, or opened from the history
  source: null, // the supplier file, shown beside the form: { kind: pdf | image | text, name, url, text }
  panel: 'copy', // what the right side shows: the customer copy, or the supplier file ('source')
  keyWorks: null, // the result of the last "Check connection" (null = not checked here)
  view: null,
  users: [],
  history: { items: [], cursor: null, loaded: false, records: false, q: '' },
};

class AppError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

// ---------------------------------------------------------------- html helpers

class Html {
  constructor(text) {
    this.text = text;
  }
  toString() {
    return this.text;
  }
}
const raw = (text) => new Html(text);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function part(v) {
  if (v instanceof Html) return v.text;
  if (Array.isArray(v)) return v.map(part).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}
/** Template tag: values are escaped unless they are Html (from h`` or raw()). */
const h = (strings, ...values) => raw(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i]) : ''), ''));
const put = (el, html) => {
  el.innerHTML = part(html);
};

// ---------------------------------------------------------------- formatting

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const TYPE_TEXT = { AIR_ONEWAY: 'One-way flight', AIR_RETURN: 'Return flight', AIR_MULTICITY: 'Multi-city flight', HOTEL: 'Hotel stay', PACKAGE: 'Package (flight + hotel)' };
const PAX_TYPE = { ADT: 'Adult', CHD: 'Child', INF: 'Infant' };
const READER_TEXT = { claude: 'Claude', 'built-in': 'the built-in reader' };
// How the booking data of a copy in the history was first obtained.
const SOURCE_TEXT = { claude: 'read by Claude', 'built-in': 'read by the built-in reader', manual: 'typed in from the supplier file', job: 'opened from a job file', history: 'made again from an earlier copy' };

const blank = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const list = (v) => (blank(v) ? [] : Array.isArray(v) ? v : [v]).filter((x) => !blank(x));
const dash = (v) => (blank(v) ? '—' : v);
const two = (n) => String(n).padStart(2, '0');

function dateParts(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(String(iso ?? ''));
  if (!m) return null;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return { y: +m[1], mo: +m[2], d: +m[3], utc, day: DAYS[new Date(utc).getUTCDay()], time: m[4] ? `${m[4]}:${m[5]}` : null };
}
function fmtDate(iso, withDay = false) {
  const p = dateParts(iso);
  if (!p) return dash(iso);
  return `${withDay ? `${p.day}, ` : ''}${two(p.d)} ${MONTHS[p.mo - 1]} ${p.y}`;
}
const fmtTime = (iso) => dateParts(iso)?.time ?? '—';
function fmtDateTime(iso) {
  const p = dateParts(iso);
  return p ? `${fmtDate(iso)}${p.time ? `, ${p.time}` : ''}` : dash(iso);
}
/** A moment (ISO, UTC) in this computer's time: 15 Dec 2026, 14:05. */
function fmtStamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${two(d.getDate())} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}
function minutesBetween(a, b) {
  const pa = dateParts(a);
  const pb = dateParts(b);
  if (!pa?.time || !pb?.time) return null;
  const t = (p) => p.utc / 60000 + Number(p.time.slice(0, 2)) * 60 + Number(p.time.slice(3));
  return t(pb) - t(pa);
}
const dayShift = (a, b) => {
  const pa = dateParts(a);
  const pb = dateParts(b);
  return pa && pb ? Math.round((pb.utc - pa.utc) / 86400000) : 0;
};
const hm = (mins) => `${Math.floor(mins / 60)}h ${two(mins % 60)}m`;
const parseAmount = (v) => {
  const s = String(v ?? '').replace(/[,\s₹]/g, '');
  return s === '' ? null : Number(s);
};
function money(amount, currency = 'INR') {
  if (blank(amount)) return '—';
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  const text = n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cur = String(currency ?? 'INR').trim();
  return ['INR', '₹', 'RS', 'RS.'].includes(cur.toUpperCase()) ? `₹${text}` : `${cur} ${text}`;
}
const personName = (p) => {
  const last = blank(p?.last) ? null : String(p.last).toUpperCase();
  const rest = [p?.first, p?.title].filter((x) => !blank(x)).join(' ');
  return [last, rest].filter(Boolean).join(' / ') || '—';
};

// ---------------------------------------------------------------- server calls

const HTTP_TEXT = {
  413: 'The file is too large for the website (4 MB at most).',
  502: 'The server had a problem. Try again in a moment.',
  504: 'The server took too long to answer. Try again.',
};

async function api(path, body, { method = 'POST', raw: rawBody, headers } = {}) {
  const init = { method, headers: WEB ? { 'X-Requested-With': 'bnt' } : { 'X-Token': TOKEN }, cache: 'no-store', credentials: 'same-origin' };
  if (method !== 'GET') {
    Object.assign(init.headers, headers ?? { 'Content-Type': 'application/json' });
    init.body = rawBody ?? JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    offline(true);
    throw new AppError(WEB ? 'The website could not be reached. Check the internet connection and try again.' : 'The Customer Copy program is not running. Close this window and open it again from the desktop shortcut.');
  }
  if (WEB) offline(false);
  let data = null;
  try {
    data = await res.json();
  } catch {
    // not JSON (for example a timeout page)
  }
  if (WEB && res.status === 401 && data?.login) {
    signedOut(state.status ? 'You were signed out. Please sign in again.' : null);
    throw new AppError(data.error, { handled: true });
  }
  if (WEB && res.status === 403 && data?.mustChange) {
    openPassword(true);
    throw new AppError(data.error, { handled: true });
  }
  if (!res.ok) throw new AppError(data?.error ?? HTTP_TEXT[res.status] ?? `Something went wrong (error ${res.status}).`, data ?? {});
  return data;
}
const get = (path) => api(path, null, { method: 'GET' });

function offline(on) {
  const bar = $('#offline');
  bar.textContent = WEB
    ? 'No connection to the website. Check the internet connection.'
    : 'The Customer Copy program has stopped. Close this window and open it again from the desktop shortcut.';
  bar.hidden = !on;
}

/** The PC window: the server stops when no window has pinged it for two minutes. */
function startPing() {
  let missed = 0;
  setInterval(async () => {
    try {
      const r = await fetch('/api/ping', { method: 'POST', headers: { 'X-Token': TOKEN } });
      if (!r.ok) throw new Error(String(r.status));
      missed = 0;
      offline(false);
    } catch {
      missed += 1;
      if (missed >= 2) offline(true);
    }
  }, 15000);
}

// ---------------------------------------------------------------- small ui pieces

const ICON = {
  warn: raw('<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>'),
  bad: raw('<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>'),
  ok: raw('<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/></svg>'),
  info: raw('<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>'),
};
const alertBox = (tone, body, action = null) => h`<div class="alert ${tone}">${ICON[tone]}<div class="txt">${body}</div>${action ? h`<div class="act">${action}</div>` : ''}</div>`;
const card = (title, body, { flush = false } = {}) => h`<section class="card"><h3>${title}</h3><div class="${flush ? 'flush' : 'body'}">${body}</div></section>`;
const kvGrid = (pairs) => h`<div class="kv">${pairs.map(([k, v]) => h`<div><small>${k}</small><span>${v}</span></div>`)}</div>`;
function statusBadge(status) {
  if (blank(status)) return h`<span class="badge warn">—</span>`;
  const s = String(status).toUpperCase();
  const tone = s === 'CONFIRMED' ? 'ok' : /CANCEL/.test(s) ? 'bad' : 'warn';
  return h`<span class="badge ${tone}">${s}</span>`;
}
const settingsButton = (label) => (isAdmin() ? h`<button class="btn ghost small" type="button" data-open-settings>${label}</button>` : null);

const VIEWS = { login: 'loginView', start: 'startView', work: 'workView', history: 'historyView' };

/** view: 'login', 'start' (choose the supplier file), 'work' (one booking and its copy) or 'history'. */
function show(view) {
  state.view = view;
  document.body.dataset.view = view;
  for (const [k, id] of Object.entries(VIEWS)) $(`#${id}`).hidden = k !== view;
  $('#newCopyBtn').classList.toggle('current', view === 'start');
  $('#historyBtn').classList.toggle('current', view === 'history');
  $('#banners').hidden = view === 'login';
  window.scrollTo(0, 0);
}

let slowTimer = null;
function busy(text, slowText = null) {
  $('#overlayText').textContent = text;
  $('#overlay').hidden = false;
  clearTimeout(slowTimer);
  if (slowText) slowTimer = setTimeout(() => ($('#overlayText').textContent = slowText), 3500);
}
function idle() {
  clearTimeout(slowTimer);
  $('#overlay').hidden = true;
}

let toastTimer = null;
function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3400);
}

// ---------------------------------------------------------------- status, banners, settings

const isAdmin = () => !WEB || state.status?.user?.role === 'admin';

async function loadStatus() {
  state.status = WEB ? await get('/api/status') : await api('/api/status');
  applyStatus();
}

/** After every status: who is signed in (web), what they may see, and the banners. */
function applyStatus() {
  const user = state.status?.user ?? null;
  document.body.classList.toggle('is-signed-in', !WEB || Boolean(user));
  document.body.classList.toggle('is-admin', isAdmin());
  if (user) {
    $('#userName').textContent = user.name || user.username;
    $('#userWho').textContent = `Signed in as ${user.username} · ${user.role === 'admin' ? 'Admin' : 'Staff'}`;
    if (!madeBy()) $('#madeBy').value = user.name || '';
  }
  renderStatus();
}

// ---------------------------------------------------------------- web: "Made by"

// The name of the person making copies, kept in this browser. It goes into the History with each
// copy and never onto the copy itself (api/render.mjs keeps it out of the print options).
const MADE_BY_KEY = 'bnt.madeBy';
const madeBy = () => $('#madeBy').value.replace(/\s+/g, ' ').trim();
function loadMadeBy() {
  try {
    $('#madeBy').value = localStorage.getItem(MADE_BY_KEY) ?? '';
  } catch {
    // storage switched off: the name is typed each time
  }
}
function saveMadeBy() {
  try {
    if (madeBy()) localStorage.setItem(MADE_BY_KEY, madeBy());
    else localStorage.removeItem(MADE_BY_KEY);
  } catch {
    // storage switched off
  }
}

function renderStatus() {
  const s = state.status;
  const gaps = s.company.gaps.map((g) => g.label);
  put($('#banners'), s.sample
    ? alertBox('warn', isAdmin()
      ? h`<b>Copies are marked SAMPLE</b> until the company details are filled in: ${gaps.join(', ')}.`
      : h`<b>Copies are marked SAMPLE</b> until an admin fills in the company details: ${gaps.join(', ')}.`, settingsButton('Fill in details'))
    : '');
  const c = s.claude;
  let reader;
  if (c.connected && state.keyWorks === false) reader = h`<span class="dot" aria-hidden="true"></span><div><b>Claude · key not working</b><span>The last check failed. ${isAdmin() ? h`<button class="linkish" type="button" data-open-settings>Check it in Settings</button>` : 'Tell an admin.'}</span></div>`;
  else if (c.connected) reader = h`<span class="dot on" aria-hidden="true"></span><div><b>Claude · connected</b><span>Any other PDF, Word file, scan or photo: tickets and hotel vouchers from any supplier. About ₹10–25 a file.</span></div>`;
  else reader = h`<span class="dot on" aria-hidden="true"></span><div><b>Any other file · free</b><span>Any other PDF, Word file or photo opens beside an empty booking form: type the booking in while you look at it.</span></div>`;
  put($('#claudeReader'), reader);
  if (!$('input[name="logo"]')) renderLogos();
}

function renderLogos(selected = null) {
  const c = state.status.company;
  const pick = c.logos.some((l) => l.key === selected) ? selected : c.defaultLogo;
  put($('#logos'), c.logos.map((l) => h`<label class="logo-opt"><input type="radio" name="logo" value="${l.key}"${l.key === pick ? raw(' checked') : ''}><span class="img"><img src="${l.url}" alt=""></span><span class="logo-name">${l.label ?? l.key}</span></label>`));
}

function openSettings() {
  if (!state.status || !isAdmin()) return;
  $('#userMenu').open = false;
  const d = state.status.company.details;
  const gaps = new Set(state.status.company.gaps.map((g) => g.field));
  for (const el of $$('#companyForm [name]')) {
    el.value = d[el.name] ?? '';
    el.closest('.field').classList.toggle('gap', gaps.has(el.name));
  }
  $('#companyMsg').textContent = '';
  $('#companyMsg').className = 'msg';
  $('#apiKey').value = '';
  renderClaudeState();
  $('#settings').showModal();
}

/** Shows the result of a connection check, or the saved state; a real check result also updates the start screen. */
function showCheck(check) {
  state.keyWorks = check.ok;
  renderStatus();
  renderClaudeState(check);
}

function renderClaudeState(check = null) {
  const c = state.status.claude;
  const how = WEB
    ? { key: 'An API key is saved on the server, encrypted.', environment: 'Using the API key set on the server (ANTHROPIC_API_KEY).' }[c.source]
    : {
        key: 'An API key is saved on this PC.',
        environment: 'Using the API key set on this PC (ANTHROPIC_API_KEY).',
        'sign-in': 'Using the Claude sign-in on this PC (ant auth login).',
      }[c.source];
  let box;
  if (check) box = alertBox(check.ok === true ? 'ok' : check.ok === false ? 'bad' : 'info', check.message);
  else if (c.connected) box = alertBox('info', h`${how} <button class="linkish" type="button" id="checkInline">Check that it works</button>`);
  else box = alertBox('info', 'Not connected, and not needed: the built-in reader reads the PDFs it knows, and any other file opens beside an empty booking form to type in. With an API key, Claude would read those other files too (paid per file).');
  put($('#claudeState'), box);
  $('#removeKey').hidden = c.source !== 'key';
  $('#checkKey').hidden = !c.connected;
  $('#checkInline')?.addEventListener('click', checkKey);
}

async function saveCompany() {
  const body = Object.fromEntries($$('#companyForm [name]').map((el) => [el.name, el.value]));
  const msg = $('#companyMsg');
  try {
    state.status = await api('/api/company', body);
    applyStatus();
    const gaps = state.status.company.gaps;
    for (const el of $$('#companyForm [name]')) el.closest('.field').classList.toggle('gap', gaps.some((g) => g.field === el.name));
    msg.className = 'msg ok';
    msg.textContent = gaps.length ? `Saved. Still missing: ${gaps.map((g) => g.label).join(', ')}.` : 'Saved. Copies are no longer marked SAMPLE.';
    updateMake();
  } catch (e) {
    if (e.handled) return;
    msg.className = 'msg bad';
    msg.textContent = e.message;
  }
}

const keyCheckPath = () => (WEB ? '/api/key-check' : '/api/key/check');

async function saveKey() {
  const key = $('#apiKey').value.trim();
  if (!key) {
    renderClaudeState({ ok: false, message: 'Paste the API key into the box first.' });
    return;
  }
  $('#saveKey').disabled = true;
  try {
    state.status = await api('/api/key', { key });
    state.keyWorks = null;
    $('#apiKey').value = '';
    applyStatus();
    renderClaudeState({ ok: null, message: 'Key saved. Checking it…' });
    showCheck(await api(keyCheckPath()));
  } catch (e) {
    if (!e.handled) renderClaudeState({ ok: false, message: e.message });
  } finally {
    $('#saveKey').disabled = false;
  }
}

async function checkKey() {
  $('#checkKey').disabled = true;
  try {
    showCheck(await api(keyCheckPath()));
  } catch (e) {
    if (!e.handled) renderClaudeState({ ok: false, message: e.message });
  } finally {
    $('#checkKey').disabled = false;
  }
}

async function removeKey() {
  try {
    state.status = await api('/api/key', { key: '' });
    state.keyWorks = null;
    applyStatus();
    const still = state.status.claude.connected;
    renderClaudeState({ ok: true, message: still ? `Key removed. Claude is still reachable through ${WEB ? 'the server’s ANTHROPIC_API_KEY' : 'this PC’s own sign-in'}.` : 'Key removed. Only the PDFs the built-in reader knows can be read now.' });
  } catch (e) {
    if (!e.handled) renderClaudeState({ ok: false, message: e.message });
  }
}

// ---------------------------------------------------------------- web: the admins' sign-in

/** The sign-in screen: only for the History and Settings, so it opens from the Admin button. */
function showLogin(message = null) {
  $('#userMenu').open = false;
  show('login');
  put($('#loginError'), message ? alertBox('info', message) : '');
  $('#loginUser').focus();
}

/** Back from the sign-in screen to the booking on screen, or to a new copy. */
const backToWork = () => (state.doc ? show('work') : startNew());

async function login(e) {
  e.preventDefault();
  put($('#loginError'), '');
  const username = $('#loginUser').value.trim().toLowerCase();
  const password = $('#loginPass').value;
  if (!username || !password) return;
  $('#loginBtn').disabled = true;
  try {
    state.status = await api('/api/login', { username, password });
    $('#loginPass').value = '';
    applyStatus();
    if (state.status.user.mustChange) {
      backToWork();
      openPassword(true, password);
    } else openHistory();
  } catch (err) {
    put($('#loginError'), alertBox('bad', err.message));
  } finally {
    $('#loginBtn').disabled = false;
  }
}

async function signOut() {
  $('#userMenu').open = false;
  if (!okToLeave('What you changed on this screen is not in a copy yet. Sign out anyway?')) return;
  try {
    await api('/api/logout', {});
  } catch {
    // signed out on this page either way
  }
  signedOut(null);
}

/**
 * Signed out: forget the account's History and the booking on screen (it may have come from the
 * History), and go on without a sign-in. message: the session ended on its own, so the sign-in
 * screen shows it.
 */
function signedOut(message) {
  forcedPassword = false;
  for (const d of $$('dialog[open]')) d.close();
  $('#userMenu').open = false;
  if (state.status) state.status.user = null;
  state.users = [];
  state.history = { items: [], cursor: null, loaded: false };
  state.keyWorks = null;
  put($('#historyTable'), '');
  if (state.status) applyStatus();
  startNew();
  if (message) showLogin(message);
}

let forcedPassword = false;

/** forced: the first sign-in with a temporary password, which must be replaced before anything else. */
function openPassword(forced = false, current = '') {
  $('#userMenu').open = false;
  forcedPassword = forced;
  $('#passwordTitle').textContent = forced ? 'Choose your own password' : 'Change my password';
  $('#passwordHint').textContent = forced
    ? 'You signed in with a temporary password. Choose your own to go on: at least 10 characters. A few words you will remember work well.'
    : 'At least 10 characters. A few words you will remember work well.';
  $('#passwordClose').hidden = forced;
  $('#passwordUser').value = state.status?.user?.username ?? '';
  $('#pwCurrent').value = current;
  $('#pwCurrent').closest('.field').hidden = Boolean(forced && current);
  $('#pwNext').value = '';
  $('#pwAgain').value = '';
  $('#passwordError').textContent = '';
  const dlg = $('#passwordDlg');
  if (!dlg.open) dlg.showModal();
  (current ? $('#pwNext') : $('#pwCurrent')).focus();
}

async function savePassword(e) {
  e.preventDefault();
  const current = $('#pwCurrent').value;
  const next = $('#pwNext').value;
  const err = $('#passwordError');
  err.textContent = '';
  if (!current) err.textContent = 'Type your current password.';
  else if (next.length < 10) err.textContent = 'Use at least 10 characters.';
  else if (next !== $('#pwAgain').value) err.textContent = 'The two new passwords are not the same.';
  if (err.textContent) return;
  $('#passwordSave').disabled = true;
  try {
    state.status = await api('/api/password', { current, next });
    applyStatus();
    forcedPassword = false;
    $('#passwordDlg').close();
    toast('Password changed. Sign-ins on other devices have ended.');
  } catch (x) {
    if (!x.handled) err.textContent = x.message;
  } finally {
    $('#passwordSave').disabled = false;
  }
}

// ---------------------------------------------------------------- web: people and sign-ins

async function openAccounts() {
  $('#userMenu').open = false;
  put($('#accountsMsg'), '');
  put($('#accountsTable'), h`<p class="empty">Loading…</p>`);
  $('#accounts').showModal();
  await loadAccounts();
}

async function loadAccounts() {
  try {
    state.users = (await get('/api/users')).users;
    renderAccounts();
  } catch (e) {
    if (!e.handled) put($('#accountsMsg'), alertBox('bad', e.message));
  }
}

function accountState(u) {
  if (!u.active) return h`<span class="badge bad">Switched off</span>`;
  if (u.locked) return h`<span class="badge warn">Locked: wrong passwords</span>`;
  if (u.mustChange) return h`<span class="badge warn">Temporary password</span>`;
  return h`<span class="badge ok">Active</span>`;
}

function renderAccounts() {
  const me = state.status.user.username;
  const rows = state.users.map((u) => {
    const self = u.username === me;
    const role = h`<select class="role-pick" data-role="${u.username}" aria-label="Role of ${u.username}"${self ? raw(' disabled title="You cannot change your own role"') : ''}>
        <option value="staff"${u.role === 'staff' ? raw(' selected') : ''}>Staff</option>
        <option value="admin"${u.role === 'admin' ? raw(' selected') : ''}>Admin</option>
      </select>`;
    const btn = (act, label, extra = '') => h`<button class="btn ghost small${extra}" type="button" data-act="${act}" data-user="${u.username}">${label}</button>`;
    return h`<tr>
      <td><b>${u.name}</b><div class="sub mono">${u.username}${self ? ' · you' : ''}</div></td>
      <td>${role}</td>
      <td>${accountState(u)}</td>
      <td class="num actions">
        ${btn('rename', 'Rename')}
        ${btn('reset', 'New password')}
        ${self ? '' : u.active ? btn('disable', 'Switch off') : btn('enable', 'Switch on')}
        ${self ? '' : btn('delete', 'Delete', ' danger')}
      </td>
    </tr>`;
  });
  put($('#accountsTable'), h`<div class="card"><table><thead><tr><th>Person</th><th>Role</th><th>State</th><th class="num">Actions</th></tr></thead><tbody>${rows}</tbody></table></div>`);
}

const CONFIRM = {
  reset: (u) => `Give ${u} a new temporary password? Their current password stops working at once.`,
  disable: (u) => `Switch off ${u}? They are signed out at once and cannot sign in until switched on again.`,
  delete: (u) => `Delete the account ${u}? The copies they made stay in the history.`,
};
const DONE = {
  disable: (u) => `${u.name} is switched off and signed out.`,
  enable: (u) => `${u.name} can sign in again.`,
  role: (u) => `${u.name} is now ${u.role === 'admin' ? 'an admin' : 'staff'}.`,
  rename: (u) => `Renamed to ${u.name}.`,
};

/** Returns true when the action went through. */
async function accountAction(action, username, extra = {}) {
  if (CONFIRM[action] && !window.confirm(CONFIRM[action](username))) return false;
  try {
    const r = await api('/api/account', { action, username, ...extra });
    if (r.password) showTempPassword(r.user, r.password, action === 'create');
    else if (r.deleted) put($('#accountsMsg'), alertBox('ok', `The account ${r.deleted} is deleted.`));
    else put($('#accountsMsg'), alertBox('ok', DONE[action]?.(r.user) ?? 'Saved.'));
    await loadAccounts();
    return true;
  } catch (e) {
    if (!e.handled) put($('#accountsMsg'), alertBox('bad', e.message));
    await loadAccounts();
    return false;
  }
}

function showTempPassword(user, password, created) {
  const text = `Username: ${user.username}\nTemporary password: ${password}`;
  put($('#accountsMsg'), alertBox('ok', h`<b>${created ? `Account made for ${user.name}.` : `New temporary password for ${user.name}.`}</b> Give them these details. The password is shown only now; they choose their own when they sign in.
    <div class="pw-box"><span>Username <b class="mono">${user.username}</b></span><span>Temporary password <b class="mono">${password}</b></span></div>`,
  h`<button class="btn ghost small" type="button" data-copy="${text}">Copy</button>`));
}

async function addAccount(e) {
  e.preventDefault();
  const username = $('#newUser').value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9.-]{1,31}$/.test(username)) {
    put($('#accountsMsg'), alertBox('bad', 'Usernames are 2–32 lowercase letters, digits, dots or hyphens, starting with a letter or digit.'));
    return;
  }
  const ok = await accountAction('create', username, { name: $('#newName').value.trim(), role: $('#newRole').value });
  if (ok) {
    $('#addForm').reset();
    $('#accountsMsg').scrollIntoView({ block: 'nearest' });
  }
}

function onAccountsClick(e) {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const username = b.dataset.user;
  if (b.dataset.act === 'rename') {
    const current = state.users.find((u) => u.username === username)?.name ?? '';
    const name = window.prompt(`New name for ${username}:`, current);
    if (name !== null && name.trim() && name.trim() !== current) accountAction('rename', username, { name: name.trim() });
    return;
  }
  accountAction(b.dataset.act, username);
}

async function copyText(e) {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try {
    await navigator.clipboard.writeText(b.dataset.copy);
    toast('Copied.');
  } catch {
    toast('Could not copy: select the text and copy it yourself.');
  }
}

// ---------------------------------------------------------------- step 1: reading the file

const UPLOAD_EXT = ['pdf', 'docx', 'png', 'jpg', 'jpeg', 'webp'];

async function readFile(file) {
  if (!file) return;
  put($('#readError'), '');
  const ext = file.name.split('.').pop().toLowerCase();
  if (ext === 'json') {
    await openJobFile(file);
    $('#file').value = '';
    return;
  }
  if (!UPLOAD_EXT.includes(ext)) {
    put($('#readError'), alertBox('bad', ext === 'doc'
      ? 'Old Word files (.doc) cannot be read. Open it in Word and save it as .docx or PDF.'
      : 'Choose a PDF, a Word file (.docx), a photo of the ticket (JPG or PNG), or a job file (.json).'));
    $('#file').value = '';
    return;
  }
  const claude = state.status?.claude.connected;
  if (ext === 'pdf') busy(`Reading ${file.name}…`, claude && !WEB ? 'Claude is reading the file. This usually takes under a minute.' : null);
  else if (claude) busy(`Claude is reading the ${ext === 'docx' ? 'Word file' : 'photo'}. This usually takes under a minute.`);
  else busy(`Opening ${file.name}…`);
  try {
    const data = WEB
      ? await readOnline(file, ext)
      : await api('/api/read', null, { raw: file, headers: { 'X-Filename': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' } });
    setSource(file, ext, data.text);
    loaded(data);
  } catch (e) {
    if (!e.handled) put($('#readError'), alertBox('bad', e.message, e.needsClaude ? settingsButton('Open Settings') : null));
  } finally {
    idle();
    $('#file').value = '';
  }
}

const notTicket = (job) => String(job?.type ?? '').toUpperCase() === 'OTHER';
const otherError = (job) => new AppError(`This does not look like a flight ticket or a hotel voucher (${job._report?.detected_type ?? 'unknown document'}).`);

/** The website: the built-in reader (api/pdf.py) first for PDFs, then Claude; then the checks. */
async function readOnline(file, ext) {
  let text = '';
  let builtinReason = null;
  let result = null;
  let upload = file;
  if (ext === 'pdf') {
    if (file.size > WEB_MAX_UPLOAD) throw new AppError('This PDF is larger than the website can take (4 MB). Use the Customer Copy window on the PC, or send the file to Claude Code.');
    const r = await api('/api/pdf', null, { raw: file, headers: { 'Content-Type': 'application/pdf' } });
    text = r.text ?? '';
    if (r.builtin?.ok) result = { reader: 'built-in', layout: r.builtin.layout ?? null, job: r.builtin.job, unused: r.builtin.unused ?? [] };
    else builtinReason = r.builtin?.reason ?? null;
  } else if (ext === 'docx') {
    if (file.size > WEB_MAX_UPLOAD) throw new AppError('This Word file is larger than the website can take (4 MB). Save it as PDF, or use the Customer Copy window on the PC.');
  } else if (file.size > WEB_MAX_UPLOAD) upload = await shrinkImage(file);
  if (!result && !state.status.claude.connected) {
    // No reader knows the file and Claude is not connected: it opens beside an empty booking.
    if (ext === 'docx') text = (await api('/api/docx', null, { raw: file, headers: { 'Content-Type': 'application/octet-stream' } })).text ?? '';
    result = { reader: 'manual', job: blankJob(), unused: [] };
  }
  if (!result) {
    busy(`Claude is reading the ${{ pdf: 'file', docx: 'Word file' }[ext] ?? 'photo'}. This usually takes under a minute.`);
    const r = await api('/api/read-claude', null, { raw: upload, headers: { 'X-Filename': encodeURIComponent(upload.name), 'Content-Type': 'application/octet-stream' } });
    result = { reader: 'claude', job: r.job, unused: [] };
    if (r.text) text = r.text; // a Word file's text, for the checks
  }
  if (notTicket(result.job)) throw otherError(result.job);
  const ck = await api('/api/check', { job: result.job, text });
  return { id: null, file: file.name, ...result, builtinReason, problems: ck.problems, check: ck.check, text, upload };
}

/** The booking of a file no reader knows, to type in by hand (the same as blankJob() in readers/check.mjs). */
function blankJob() {
  return {
    type: null,
    booking_date: null,
    issued: null,
    _report: { detected_type: 'Typed in by hand from the supplier file (no reader knows its layout)', removed: [], ocr_doubts: [], notes: [] },
    _firewall: [],
  };
}

/** The supplier file, kept in the browser to show beside the form (never sent anywhere else). */
function setSource(file, ext, text = '') {
  dropSource();
  const kind = ext === 'pdf' ? 'pdf' : ext === 'docx' ? 'text' : 'image';
  state.source = { kind, name: file.name, url: kind === 'text' ? null : URL.createObjectURL(file), text: text ?? '' };
}
function dropSource() {
  if (state.source?.url) URL.revokeObjectURL(state.source.url);
  state.source = null;
}

/** A photo too large to send: made smaller in the browser (at most 3000 px, JPEG). */
async function shrinkImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new AppError('This photo could not be opened. Save it as JPG or PNG and try again.');
  }
  const scale = Math.min(1, 3000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const quality of [0.92, 0.85, 0.75]) {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= WEB_MAX_UPLOAD) return new File([blob], `${file.name.replace(/\.[^.]+$/, '')}.jpg`, { type: 'image/jpeg' });
  }
  throw new AppError('This photo is too large for the website, even made smaller. Crop it to the ticket and try again.');
}

/** A job file (.json), as written for the command line: checked, then shown like a read file. */
async function openJobFile(file) {
  let job;
  try {
    if (file.size > 3 * 1024 * 1024) throw new Error('the file is too large');
    job = JSON.parse(await file.text());
  } catch (e) {
    put($('#readError'), alertBox('bad', `This is not a job file: ${e.message}.`));
    return;
  }
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    put($('#readError'), alertBox('bad', 'This is not a job file: it must hold one { … } object.'));
    return;
  }
  if (notTicket(job)) {
    put($('#readError'), alertBox('bad', otherError(job).message));
    return;
  }
  busy(`Opening ${file.name}…`);
  try {
    const ck = await api('/api/check', { job, text: '' });
    dropSource();
    loaded({ id: null, file: file.name, reader: 'job', job, unused: [], problems: ck.problems, check: ck.check }, { request: job.request });
  } catch (e) {
    if (!e.handled) put($('#readError'), alertBox('bad', e.message));
  } finally {
    idle();
  }
}

// ---------------------------------------------------------------- the workspace: one screen per booking
//
// Left: the checks, the copy options and every booking detail as a form. Right: the copy, once it
// is made. An edit changes state.job at once. Each field is compared with the booking as it was
// read (state.orig) and marked when it differs. After a change the job is checked again
// (/api/check): the problems that stop a copy, and every code and name against the supplier
// file's text.

const origOf = new WeakMap(); // each object of state.job -> the object it was copied from in state.orig
const itemKeys = new WeakMap(); // each object of state.job -> a stable key, to keep its box open
let itemCount = 0;
function keyOf(obj) {
  if (!itemKeys.has(obj)) itemKeys.set(obj, `k${(itemCount += 1)}`);
  return itemKeys.get(obj);
}

function cloneTracked(value) {
  if (Array.isArray(value)) {
    const a = value.map(cloneTracked);
    origOf.set(a, value);
    return a;
  }
  if (value && typeof value === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(value)) o[k] = cloneTracked(v);
    origOf.set(o, value);
    return o;
  }
  return value;
}

/** The job as the form edits it: hotels as a list, and every list of records a real list. */
function normalJob(job) {
  const j = structuredClone(job);
  const records = (v) => (v === undefined || v === null ? v : (Array.isArray(v) ? v : [v]).filter((x) => x && typeof x === 'object'));
  if (!Array.isArray(j.hotels) && j.hotel) {
    j.hotels = j.hotel;
    delete j.hotel;
  }
  if (j.hotels !== undefined) j.hotels = records(j.hotels);
  for (const ho of j.hotels ?? []) {
    if (ho.rooms !== undefined) ho.rooms = records(ho.rooms);
    for (const r of ho.rooms ?? []) if (r.guests !== undefined) r.guests = records(r.guests);
    if (ho.payment && typeof ho.payment === 'object' && ho.payment.pay_at_hotel !== undefined) ho.payment.pay_at_hotel = records(ho.payment.pay_at_hotel);
  }
  if (j.air && typeof j.air === 'object') {
    if (j.air.passengers !== undefined) j.air.passengers = records(j.air.passengers);
    if (j.air.journeys !== undefined) j.air.journeys = records(j.air.journeys);
    for (const jr of j.air.journeys ?? []) if (jr.segments !== undefined) jr.segments = records(jr.segments);
  }
  if (j.source_price && typeof j.source_price === 'object' && j.source_price.lines !== undefined) j.source_price.lines = records(j.source_price.lines);
  return j;
}

const getAt = (obj, path) => path.reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
function setAt(obj, path, value) {
  let o = obj;
  path.slice(0, -1).forEach((k, i) => {
    if (o[k] === null || typeof o[k] !== 'object') o[k] = typeof path[i + 1] === 'number' ? [] : {};
    o = o[k];
  });
  o[path[path.length - 1]] = value;
}
/** The value a field had when the booking was read (undefined when it was not there). */
function origAt(path) {
  let cur = state.job;
  let o = state.orig;
  for (const k of path.slice(0, -1)) {
    cur = cur?.[k];
    o = cur && typeof cur === 'object' && origOf.has(cur) ? origOf.get(cur) : o?.[k];
  }
  return o?.[path[path.length - 1]];
}
const isBlank = (v) => blank(v) || (Array.isArray(v) && !v.length);
function same(a, b) {
  if (isBlank(a) && isBlank(b)) return true;
  if (typeof a !== 'object' && typeof b !== 'object') return String(a) === String(b);
  return JSON.stringify(a) === JSON.stringify(b);
}
const normCode = (s) => String(s).replace(/\s+/g, '').toUpperCase();
const shownValue = (v) => (isBlank(v) ? 'nothing' : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'yes' : 'no') : `“${v}”`);

/** Everything the copy is made from: when it differs from the last copy, the copy is out of date. */
const fingerprint = () => (state.job ? JSON.stringify([state.job, options()]) : '');
const unsaved = () => state.view === 'work' && Boolean(state.doc) && fingerprint() !== state.cleanFp;
function okToLeave(message = 'What you changed on this screen is not in a copy yet. Leave anyway?') {
  return !unsaved() || window.confirm(message);
}

function loaded(data, { keepOptions = false, request = null, result = null } = {}) {
  clearTimeout(checkTimer);
  checkTimer = null;
  checkSeq += 1;
  state.doc = data;
  state.orig = normalJob(data.job);
  state.job = cloneTracked(state.orig);
  state.removed = 0;
  state.result = result;
  state.panel = !result && state.source ? 'source' : 'copy';
  if (!keepOptions) resetOptions();
  updateSourceOption();
  if (request) prefillOptions(request);
  put($('#reviewError'), '');
  put($('#makeError'), '');
  renderWork({ fresh: true });
  state.cleanFp = fingerprint();
  state.madeFp = result ? state.cleanFp : null;
  updateMake();
  show('work');
}

function resetOptions() {
  renderLogos();
  $('input[name="price"][value="HIDE"]').checked = true;
  $('input[name="gstMode"][value="included"]').checked = true;
  for (const id of ['amount', 'gst', 'customer', 'notes']) $(`#${id}`).value = '';
}

/** The options of a saved request (a job file's, or a copy's in the history) on the form. */
function prefillOptions(req) {
  if (!req || typeof req !== 'object') return;
  renderLogos(req.logo);
  const price = $(`input[name="price"][value="${['HIDE', 'SOURCE', 'CUSTOM'].includes(String(req.price ?? '').toUpperCase()) ? String(req.price).toUpperCase() : 'HIDE'}"]`);
  if (!price.disabled) price.checked = true;
  const c = req.custom ?? {};
  $('#amount').value = blank(c.amount) ? '' : String(c.amount);
  $('#gst').value = blank(c.gst) ? '' : String(c.gst);
  $(`input[name="gstMode"][value="${c.gst_mode === 'extra' ? 'extra' : 'included'}"]`).checked = true;
  $('#customer').value = typeof req.customer === 'string' ? req.customer : '';
  $('#notes').value = list(req.notes).join('\n');
  updateMake();
}

function resetWork() {
  clearTimeout(checkTimer);
  checkTimer = null;
  checkSeq += 1;
  Object.assign(state, { doc: null, job: null, orig: null, result: null, removed: 0, changes: 0, cleanFp: null, madeFp: null, panel: 'copy' });
  dropSource();
  state.openNext.clear();
  put($('#readError'), '');
  put($('#pages'), '');
  put($('#editForm'), '');
  put($('#kindPick'), '');
}

function startNew() {
  resetWork();
  show('start');
}

function renderWork({ fresh = false } = {}) {
  const d = state.doc;
  let sub;
  if (d.reader === 'job') sub = h`Opened from the job file <b>${d.file}</b>. Compare it with the supplier's file before you make the copy.`;
  else if (d.reader === 'history') sub = h`The booking of a copy in the History${d.file ? h`, first read from <b>${d.file}</b>` : ''}. Change anything, then make the copy again.`;
  else if (d.reader === 'manual') sub = h`<b>${d.file}</b> is on the right. Type the booking in from it: no reader knows this file, so nothing was filled in for you.`;
  else sub = h`Read from <b>${d.file}</b> by ${READER_TEXT[d.reader] ?? d.reader}${d.layout ? ` (${d.layout})` : ''}. Compare it with the supplier's file before you make the copy.`;
  put($('#reviewSub'), sub);
  $('#againClaude').hidden = !state.status?.claude.connected || !['built-in', 'manual'].includes(d.reader) || (WEB && !d.upload);
  renderChecks();
  renderForm({ fresh });
  renderCopy();
}

function renderChecks() {
  put($('#workChecks'), checksCard());
}

function checksCard() {
  const d = state.doc;
  const job = state.job;
  const rows = [];
  // Typed in by hand, before the kind of booking is chosen: the chooser below says what to do.
  const choosing = d.reader === 'manual' && blank(job.type);
  for (const p of choosing ? [] : d.problems ?? []) rows.push(['bad', p]);
  const statuses = new Set([job.air?.status, ...list(job.hotels).map((x) => x.status)].filter((x) => !blank(x)).map((x) => String(x).toUpperCase()));
  for (const s of statuses) if (s !== 'CONFIRMED') rows.push(['warn', `The status is ${s}: the copy will carry a NOT CONFIRMED watermark.`]);
  const unstated = [...(job.air && blank(job.air.status) ? ['flights'] : []), ...list(job.hotels).filter((x) => blank(x.status)).map((x) => x.name ?? 'a hotel')];
  if (unstated.length) rows.push(['warn', `No status for ${unstated.join(', ')}: the copy will carry a NOT CONFIRMED watermark. Set Status to CONFIRMED if the booking is confirmed.`]);
  const ck = d.check ?? { scanned: true, checked: 0, missing: [] };
  if (d.reader === 'manual') {
    const why = /^It looks like/.test(d.builtinReason ?? '') ? `${d.builtinReason} ` : '';
    const looked = d.check?.scanned ? '' : " Every code and name you type is looked for in the file's text, and marked if it is not there.";
    rows.push(['info', `${why}Type the booking in from the supplier file on the right.${looked}`]);
  }
  if (d.reader === 'job') rows.push(['warn', 'Opened from a job file: there is no supplier file to compare with. Check every code, name and date against the supplier\'s file yourself.']);
  else if (d.reader === 'history') {
    const m = d.made ?? {};
    const how = SOURCE_TEXT[m.source?.reader];
    rows.push(['info', `From a copy made by ${m.byName ?? 'someone'}, ${fmtStamp(m.at)}${how ? `, ${how}` : ''}. The supplier file is not kept online, so the codes cannot be compared with it again.`]);
  } else if (ck.scanned) rows.push(['warn', 'This file has no text to compare against (a scan or a photo). Check every code, name and date against the original yourself.']);
  else if (ck.missing.length) rows.push(['warn', h`Not found in the supplier file's text: <b>${ck.missing.map((m) => `${m.label} ${m.value}`).join(', ')}</b>. Check against the original.`]);
  else if (ck.checked) rows.push(['ok', `All ${ck.checked} codes and names were found in the supplier file, exactly as they are now.`]);
  for (const x of list(job._report?.ocr_doubts)) rows.push(['warn', `Unsure reading: ${x}`]);
  if (d.unused?.length) {
    rows.push(['warn', h`The reader did not use ${d.unused.length} line${d.unused.length > 1 ? 's' : ''} of the supplier file. Check nothing important is missing.<details><summary>Show the lines</summary><ul class="list">${d.unused.map((u) => h`<li>${u}</li>`)}</ul></details>`]);
  }
  for (const x of list(job._report?.notes)) rows.push(['info', x]);
  const mark = { ok: '✓', warn: '!', bad: '×', info: 'i' };
  return card('Before you make the copy', h`<ul class="checks">${rows.map(([tone, text]) => h`<li class="${tone}"><span class="ico" aria-hidden="true">${mark[tone]}</span><div class="txt">${text}</div></li>`)}</ul>`, { flush: true });
}

// ---------------------------------------------------------------- the booking form

const PAX_OPTIONS = Object.entries(PAX_TYPE);
const PAY_OPTIONS = [['PREPAID', 'Prepaid'], ['PAY_AT_HOTEL', 'Pay at hotel']];
let fieldCount = 0;

/**
 * One field of the form, bound to a path in the job. kind: text | int | num | date | dt (a date and
 * a 24-hour time) | lines (one per line) | tickets (one, or several separated by commas) | csv |
 * select | bool | check. o: { w: columns out of 12, options, req, list (a datalist), mono, ph, bare
 * (no label above: for the small tables), yes/no (words for a value that is true or false) }.
 */
function field(label, path, kind = 'text', o = {}) {
  const id = `f${(fieldCount += 1)}`;
  const v = getAt(state.job, path);
  const aria = o.bare ? raw(` aria-label="${esc(label)}"`) : '';
  let input;
  let was = '';
  if (kind === 'lines') {
    input = h`<textarea id="${id}" rows="${Math.max(2, Math.min(8, list(v).length + 1))}"${aria}>${list(v).join('\n')}</textarea>`;
  } else if (kind === 'select' || kind === 'bool') {
    const opts = kind === 'bool' ? [['yes', 'Yes'], ['no', 'No']] : o.options;
    const cur = kind === 'bool' ? (v === true ? 'yes' : v === false ? 'no' : '') : blank(v) ? '' : String(v);
    const all = cur && !opts.some(([k]) => k === cur) ? [...opts, [cur, cur]] : opts;
    input = h`<select id="${id}"${aria}><option value="">—</option>${all.map(([k, t]) => h`<option value="${k}"${k === cur ? raw(' selected') : ''}>${t}</option>`)}</select>`;
  } else if (kind === 'check') {
    input = h`<input id="${id}" type="checkbox"${v ? raw(' checked') : ''}${aria}>`;
  } else if (kind === 'date') {
    const ok = blank(v) || /^\d{4}-\d{2}-\d{2}$/.test(String(v));
    if (!ok) was = `Read as “${v}”. Choose the date.`;
    input = h`<input id="${id}" type="date" value="${ok && !blank(v) ? v : ''}"${aria}>`;
  } else if (kind === 'dt') {
    const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?$/.exec(String(v ?? ''));
    if (!blank(v) && !m) was = `Read as “${v}”. Set the date and the time.`;
    input = h`<div class="dt"><input id="${id}" type="date" data-part="d" value="${m ? m[1] : ''}" aria-label="${label}: date"><input type="text" data-part="t" value="${m?.[2] ?? ''}" placeholder="HH:MM" inputmode="numeric" maxlength="8" autocomplete="off" aria-label="${label}: time, 24-hour"></div>`;
  } else {
    let text = '';
    if (kind === 'tickets' || kind === 'csv') text = list(v).join(', ');
    else if (typeof v === 'boolean' && o.yes) text = v ? o.yes : o.no;
    else if (!blank(v)) text = String(v);
    const extra = [o.list ? ` list="${o.list}"` : '', o.ph ? ` placeholder="${esc(o.ph)}"` : '', kind === 'int' || kind === 'num' ? ' inputmode="decimal"' : ''].join('');
    input = h`<input id="${id}" type="text" value="${text}" autocomplete="off" spellcheck="false"${raw(extra)}${aria}>`;
  }
  const cls = `f w${o.w ?? 6}${o.mono ? ' code' : ''}${kind === 'check' ? ' chk' : ''}`;
  const attrs = h`class="${cls}" data-path="${JSON.stringify(path)}" data-kind="${kind}"${o.req ? raw(' data-req') : ''}`;
  if (o.bare) return h`<div ${attrs}>${input}<small class="fn"></small></div>`;
  return h`<div ${attrs}>
    <div class="fl"><label for="${id}">${label}</label><button class="rv" type="button" tabindex="-1">Undo</button></div>
    ${input}${was ? h`<small class="fw">${was}</small>` : ''}<small class="fn"></small>
  </div>`;
}

/** 24-hour HH:MM from what was typed: "9:05" → "09:05", "2:00 PM" → "14:00"; anything else as typed. */
function time24(text) {
  const t = text.trim();
  const m = /^(\d{1,2})[:.](\d{2})\s*([AaPp])?\.?\s*[Mm]?\.?$/.exec(t);
  if (!m) return t;
  let hh = Number(m[1]);
  if (m[3]) {
    const pm = /p/i.test(m[3]);
    if (hh < 1 || hh > 12) return t;
    if (hh === 12) hh = pm ? 12 : 0;
    else if (pm) hh += 12;
  }
  return hh < 24 && Number(m[2]) < 60 ? `${two(hh)}:${m[2]}` : t;
}

/** The value a field holds now, in the job's own form. */
function readField(f) {
  const kind = f.dataset.kind;
  if (kind === 'dt') {
    const d = $('[data-part="d"]', f).value;
    const t = time24($('[data-part="t"]', f).value);
    if (!d) return null;
    return t ? `${d}T${t}` : d;
  }
  const el = $('input, select, textarea', f);
  const s = el.value.trim();
  switch (kind) {
    case 'int':
    case 'num': {
      const c = s.replace(/[,\s₹]/g, '');
      if (!c) return null;
      const n = Number(c);
      return Number.isFinite(n) ? n : s;
    }
    case 'bool':
      return el.value === 'yes' ? true : el.value === 'no' ? false : null;
    case 'check':
      return el.checked ? true : null;
    case 'lines':
      return el.value.split('\n').map((x) => x.trim()).filter(Boolean);
    case 'tickets': {
      const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
      return parts.length > 1 ? parts : parts[0] ?? null;
    }
    case 'csv':
      return s.split(',').map((x) => x.trim()).filter(Boolean).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
    default:
      return s || null;
  }
}

const jsonAttr = (v) => JSON.stringify(v);

function sec(key, title, sum, body, { open = false, count = null } = {}) {
  return h`<details class="card sec" data-key="${key}"${open ? raw(' data-open') : ''}>
    <summary><span class="sec-t">${title}${count !== null ? h` <span class="n">${count}</span>` : ''}</span>${sum ? h`<span class="sec-s" data-sum="${sum[0]}" data-at="${jsonAttr(sum[1])}"></span>` : ''}</summary>
    <div class="sec-b">${body}</div>
  </details>`;
}

function item(obj, sumKind, path, body, removeLabel, { open = false } = {}) {
  return h`<details class="item" data-key="${keyOf(obj)}"${open ? raw(' data-open') : ''}>
    <summary><span class="item-s" data-sum="${sumKind}" data-at="${jsonAttr(path)}"></span></summary>
    <div class="item-b">${body}${removeLabel ? h`<div class="item-foot"><button class="btn ghost small danger" type="button" data-del="${jsonAttr(path)}" data-what="${removeLabel}">${removeLabel}</button></div>` : ''}</div>
  </details>`;
}

const addButton = (path, tpl, label) => h`<button class="btn ghost small add" type="button" data-add="${jsonAttr(path)}" data-tpl="${tpl}">+ ${label}</button>`;
const rowRemove = (path, label) => h`<button class="x-row" type="button" data-del="${jsonAttr(path)}" aria-label="${label}" title="${label}">&times;</button>`;

const TEMPLATE = {
  pax: () => ({ title: null, first: null, last: null, type: 'ADT', eticket: null }),
  seg: () => ({ id: nextSegId(), airline: null, flight: null, from: { code: null, city: null, airport: null, terminal: null }, to: { code: null, city: null, airport: null, terminal: null }, dep: null, arr: null, duration: null, stops: null, cabin: null, baggage: { checkin: null, cabin: null } }),
  journey: () => ({ label: null, segments: [TEMPLATE.seg()] }),
  hotel: () => ({ confirmation_no: null, status: null, name: null, checkin: { date: null, time: null }, checkout: { date: null, time: null }, nights: null, rooms: [TEMPLATE.room()], payment: { mode: null, pay_at_hotel: [] }, policies: { cancellation: [] } }),
  room: () => ({ type: null, bed: null, meal_plan: null, adults: null, children_ages: [], guests: [] }),
  guest: () => ({ title: null, first: null, last: null }),
  pay: () => ({ amount: null, currency: null, note: null }),
  fare: () => ({ label: null, amount: null }),
};

function nextSegId() {
  const ids = list(state.job.air?.journeys).flatMap((j) => list(j.segments)).map((s) => /^S(\d+)$/i.exec(String(s.id ?? ''))?.[1]).filter(Boolean).map(Number);
  return `S${(ids.length ? Math.max(...ids) : 0) + 1}`;
}

function renderForm({ fresh = false } = {}) {
  const before = new Set($$('#editForm details').map((d) => d.dataset.key));
  const wasOpen = new Set($$('#editForm details[open]').map((d) => d.dataset.key));
  fieldCount = 0;
  const job = state.job;
  const type = String(job.type ?? '').toUpperCase();
  const air = job.air && typeof job.air === 'object' ? job.air : null;
  const choosing = state.doc?.reader === 'manual' && !type;
  put($('#kindPick'), choosing ? kindCard() : '');
  if (choosing) {
    put($('#editForm'), '');
    $('#workTitle').textContent = 'Type in the booking';
    return;
  }
  const parts = [bookingSec(job, air)];
  if (air) parts.push(flightsSec(air), passengersSec(air), rulesSec());
  else if (type.startsWith('AIR') || type === 'PACKAGE') {
    parts.push(sec('flights', 'Flights', null, h`<p class="muted">This booking has no flights yet.</p><div class="row-actions"><button class="btn ghost small add" type="button" data-act="add-air">+ Add flights and passengers</button></div>`, { open: true }));
  }
  if (list(job.hotels).length || type === 'HOTEL' || type === 'PACKAGE') parts.push(hotelsSec(job));
  if (job.source_price && typeof job.source_price === 'object') parts.push(fareSec(job.source_price));
  parts.push(removedCard(job));
  put($('#editForm'), parts);
  for (const d of $$('#editForm details')) {
    const k = d.dataset.key;
    d.open = !fresh && before.has(k) ? wasOpen.has(k) : d.hasAttribute('data-open') || state.openNext.has(k);
  }
  state.openNext.clear();
  markFields();
  refreshSummaries();
}

/** A file typed in by hand: what kind of booking it is decides which parts of the form open. */
function kindCard() {
  const kinds = [
    ['AIR_ONEWAY', 'Flight ticket', 'One way, return or multi-city: add the flights and passengers.'],
    ['HOTEL', 'Hotel voucher', 'One or more hotels, with rooms and guests.'],
    ['PACKAGE', 'Flight + hotel', 'Flights and hotels on one copy.'],
  ];
  return card('What is this booking?', h`<div class="kind-pick">${kinds.map(([k, t, d]) => h`<button class="kind" type="button" data-booking="${k}"><b>${t}</b><small>${d}</small></button>`)}</div>`);
}

/** Starts the booking typed in by hand: the chosen kind, with one empty flight, hotel or both. */
function startManual(kind) {
  const job = structuredClone(state.job);
  job.type = kind;
  if (kind !== 'HOTEL') {
    job.air = { pnr: null, status: null, trip_type: null, international: null, passengers: [TEMPLATE.pax()], journeys: [{ label: 'Onward', segments: [{ ...TEMPLATE.seg(), id: 'S1' }] }], rules: { refundable: null, cancellation: [], change: [] }, info: [] };
  }
  if (kind !== 'AIR_ONEWAY') {
    const ho = TEMPLATE.hotel();
    ho.rooms[0].guests = [{ ...TEMPLATE.guest(), lead: true }];
    job.hotels = [ho];
  }
  state.orig = normalJob(job);
  state.job = cloneTracked(state.orig);
  state.cleanFp = fingerprint();
  // All of it is to be typed in: the empty flight, passenger and room open, ready for it.
  const air = state.job.air;
  for (const o of [...list(air?.journeys).flatMap((j) => list(j.segments)), ...list(air?.passengers), ...list(state.job.hotels).flatMap((ho) => list(ho.rooms))]) {
    state.openNext.add(keyOf(o));
  }
  renderForm({ fresh: true });
  updateSourceOption();
  scheduleCheck();
  updateMake();
  $('#editForm .f[data-path] input')?.focus();
}

function bookingSec(job, air) {
  const f = [field('Booking type', ['type'], 'select', { w: 6, options: Object.entries(TYPE_TEXT), req: true })];
  if (air) {
    f.push(field('Airline PNR', ['air', 'pnr'], 'text', { w: 6, mono: true }));
    f.push(field('Status', ['air', 'status'], 'text', { w: 4, list: 'dl-status' }));
    f.push(field('Trip type', ['air', 'trip_type'], 'text', { w: 4, list: 'dl-trip' }));
    f.push(field('International', ['air', 'international'], 'bool', { w: 4 }));
  }
  f.push(field('Booked on', ['booking_date'], 'dt', { w: 7 }));
  f.push(field('Issued', ['issued'], 'date', { w: 5 }));
  return sec('booking', 'Booking', ['booking', []], h`<div class="fg">${f}</div>`, { open: true });
}

function flightsSec(air) {
  const journeys = Array.isArray(air.journeys) ? air.journeys : [];
  const body = journeys.map((j, ji) => {
    const jp = ['air', 'journeys', ji];
    const segs = Array.isArray(j.segments) ? j.segments : [];
    const rows = [];
    segs.forEach((s, si) => {
      if (si) rows.push(h`<div class="layover" data-lay="${jsonAttr([ji, si])}"></div>`);
      rows.push(item(s, 'seg', [...jp, 'segments', si], segFields([...jp, 'segments', si]), 'Remove this flight'));
    });
    return h`<div class="journey">
      <div class="fg">${field('Journey', [...jp, 'label'], 'text', { w: 6, list: 'dl-journey' })}${field('PNR, if not the same', [...jp, 'pnr'], 'text', { w: 6, mono: true })}</div>
      ${rows}
      <div class="row-actions">${addButton([...jp, 'segments'], 'seg', 'Add a flight')}${journeys.length > 1 ? h`<button class="btn ghost small danger" type="button" data-del="${jsonAttr(jp)}" data-what="Remove this journey and its flights">Remove this journey</button>` : ''}</div>
    </div>`;
  });
  body.push(h`<div class="row-actions">${addButton(['air', 'journeys'], 'journey', 'Add a journey')}</div>`);
  const n = journeys.reduce((c, j) => c + list(j.segments).length, 0);
  return sec('flights', 'Flights', ['flights', ['air']], body, { open: true, count: n });
}

function segFields(sp) {
  const F = (label, key, kind, o) => field(label, [...sp, ...key], kind, o);
  return h`<div class="fg">
    ${F('Airline', ['airline'], 'text', { w: 4 })}${F('Flight no.', ['flight'], 'text', { w: 3, mono: true, req: true })}${F('Operated by', ['operated_by'], 'text', { w: 3 })}${F('Aircraft', ['aircraft'], 'text', { w: 2 })}
    ${F('From', ['from', 'code'], 'text', { w: 2, mono: true, req: true })}${F('Terminal', ['from', 'terminal'], 'text', { w: 2 })}${F('Departs', ['dep'], 'dt', { w: 5, req: true })}${F('Duration', ['duration'], 'text', { w: 3 })}
    ${F('To', ['to', 'code'], 'text', { w: 2, mono: true, req: true })}${F('Terminal', ['to', 'terminal'], 'text', { w: 2 })}${F('Arrives', ['arr'], 'dt', { w: 5, req: true })}${F('Stops', ['stops'], 'int', { w: 3 })}
    ${F('From city', ['from', 'city'], 'text', { w: 4 })}${F('From airport', ['from', 'airport'], 'text', { w: 8 })}
    ${F('To city', ['to', 'city'], 'text', { w: 4 })}${F('To airport', ['to', 'airport'], 'text', { w: 8 })}
    ${F('Cabin', ['cabin'], 'text', { w: 3, list: 'dl-cabin' })}${F('Fare brand', ['fare_brand'], 'text', { w: 3 })}${F('Class', ['rbd'], 'text', { w: 2, mono: true })}${F('Fare basis', ['fare_basis'], 'text', { w: 4, mono: true })}
    ${F('Check-in bag', ['baggage', 'checkin'], 'text', { w: 3 })}${F('Cabin bag', ['baggage', 'cabin'], 'text', { w: 3 })}${F('Via', ['via'], 'csv', { w: 3 })}${F('Flight status', ['status'], 'text', { w: 3, list: 'dl-status' })}
  </div>`;
}

function passengersSec(air) {
  const pax = Array.isArray(air.passengers) ? air.passengers : [];
  const segs = list(air.journeys).flatMap((j) => list(j.segments)).filter((s) => !blank(s.id));
  const body = pax.map((p, i) => item(p, 'pax', ['air', 'passengers', i], paxFields(p, i, segs), 'Remove this passenger'));
  body.push(h`<div class="row-actions">${addButton(['air', 'passengers'], 'pax', 'Add a passenger')}</div>`);
  return sec('passengers', 'Passengers', ['passengers', ['air']], body, { open: true, count: pax.length });
}

function paxFields(p, i, segs) {
  const pp = ['air', 'passengers', i];
  const F = (label, key, kind, o) => field(label, [...pp, ...key], kind, o);
  const infant = String(p.type ?? '').toUpperCase() === 'INF';
  const ssr = list(p.ssr).map((x) => [x.code, x.text, list(x.segments).length ? `(${list(x.segments).join(', ')})` : null].filter((y) => !blank(y)).join(' ')).filter(Boolean);
  const perFlight = segs.map((s) => {
    const sp = ['air', 'journeys'];
    const at = (() => {
      for (const [ji, j] of list(state.job.air.journeys).entries()) {
        const si = list(j.segments).indexOf(s);
        if (si >= 0) return [...sp, ji, 'segments', si];
      }
      return null;
    })();
    const name = `${s.flight ?? s.id}`;
    return h`<div class="mini-r"><span class="seg-tag mono"${at ? h` data-sum="segtag" data-at="${jsonAttr(at)}"` : ''}></span>
      ${field(`Seat on ${name}`, [...pp, 'seats', s.id], 'text', { bare: true, mono: true })}
      ${field(`Meal on ${name}`, [...pp, 'meals', s.id], 'text', { bare: true })}
      ${field(`Extra baggage on ${name}`, [...pp, 'extra_baggage', s.id], 'text', { bare: true })}</div>`;
  });
  return h`<div class="fg">
      ${F('Title', ['title'], 'text', { w: 2, list: 'dl-title' })}${F('First name', ['first'], 'text', { w: 4 })}${F('Last name', ['last'], 'text', { w: 4, req: true })}${F('Type', ['type'], 'select', { w: 2, options: PAX_OPTIONS })}
      ${F('E-ticket', ['eticket'], 'tickets', { w: 5, mono: true })}${F('Frequent flyer', ['ff'], 'text', { w: 4 })}${F('Date of birth', ['dob'], 'date', { w: 3 })}
      ${F('Passport', ['passport'], 'text', { w: 5, mono: true })}${infant ? F('Travels with passenger no.', ['infant_with'], 'int', { w: 7 }) : ''}
    </div>
    ${perFlight.length ? h`<div class="mini cols-seats"><div class="mini-h"><span>Flight</span><span>Seat</span><span>Meal</span><span>Extra baggage</span></div>${perFlight}</div>` : ''}
    ${ssr.length ? h`<p class="hint">Special service requests: ${ssr.join('; ')}. Change them in Raw data.</p>` : ''}`;
}

function rulesSec() {
  const r = ['air', 'rules'];
  return sec('rules', 'Fare rules', ['rules', ['air']], h`<div class="fg">
    ${field('Refundable', [...r, 'refundable'], 'text', { w: 12, yes: 'Refundable', no: 'Non-refundable' })}
    ${field('Cancellation', [...r, 'cancellation'], 'lines', { w: 12 })}
    ${field('Date change', [...r, 'change'], 'lines', { w: 12 })}
    ${field('Other information', ['air', 'info'], 'lines', { w: 12 })}
  </div><p class="hint">One condition per line, exactly as the supplier's file states it.</p>`);
}

function hotelsSec(job) {
  const hotels = Array.isArray(job.hotels) ? job.hotels : [];
  const body = hotels.map((ho, hi) => item(ho, 'hotel', ['hotels', hi], hotelFields(ho, hi), 'Remove this hotel', { open: hotels.length === 1 }));
  body.push(h`<div class="row-actions">${addButton(['hotels'], 'hotel', 'Add a hotel')}</div>`);
  return sec('hotels', hotels.length > 1 ? 'Hotels' : 'Hotel', ['hotels', []], body, { open: true, count: hotels.length });
}

function hotelFields(ho, hi) {
  const hp = ['hotels', hi];
  const F = (label, key, kind, o) => field(label, [...hp, ...key], kind, o);
  const rooms = Array.isArray(ho.rooms) ? ho.rooms : [];
  const pays = Array.isArray(ho.payment?.pay_at_hotel) ? ho.payment.pay_at_hotel : [];
  const payPath = [...hp, 'payment', 'pay_at_hotel'];
  return h`<div class="fg">
      ${F('Hotel name', ['name'], 'text', { w: 7, req: true })}${F('Stars', ['stars'], 'num', { w: 2 })}${F('Status', ['status'], 'text', { w: 3, list: 'dl-status' })}
      ${F('Confirmation no.', ['confirmation_no'], 'text', { w: 4, mono: true })}${F('Phone', ['phone'], 'text', { w: 4 })}${F('Email', ['email'], 'text', { w: 4 })}
      ${F('Address', ['address'], 'text', { w: 12 })}
      ${F('Landmark', ['landmark'], 'text', { w: 12 })}
      ${F('Check-in', ['checkin', 'date'], 'date', { w: 4, req: true })}${F('Time', ['checkin', 'time'], 'text', { w: 2 })}${F('Check-out', ['checkout', 'date'], 'date', { w: 4, req: true })}${F('Time', ['checkout', 'time'], 'text', { w: 2 })}
      ${F('Nights', ['nights'], 'int', { w: 3 })}${F('Payment', ['payment', 'mode'], 'select', { w: 4, options: PAY_OPTIONS })}
    </div>
    <h4 class="sub-h">Payable at the hotel <small>always printed, whatever the price option</small></h4>
    ${pays.length ? h`<div class="mini cols-pay"><div class="mini-h"><span>Amount</span><span>Currency</span><span>Note</span><span></span></div>
      ${pays.map((x, xi) => h`<div class="mini-r">
        ${field('Amount', [...payPath, xi, 'amount'], 'num', { bare: true })}
        ${field('Currency', [...payPath, xi, 'currency'], 'text', { bare: true, list: 'dl-currency' })}
        ${field('Note', [...payPath, xi, 'note'], 'text', { bare: true })}
        ${rowRemove([...payPath, xi], 'Remove this amount')}</div>`)}</div>` : ''}
    <div class="row-actions">${addButton(payPath, 'pay', 'Add an amount payable at the hotel')}</div>
    <h4 class="sub-h">Rooms</h4>
    ${rooms.map((r, ri) => item(r, 'room', [...hp, 'rooms', ri], roomFields([...hp, 'rooms', ri], r), 'Remove this room'))}
    <div class="row-actions">${addButton([...hp, 'rooms'], 'room', 'Add a room')}</div>
    <div class="fg spaced">
      ${F('Inclusions', ['inclusions'], 'lines', { w: 6 })}${F('Special requests', ['special_requests'], 'lines', { w: 6 })}
      ${F('Cancellation policy', ['policies', 'cancellation'], 'lines', { w: 12 })}
      ${F('ID rules', ['policies', 'id'], 'lines', { w: 6 })}${F('Other hotel rules', ['policies', 'other'], 'lines', { w: 6 })}
    </div>`;
}

function roomFields(rp, r) {
  const F = (label, key, kind, o) => field(label, [...rp, ...key], kind, o);
  const guests = Array.isArray(r.guests) ? r.guests : [];
  const gp = [...rp, 'guests'];
  return h`<div class="fg">
      ${F('Room type', ['type'], 'text', { w: 6 })}${F('Bed', ['bed'], 'text', { w: 3 })}${F('Meal plan', ['meal_plan'], 'text', { w: 3, list: 'dl-meal' })}
      ${F('Meal plan in words', ['meal_words'], 'text', { w: 6 })}${F('Adults', ['adults'], 'int', { w: 2 })}${F('Children’s ages', ['children_ages'], 'csv', { w: 4 })}
    </div>
    ${guests.length ? h`<div class="mini cols-guests"><div class="mini-h"><span>Title</span><span>First name</span><span>Last name</span><span>Lead</span><span></span></div>
      ${guests.map((g, gi) => h`<div class="mini-r">
        ${field('Title', [...gp, gi, 'title'], 'text', { bare: true, list: 'dl-title' })}
        ${field('First name', [...gp, gi, 'first'], 'text', { bare: true })}
        ${field('Last name', [...gp, gi, 'last'], 'text', { bare: true })}
        ${field('Lead guest', [...gp, gi, 'lead'], 'check', { bare: true })}
        ${rowRemove([...gp, gi], 'Remove this guest')}</div>`)}</div>` : ''}
    <div class="row-actions">${addButton(gp, 'guest', 'Add a guest')}</div>`;
}

function fareSec(sp) {
  const lines = Array.isArray(sp.lines) ? sp.lines : [];
  const lp = ['source_price', 'lines'];
  return sec('fare', 'Fare on the supplier ticket', ['fare', ['source_price']], h`
    ${lines.length ? h`<div class="mini cols-fare"><div class="mini-h"><span>Line</span><span>Amount</span><span></span></div>
      ${lines.map((l, li) => h`<div class="mini-r">${field('Line', [...lp, li, 'label'], 'text', { bare: true })}${field('Amount', [...lp, li, 'amount'], 'num', { bare: true })}${rowRemove([...lp, li], 'Remove this line')}</div>`)}</div>` : ''}
    <div class="row-actions">${addButton(lp, 'fare', 'Add a line')}</div>
    <div class="fg spaced">${field('Currency', ['source_price', 'currency'], 'text', { w: 3, list: 'dl-currency' })}${field('Total label', ['source_price', 'total_label'], 'text', { w: 5 })}${field('Total', ['source_price', 'total'], 'num', { w: 4 })}</div>
    <p class="hint">Printed only if you choose “Fare from the ticket”.</p>`);
}

function removedCard(job) {
  const removed = list(job._report?.removed);
  const blocked = list(job._firewall).length;
  return card('Supplier data left off', h`${removed.length ? h`<ul class="list">${removed.map((x) => h`<li>${x}</li>`)}</ul>` : h`<p class="muted">The reader listed nothing.</p>`}
    <p class="hint">${blocked} supplier detail${blocked === 1 ? ' is' : 's are'} blocked (IDs, emails, phone numbers, address lines). If any of them would print, the copy is not made.</p>`);
}

/** Marks every field that differs from what was read, is needed, or is not in the supplier file. */
function markFields() {
  if (!state.job) return;
  const missing = new Set((state.doc?.check?.missing ?? []).map((m) => normCode(m.value)));
  for (const el of $$('#editForm .item.changed, #editForm .sec.changed')) el.classList.remove('changed');
  let changed = 0;
  for (const f of $$('#editForm .f[data-path]')) {
    const path = JSON.parse(f.dataset.path);
    const cur = getAt(state.job, path);
    const was = origAt(path);
    const isChanged = state.doc?.reader !== 'manual' && !same(cur, was);
    f.classList.toggle('changed', isChanged);
    if (isChanged) {
      changed += 1;
      const rv = $('.rv', f);
      if (rv) rv.title = `Back to ${shownValue(was)}, as it was read`;
      for (let box = f.closest('.item, .sec'); box; box = box.parentElement?.closest('.item, .sec')) box.classList.add('changed');
    }
    const notFound = !isBlank(cur) && list(cur).some((x) => typeof x !== 'object' && missing.has(normCode(x)));
    const need = f.hasAttribute('data-req') && isBlank(cur);
    f.classList.toggle('notfound', notFound);
    f.classList.toggle('need', need);
    const hint = notFound || need ? '' : fieldHint(path);
    f.classList.toggle('hint', Boolean(hint));
    $('.fn', f).textContent = notFound ? 'Not in the supplier file' : need ? 'Needed for the copy' : hint;
  }
  state.changes = state.doc?.reader === 'manual' ? 0 : changed + state.removed;
  renderChangeCount();
}

/** A soft note under a field: the hotel's nights against its dates. */
function fieldHint(path) {
  if (path.length !== 3 || path[0] !== 'hotels' || path[2] !== 'nights') return '';
  const ho = getAt(state.job, path.slice(0, 2));
  const a = Date.parse(`${ho?.checkin?.date}T00:00:00Z`);
  const b = Date.parse(`${ho?.checkout?.date}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return '';
  const n = Math.round((b - a) / 86400000);
  if (n <= 0) return 'Check-out is not after check-in.';
  return Number(ho.nights) === n ? '' : `The dates give ${n} night${n === 1 ? '' : 's'}.`;
}

function renderChangeCount() {
  const n = state.changes ?? 0;
  const from = { history: 'the saved copy', job: 'the job file' }[state.doc?.reader] ?? 'the supplier file';
  put($('#changeCount'), n ? h`<span><b>${n} change${n > 1 ? 's' : ''}</b> from ${from} · <button class="linkish" type="button" data-undo-all>Undo all</button></span>` : '');
}

const timeOf = (iso) => dateParts(iso)?.time ?? '—';
const route = (j) => {
  const segs = list(j.segments);
  return segs.length ? [dash(segs[0].from?.code), ...segs.map((s) => dash(s.to?.code))].join(' → ') : '—';
};
const SUMS = {
  booking: (job) => {
    const air = job.air;
    const ho = list(job.hotels)[0];
    const status = air ? air.status : ho?.status;
    return [air ? `PNR ${dash(air.pnr)}` : ho ? `Conf. ${dash(ho.confirmation_no)}` : null, TYPE_TEXT[String(job.type).toUpperCase()] ?? null, blank(status) ? null : String(status).toUpperCase()].filter(Boolean).join(' · ');
  },
  flights: (air) => list(air?.journeys).map(route).join('  ·  '),
  seg: (s) => {
    const plus = dayShift(s.dep, s.arr);
    return `${dash(s.flight)} · ${dash(s.from?.code)} ${timeOf(s.dep)} → ${dash(s.to?.code)} ${timeOf(s.arr)}${plus > 0 ? ` +${plus}` : ''} · ${fmtDate(s.dep, true)}`;
  },
  segtag: (s) => `${dash(s.flight)} ${dash(s.from?.code)}→${dash(s.to?.code)}`,
  passengers: (air) => {
    const n = {};
    for (const p of list(air?.passengers)) {
      const t = PAX_TYPE[String(p.type).toUpperCase()] ?? 'Passenger';
      n[t] = (n[t] ?? 0) + 1;
    }
    return Object.entries(n).map(([t, c]) => `${c} ${t.toLowerCase()}${c > 1 ? (t === 'Child' ? 'ren' : 's') : ''}`).join(', ');
  },
  pax: (p, path) => `${path[path.length - 1] + 1}. ${personName(p)} · ${PAX_TYPE[String(p.type).toUpperCase()] ?? '—'} · ${list(p.eticket).join(', ') || 'no e-ticket'}`,
  rules: (air) => {
    const r = air?.rules ?? {};
    const refund = typeof r.refundable === 'boolean' ? (r.refundable ? 'Refundable' : 'Non-refundable') : blank(r.refundable) ? null : r.refundable;
    const n = (x, word) => (list(x).length ? `${list(x).length} ${word}` : null);
    return [refund, n(r.cancellation, 'cancellation'), n(r.change, 'change'), n(air?.info, 'other')].filter(Boolean).join(' · ');
  },
  hotels: (job) => list(job.hotels).map((x) => dash(x.name)).join(', '),
  hotel: (ho) => `${dash(ho.name)} · ${fmtDate(ho.checkin?.date)} → ${fmtDate(ho.checkout?.date)}${blank(ho.nights) ? '' : ` · ${ho.nights} night${Number(ho.nights) === 1 ? '' : 's'}`}`,
  room: (r, path) => {
    const g = list(r.guests).length;
    return `Room ${path[path.length - 1] + 1} · ${dash(r.type)}${blank(r.meal_plan) ? '' : ` · ${r.meal_plan}`}${g ? ` · ${g} guest${g > 1 ? 's' : ''}` : ''}`;
  },
  fare: (sp) => money(sp?.total, sp?.currency),
  counts: () => bookingCounts(),
};

function refreshSummaries() {
  if (!state.job) return;
  for (const el of $$('#workView [data-sum]')) {
    const path = JSON.parse(el.dataset.at ?? '[]');
    el.textContent = SUMS[el.dataset.sum](getAt(state.job, path) ?? {}, path);
  }
  const air = state.job.air;
  for (const el of $$('#editForm [data-lay]')) {
    const [ji, si] = JSON.parse(el.dataset.lay);
    const segs = list(air?.journeys?.[ji]?.segments);
    const info = layoverInfo(segs[si - 1] ?? {}, segs[si] ?? {}, air?.international === true);
    el.textContent = info.text;
    el.classList.toggle('short', info.short);
  }
  $('#workTitle').textContent = workTitle();
}

function layoverInfo(a, b, international) {
  const mins = minutesBetween(a.arr, b.dep);
  const bits = [`Layover in ${dash(a.to?.city ?? a.to?.code)}`];
  if (mins !== null) bits.push(hm(mins));
  if (a.to?.code && b.from?.code && a.to.code !== b.from.code) bits.push(`Change of airport ${a.to.code} → ${b.from.code}`);
  else if (!blank(a.to?.terminal) && !blank(b.from?.terminal) && a.to.terminal !== b.from.terminal) bits.push(`Change of terminal ${a.to.terminal} → ${b.from.terminal}`);
  const short = mins !== null && mins < (international ? 120 : 90);
  if (short) bits.push('Short connection');
  return { text: bits.join(' · '), short };
}

/** "MEHTA · DEMO7Q": the lead name and the booking reference, as a title for the screen. */
function workTitle() {
  const job = state.job;
  const ho = list(job?.hotels)[0];
  const guests = list(ho?.rooms).flatMap((r) => list(r.guests));
  const who = list(job?.air?.passengers)[0] ?? guests.find((g) => g.lead) ?? guests[0];
  const ref = job?.air?.pnr ?? ho?.confirmation_no;
  return [blank(who?.last) ? null : String(who.last).toUpperCase(), blank(ref) ? null : ref].filter(Boolean).join(' · ') || (state.doc?.reader === 'manual' ? 'Type in the booking' : 'Check the booking');
}

function bookingCounts() {
  const job = state.job;
  if (!job) return '';
  const n = (k, word) => (k ? `${k} ${word}${k > 1 ? 's' : ''}` : null);
  return [
    TYPE_TEXT[String(job.type).toUpperCase()] ?? null,
    n(list(job.air?.passengers).length, 'passenger'),
    n(list(job.air?.journeys).flatMap((j) => list(j.segments)).length, 'flight'),
    n(list(job.hotels).length, 'hotel'),
  ].filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------- editing

function onFormInput(e) {
  const f = e.target.closest('.f[data-path]');
  if (!f || !state.job) return;
  const path = JSON.parse(f.dataset.path);
  setAt(state.job, path, readField(f));
  if (e.type === 'change') {
    if (path[0] === 'source_price') updateSourceOption();
    scheduleCheck();
    // A new booking type or passenger type changes which fields the form shows.
    if (f.dataset.kind === 'select') {
      renderForm();
      updateMake();
      return;
    }
  }
  markFields();
  refreshSummaries();
  updateMake();
}

function afterStructure() {
  renderForm();
  updateSourceOption();
  scheduleCheck();
  updateMake();
}

function onFormClick(e) {
  if (!state.job) return;
  const rv = e.target.closest('.rv');
  if (rv) {
    const path = JSON.parse(rv.closest('.f[data-path]').dataset.path);
    const was = origAt(path);
    setAt(state.job, path, was === undefined ? null : structuredClone(was));
    afterStructure();
    return;
  }
  const add = e.target.closest('[data-add]');
  if (add) {
    const path = JSON.parse(add.dataset.add);
    let arr = getAt(state.job, path);
    if (!Array.isArray(arr)) {
      arr = list(arr);
      setAt(state.job, path, arr);
    }
    const obj = TEMPLATE[add.dataset.tpl]();
    arr.push(obj);
    state.openNext.add(keyOf(obj));
    afterStructure();
    // Bring the new passenger, flight or row into view, ready to type in.
    const prefix = `${JSON.stringify([...path, arr.length - 1]).slice(0, -1)},`;
    const first = $$('#editForm .f[data-path]').find((f) => f.dataset.path.startsWith(prefix));
    if (first) {
      first.scrollIntoView({ block: 'center', behavior: 'smooth' });
      $('input, select, textarea', first)?.focus({ preventScroll: true });
    }
    return;
  }
  const del = e.target.closest('[data-del]');
  if (del) {
    const path = JSON.parse(del.dataset.del);
    const parent = getAt(state.job, path.slice(0, -1));
    const idx = path[path.length - 1];
    if (!Array.isArray(parent) || !(idx in parent)) return;
    if (del.dataset.what) {
      const what = del.closest('details.item')?.querySelector('.item-s')?.textContent;
      if (!window.confirm(`${del.dataset.what}${what ? ` (${what})` : ''}? Only "Undo all" brings it back.`)) return;
    }
    const [gone] = parent.splice(idx, 1);
    if (gone && typeof gone === 'object' && origOf.has(gone)) state.removed += 1;
    afterStructure();
    return;
  }
  if (e.target.closest('[data-act="add-air"]')) {
    state.job.air = { pnr: null, status: null, trip_type: null, international: null, passengers: [TEMPLATE.pax()], journeys: [TEMPLATE.journey()], rules: { refundable: null, cancellation: [], change: [] }, info: [] };
    afterStructure();
  }
}

function undoAll() {
  if (!window.confirm('Undo every change and go back to the booking as it was read?')) return;
  state.job = cloneTracked(state.orig);
  state.removed = 0;
  afterStructure();
}

// After an edit the booking is checked again: once typing stops, or before a copy is made.
let checkTimer = null;
let checkSeq = 0;
let checkRun = null;
function scheduleCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(runCheck, 450);
}
function runCheck() {
  clearTimeout(checkTimer);
  checkTimer = null;
  const seq = (checkSeq += 1);
  const job = state.job;
  if (!job || !state.doc) return Promise.resolve();
  const p = (async () => {
    try {
      const r = await api('/api/check', WEB ? { job, text: state.doc.text ?? '' } : { id: state.doc.id, job });
      if (seq !== checkSeq || job !== state.job) return;
      state.doc.problems = r.problems;
      state.doc.check = r.check;
      renderChecks();
      markFields();
      updateMake();
    } catch (e) {
      if (!e.handled && seq === checkSeq) put($('#makeError'), alertBox('bad', e.message));
    }
  })();
  checkRun = p;
  p.finally(() => {
    if (checkRun === p) checkRun = null;
  });
  return p;
}

// ---------------------------------------------------------------- the options and making the copy

function updateSourceOption() {
  const sp = state.job?.source_price;
  const ok = Boolean(sp && typeof sp === 'object');
  const source = $('input[name="price"][value="SOURCE"]');
  source.disabled = !ok;
  $('#sourceOpt').classList.toggle('disabled', !ok);
  $('#sourceText').textContent = ok
    ? `${money(sp.total, sp.currency)}, as printed on the supplier's ticket. Use it only if that is the customer's price, not your cost.`
    : 'This ticket shows no fare.';
  if (!ok && source.checked) $('input[name="price"][value="HIDE"]').checked = true;
}

function options() {
  return {
    logo: $('input[name="logo"]:checked')?.value ?? null,
    price: $('input[name="price"]:checked').value,
    amount: $('#amount').value,
    gst: $('#gst').value,
    gstMode: $('input[name="gstMode"]:checked').value,
    customer: $('#customer').value,
    notes: $('#notes').value,
  };
}

function updateMake() {
  if (!state.doc) return;
  const o = options();
  $('#customFields').hidden = o.price !== 'CUSTOM';
  const amount = parseAmount(o.amount);
  const gst = parseAmount(o.gst);
  let preview = '';
  if (o.price === 'CUSTOM' && amount > 0 && (gst === null || gst >= 0)) {
    if (gst === null) preview = `Prints: Total amount paid ${money(amount)}`;
    else if (o.gstMode === 'extra') preview = `Prints: ${money(amount)} + GST ${money(gst)} = Total ${money(amount + gst)}`;
    else preview = `Prints: Total amount paid ${money(amount)}, including GST ${money(gst)}`;
  }
  $('#customPreview').textContent = preview;
  let why = '';
  if (state.doc.reader === 'manual' && blank(state.job?.type)) why = 'Choose what kind of booking this is first.';
  else if (state.doc.problems?.length) why = 'Fix the problems marked × at the top first.';
  else if (WEB && madeBy().length < 2) why = 'Type your name under “Made by”. It is kept in the History, not printed on the copy.';
  else if (o.price === 'CUSTOM' && !(amount > 0)) why = 'Enter the amount the customer paid.';
  else if (o.price === 'CUSTOM' && gst !== null && !(gst >= 0)) why = 'GST must be an amount, or left empty.';
  const made = Boolean(state.result);
  const stale = made && fingerprint() !== state.madeFp;
  const btn = $('#make');
  btn.disabled = Boolean(why);
  btn.textContent = !made ? 'Make customer copy' : stale ? 'Update the copy' : 'Make it again';
  btn.classList.toggle('primary', !made || stale);
  btn.classList.toggle('ghost', made && !stale);
  const sampleText = isAdmin() ? 'Marked SAMPLE until the company details are filled in (Settings).' : 'Marked SAMPLE until an admin fills in the company details.';
  $('#makeHint').textContent = why || (state.status?.sample ? sampleText : WEB ? 'Saved in the History with your name. Admins see the History.' : '');
  put($('#copyStale'), stale ? alertBox('warn', 'You changed the booking or the options after this copy was made.', h`<button class="btn primary small" type="button" data-make>Update the copy</button>`) : '');
}

async function makeCopy() {
  if (!state.doc || $('#make').disabled) return;
  put($('#makeError'), '');
  // Wait for the last edit's check: the server refuses a job with problems anyway.
  if (checkTimer || checkRun) {
    await (checkTimer ? runCheck() : checkRun);
    if (state.doc.problems?.length) {
      updateMake();
      return;
    }
  }
  busy('Making the customer copy…', WEB ? 'Still working. The first copy after a quiet spell takes a little longer.' : null);
  try {
    const fp = fingerprint();
    const body = { job: state.job, request: options() };
    if (WEB) {
      // madeBy goes beside the print options, never in them: it is for the History only.
      Object.assign(body, { file: state.doc.file, reader: state.doc.reader, madeBy: madeBy() });
      saveMadeBy();
      // Made again on this screen: the new copy replaces the one made a moment ago in the History.
      const r0 = state.result;
      if (r0 && !r0.fromHistory && r0.t) body.replace = { key: r0.key, t: r0.t };
    } else body.id = state.doc.id;
    const r = await api('/api/render', body);
    state.result = r;
    state.panel = 'copy';
    state.madeFp = fp;
    state.cleanFp = fp;
    if (WEB) state.history.loaded = false; // the list has a new copy
    renderCopy();
    updateMake();
    // One column (a narrow window): the copy is under the form, so bring it into view.
    if (matchMedia('(max-width: 1100px)').matches) $('.work-right').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    if (!e.handled) put($('#makeError'), alertBox('bad', e.message));
  } finally {
    idle();
  }
}

async function readAgainWithClaude() {
  if (!state.status.claude.connected) {
    put($('#reviewError'), alertBox('info', isAdmin() ? 'Connect Claude in Settings first. It reads the file again from scratch.' : 'Claude is not connected. An admin can connect it in Settings.', settingsButton('Open Settings')));
    return;
  }
  if (state.changes && !window.confirm('Claude reads the file again from scratch: your changes to the booking are lost. Go on?')) return;
  busy('Claude is reading the file. This usually takes under a minute.');
  try {
    let data;
    if (WEB) {
      const d = state.doc;
      const r = await api('/api/read-claude', null, { raw: d.upload, headers: { 'X-Filename': encodeURIComponent(d.upload.name), 'Content-Type': 'application/octet-stream' } });
      if (notTicket(r.job)) throw otherError(r.job);
      const ck = await api('/api/check', { job: r.job, text: d.text ?? '' });
      data = { ...d, reader: 'claude', job: r.job, unused: [], problems: ck.problems, check: ck.check };
    } else data = await api('/api/read-claude', { id: state.doc.id });
    loaded(data, { keepOptions: true });
    toast('Read again by Claude. Check the details once more.');
  } catch (e) {
    if (!e.handled) put($('#reviewError'), alertBox('bad', e.message));
  } finally {
    idle();
  }
}

function openEditor() {
  $('#jsonText').value = JSON.stringify(state.job, null, 2);
  $('#jsonError').textContent = '';
  $('#editor').showModal();
}

async function applyJson() {
  let job;
  try {
    job = JSON.parse($('#jsonText').value);
  } catch (e) {
    $('#jsonError').textContent = `This is not valid data: ${e.message}`;
    return;
  }
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    $('#jsonError').textContent = 'The data must be one { … } object.';
    return;
  }
  try {
    const r = await api('/api/check', WEB ? { job, text: state.doc.text ?? '' } : { id: state.doc.id, job });
    checkSeq += 1;
    state.job = normalJob(job);
    state.removed = 0;
    state.doc.problems = r.problems;
    state.doc.check = r.check;
    renderChecks();
    renderForm();
    updateSourceOption();
    updateMake();
    $('#editor').close();
    toast('Booking data updated.');
  } catch (e) {
    if (!e.handled) $('#jsonError').textContent = e.message;
  }
}

// ---------------------------------------------------------------- the copy (right-hand side)

// t: the token of a copy this browser made (no sign-in needed); a copy from the History has none.
const copyUrl = (r, download = false) => `/api/copy?key=${encodeURIComponent(r.key)}&what=pdf${r.t ? `&t=${encodeURIComponent(r.t)}` : ''}${download ? '&download=1' : ''}`;

/** The right side: the supplier file, or the customer copy (a switch picks one when there is a file). */
function renderCopy() {
  const sw = $('#panelSwitch');
  const panel = state.source ? state.panel : 'copy';
  sw.hidden = !state.source;
  for (const b of $$('button', sw)) b.setAttribute('aria-pressed', String(b.dataset.panel === panel));
  $('#copyStale').hidden = panel === 'source';
  if (panel === 'source') renderSource();
  else renderCopyPanel();
}

/** The supplier file as the browser shows it: a PDF in its viewer, a photo, or a Word file's text. */
function renderSource() {
  const src = state.source;
  for (const id of ['openPdf', 'showFolder', 'downloadPdf', 'newTabPdf', 'deleteCopy']) $(`#${id}`).hidden = true;
  $('#copyTitle').textContent = 'Supplier file';
  $('#copyName').textContent = `${src.name} · to check the booking against, not part of the copy`;
  put($('#copyBanner'), '');
  const box = $('#reportBox');
  box.hidden = true;
  put(box, '');
  let view;
  if (src.kind === 'pdf') view = h`<iframe class="pdf-frame" src="${src.url}#view=FitH" title="The supplier's file"></iframe>`;
  else if (src.kind === 'image') view = h`<figure class="page src-photo"><img src="${src.url}" alt="The supplier's file"></figure>`;
  else view = src.text.trim() ? h`<pre class="doc-text">${src.text}</pre>` : alertBox('info', 'This Word file has no text to show.');
  put($('#pages'), view);
}

function renderCopyPanel() {
  const r = state.result;
  for (const id of ['openPdf', 'showFolder', 'downloadPdf', 'newTabPdf']) $(`#${id}`).hidden = !r;
  $('#deleteCopy').hidden = !r?.canDelete;
  const box = $('#reportBox');
  if (!r) {
    $('#copyTitle').textContent = 'Customer copy';
    $('#copyName').textContent = 'Not made yet';
    put($('#copyBanner'), '');
    put($('#pages'), h`<div class="copy-empty">
      <div class="sheet" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
      <div><p><b>The copy appears here.</b></p><p>Check the booking on the left, choose the logo and the price, then press <b>Make customer copy</b> (or Ctrl+Enter).</p><p class="muted" data-sum="counts" data-at="[]">${bookingCounts()}</p></div>
    </div>`);
    box.hidden = true;
    put(box, '');
    return;
  }
  const rep = r.report;
  const failed = r.ok === false;
  $('#copyTitle').textContent = failed ? 'The copy failed its checks' : r.sample ? 'Sample copy' : 'Customer copy ready';
  const pages = rep.pages ? ` · ${rep.pages} page${rep.pages > 1 ? 's' : ''}` : '';
  let where = '';
  if (WEB) where = r.fromHistory ? ` · made by ${r.byName ?? r.by}, ${fmtStamp(r.at)}` : r.replaced ? ' · saved in the History in place of the earlier one' : ' · saved in the History';
  if (!r.fromHistory) where += WEB ? ` · the PDF is deleted ${state.status?.keepHours ?? 5} hours after it was made` : ` · deleted from the output folder after ${state.status?.keepHours ?? 5} hours`;
  $('#copyName').textContent = `${r.name}${pages}${where}`;
  let banner = '';
  if (failed) banner = alertBox('bad', h`<b>Do not send this copy.</b> The report below shows the problem. Fix the booking and make it again.`);
  else if (r.sample) {
    banner = alertBox('warn', isAdmin()
      ? h`<b>This is a SAMPLE</b>, watermarked and not for customers. Fill in the company details in Settings, then make it again.`
      : h`<b>This is a SAMPLE</b>, watermarked and not for customers. An admin must fill in the company details first.`, settingsButton('Open Settings'));
  }
  put($('#copyBanner'), banner);
  const src = WEB ? copyUrl(r) : r.pdf;
  if (src) put($('#pages'), h`<iframe class="pdf-frame" src="${src}#view=FitH" title="The customer copy"></iframe>`);
  else {
    put($('#pages'), list(r.previews).length
      ? r.previews.map((p, i) => h`<figure class="page"><img src="${p}" alt="Page ${i + 1} of the customer copy"><figcaption>Page ${i + 1} of ${r.previews.length}</figcaption></figure>`)
      : alertBox('info', 'No preview. Open the PDF to look at it.'));
  }
  if (WEB) {
    $('#downloadPdf').href = copyUrl(r, true);
    $('#downloadPdf').setAttribute('download', r.name);
    $('#newTabPdf').href = copyUrl(r);
  }

  const listOf = (items, empty) => (items.length ? h`<ul>${items.map((x) => h`<li><span class="t dot">•</span><span>${x}</span></li>`)}</ul>` : h`<p class="none">${empty}</p>`);
  const checks = rep.checks.filter((c) => c.label !== 'Previews' && c.label !== 'Fonts loaded');
  const bad = checks.filter((c) => c.ok === false).length;
  const mark = (c) => (c.ok === false ? h`<span class="t bad">×</span>` : c.ok ? h`<span class="t ok">✓</span>` : h`<span class="t dot">•</span>`);
  const warnings = rep.warnings.length;
  put(box, h`<summary><span class="sec-t">Report</span><span class="sec-s">${bad ? `${bad} check${bad > 1 ? 's' : ''} failed` : 'All checks passed'} · ${rep.missing.length} shown as “—” · ${warnings} warning${warnings === 1 ? '' : 's'}</span></summary>
    <div class="body report">
      <h2>Checks</h2>
      <ul>${checks.map((c) => h`<li>${mark(c)}<span>${c.label ? `${c.label}: ` : ''}${c.text}</span></li>`)}</ul>
      <h2>Booking</h2>
      <p class="counts">${rep.detectedType}<br>${rep.counts.join(' · ')}</p>
      <p class="counts">Logo: ${state.status.company.logos.find((l) => l.key === rep.profile.logo)?.label ?? rep.profile.logo} · Price: ${{ HIDE: 'not shown', SOURCE: 'fare from the ticket', CUSTOM: 'your price' }[rep.price] ?? rep.price}</p>
      <h2>Shown as "—"</h2>
      ${listOf(rep.missing, 'None: every field was in the file.')}
      <h2>Supplier data removed</h2>
      ${listOf(rep.removed, 'None listed.')}
      <h2>Warnings</h2>
      ${listOf(rep.warnings, 'None.')}
    </div>`);
  box.hidden = false;
  box.open = failed;
}

async function openOutput(how) {
  try {
    await api('/api/open', { name: state.result.name, how });
  } catch (e) {
    toast(e.message);
  }
}

async function deleteCurrentCopy() {
  const r = state.result;
  if (!r?.key || !window.confirm(`Delete ${r.name} from the History? This cannot be undone.`)) return;
  try {
    await api('/api/copy-delete', { key: r.key, t: r.t });
    state.history.items = state.history.items.filter((x) => x.key !== r.key);
    toast('Copy deleted.');
    state.result = null;
    state.madeFp = null;
    if (r.fromHistory) {
      state.cleanFp = fingerprint();
      openHistory();
    } else {
      renderCopy();
      updateMake();
    }
  } catch (e) {
    if (!e.handled) toast(e.message);
  }
}

// ---------------------------------------------------------------- web: the history

const FILE_RE = /^(.*)_([^_]+)_(AIR|HOTEL|PKG)_(\d{2}[A-Za-z]{3}\d{4}|NODATE)(?:-v\d+)?\.pdf$/;
const KIND_TEXT = { AIR: 'Flight', HOTEL: 'Hotel', PKG: 'Package' };

/** Who made a copy, from its name in the store: "priya-sharma" → "Priya Sharma". */
const byLabel = (by) => String(by ?? '').replace(/-+/g, ' ').replace(/\b[a-z]/g, (x) => x.toUpperCase());

/** LASTNAME_PNR_AIR_15Dec2026.pdf → its parts, for the table. */
function fileParts(file) {
  const m = FILE_RE.exec(file);
  if (!m) return null;
  const d = m[4];
  return { name: m[1].replace(/[-_]+/g, ' '), ref: m[2], kind: KIND_TEXT[m[3]], date: d === 'NODATE' ? '—' : `${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5)}` };
}

async function openHistory() {
  show('history');
  if (state.history.loaded) renderHistory();
  else await loadHistory(true);
}

async function loadHistory(fresh) {
  const hst = state.history;
  put($('#historyError'), '');
  if (fresh) {
    hst.items = [];
    hst.cursor = null;
    put($('#historyTable'), h`<p class="empty">Loading…</p>`);
  }
  $('#historyMore').disabled = true;
  $('#historyRefresh').disabled = true;
  try {
    const q = new URLSearchParams({ limit: '60' });
    if (!fresh && hst.cursor) q.set('cursor', hst.cursor);
    // With booking records in the database the server searches every copy, not just those loaded.
    const search = $('#historySearch').value.trim();
    if (state.status?.records && search) q.set('q', search);
    const r = await get(`/api/history?${q}`);
    if (fresh) hst.items = [];
    const seen = new Set(hst.items.map((x) => x.key));
    hst.items.push(...r.items.filter((x) => !seen.has(x.key)));
    hst.cursor = r.cursor;
    hst.records = Boolean(r.records);
    hst.q = r.records ? r.q ?? '' : '';
    hst.loaded = true;
    renderHistory();
  } catch (e) {
    if (!e.handled) put($('#historyError'), alertBox('bad', e.message));
    if (fresh) put($('#historyTable'), '');
  } finally {
    $('#historyMore').disabled = false;
    $('#historyRefresh').disabled = false;
  }
}

const HISTORY_KIND = { AIR: 'Flight', AIR_ONEWAY: 'Flight', AIR_RETURN: 'Flight', AIR_MULTICITY: 'Flight', HOTEL: 'Hotel', PACKAGE: 'Package' };

function renderHistory() {
  const hst = state.history;
  const q = $('#historySearch').value.trim().toLowerCase();
  // Records were searched on the server already; without them, only the copies loaded are searched.
  const local = q && !(hst.records && hst.q.toLowerCase() === q);
  const items = local ? hst.items.filter((c) => [c.file, c.by, c.byName, c.names, c.ref, c.route, c.hotel, c.customer].join(' ').toLowerCase().replace(/[_-]/g, ' ').includes(q)) : hst.items;
  $('#historyMore').hidden = !hst.cursor;
  if (!hst.items.length && !q) {
    put($('#historyTable'), h`<p class="empty">No copies yet. Every copy made on the website appears here.</p>`);
    return;
  }
  if (!items.length) {
    put($('#historyTable'), h`<p class="empty">Nothing matches “${q}”${local && hst.cursor ? ' in the copies loaded so far. Show older copies to search further back.' : '.'}</p>`);
    return;
  }
  const hours = state.status?.keepHours ?? 5;
  const rows = items.map((c) => {
    const p = fileParts(c.file);
    const gone = c.pdf === false || Date.now() - Date.parse(c.at) > hours * 3600 * 1000;
    return h`<tr class="${gone ? 'pdf-gone' : ''}">
      <td class="when">${fmtStamp(c.at)}</td>
      <td title="${c.names ?? c.file}"><b>${c.lead ?? (p ? p.name : c.file)}</b>${c.route || c.hotel ? h`<small class="sub">${[c.route, c.hotel].filter(Boolean).join(' · ')}</small>` : ''}</td>
      <td class="mono">${c.ref ?? (p ? p.ref : '—')}</td>
      <td>${HISTORY_KIND[c.type] ?? (p ? p.kind : '—')}</td>
      <td>${c.travel ? fmtDate(c.travel) : p ? p.date : '—'}</td>
      <td>${c.byName ?? byLabel(c.by)}</td>
      <td class="num actions">
        ${gone
          ? h`<span class="gone-note" title="PDFs are deleted ${hours} hours after they are made">PDF deleted after ${hours} h</span>`
          : h`<button class="btn ghost small" type="button" data-hopen="${c.key}">Open</button>
        <a class="btn ghost small" href="${copyUrl(c, true)}" download="${c.file}">Download</a>`}
        ${c.canDelete ? h`<button class="btn ghost small danger" type="button" data-hdel="${c.key}" data-name="${c.file}">Delete</button>` : ''}
      </td>
    </tr>`;
  });
  put($('#historyTable'), h`<table class="history"><thead><tr><th>Made</th><th>Customer</th><th>PNR / Conf. no.</th><th>Type</th><th>Travel</th><th>By</th><th class="num"><span class="sr">Actions</span></th></tr></thead><tbody>${rows}</tbody></table>`);
}

async function openCopy(key) {
  busy('Opening the copy…');
  try {
    const m = await get(`/api/copy?key=${encodeURIComponent(key)}&what=meta`);
    const ck = await api('/api/check', { job: m.job, text: '' });
    const doc = { id: null, file: m.source?.file ?? null, reader: 'history', job: m.job, unused: [], problems: ck.problems, check: ck.check, made: { at: m.made ?? m.at, byName: m.byName ?? m.by, source: m.source ?? {} } };
    const result = { key: m.key, name: m.file, report: m.report, ok: m.ok, sample: m.sample, canDelete: m.canDelete, by: m.by, byName: m.byName, at: m.made ?? m.at, fromHistory: true };
    dropSource();
    loaded(doc, { request: m.request, result });
  } catch (e) {
    if (!e.handled) put($('#historyError'), alertBox('bad', e.message));
  } finally {
    idle();
  }
}

async function deleteFromHistory(key, name) {
  if (!window.confirm(`Delete ${name} from the History? This cannot be undone.`)) return;
  try {
    await api('/api/copy-delete', { key });
    state.history.items = state.history.items.filter((x) => x.key !== key);
    renderHistory();
    toast('Copy deleted.');
  } catch (e) {
    if (!e.handled) put($('#historyError'), alertBox('bad', e.message));
  }
}

function onHistoryClick(e) {
  const open = e.target.closest('[data-hopen]');
  if (open) return openCopy(open.dataset.hopen);
  const del = e.target.closest('[data-hdel]');
  if (del) return deleteFromHistory(del.dataset.hdel, del.dataset.name);
  return null;
}

// ---------------------------------------------------------------- wiring

// On the website, the PDF reader and the copy maker go to sleep after some idle minutes, and the
// first request then waits seconds for them to start. They are woken as the page opens and again
// when a file is about to be chosen, so nobody waits for that.
let warmedAt = 0;
function warmUp() {
  if (!WEB || Date.now() - warmedAt < 2 * 60 * 1000) return;
  warmedAt = Date.now();
  for (const url of ['/api/pdf?warm', '/api/render?warm']) {
    fetch(url, { headers: { 'X-Requested-With': 'bnt' }, cache: 'no-store' }).catch(() => {});
  }
}

function wire() {
  const drop = $('#drop');
  $('#file').addEventListener('change', (e) => readFile(e.target.files[0]));
  $('#file').addEventListener('click', warmUp);
  window.addEventListener('dragenter', warmUp);
  window.addEventListener('focus', warmUp);
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      $('#file').click();
    }
  });
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!$('#startView').hidden) drop.classList.add('over');
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) drop.classList.remove('over');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    if ($('#startView').hidden) return;
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length > 1) toast('Drop one file at a time.');
    else readFile(files[0]);
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-settings]')) openSettings();
    const close = e.target.closest('[data-close]');
    if (close) close.closest('dialog').close();
    if (!e.target.closest('#userMenu')) $('#userMenu').open = false;
  });
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#saveCompany').addEventListener('click', saveCompany);
  $('#saveKey').addEventListener('click', saveKey);
  $('#apiKey').addEventListener('keydown', (e) => e.key === 'Enter' && saveKey());
  $('#checkKey').addEventListener('click', checkKey);
  $('#removeKey').addEventListener('click', removeKey);

  // The booking screen.
  $('#optionsPanel').addEventListener('input', updateMake);
  $('#optionsPanel').addEventListener('change', updateMake);
  $('#editForm').addEventListener('input', onFormInput);
  $('#editForm').addEventListener('change', onFormInput);
  $('#editForm').addEventListener('click', onFormClick);
  // Its own attribute: every form field carries data-kind (text, select…), so a click in a field must
  // never count as choosing the kind of booking (that wiped the booking on 16 Dec 2026).
  $('#kindPick').addEventListener('click', (e) => {
    const pick = e.target.closest('[data-booking]');
    if (pick && state.job) startManual(pick.dataset.booking);
  });
  $('#make').addEventListener('click', makeCopy);
  $('#workView').addEventListener('click', (e) => {
    if (e.target.closest('[data-undo-all]')) undoAll();
    if (e.target.closest('[data-make]')) makeCopy();
  });
  document.addEventListener('keydown', (e) => {
    if (state.view === 'work' && (e.ctrlKey || e.metaKey) && e.key === 'Enter' && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      makeCopy();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (unsaved()) e.preventDefault();
  });
  $('#panelSwitch').addEventListener('click', (e) => {
    const b = e.target.closest('[data-panel]');
    if (!b || state.panel === b.dataset.panel) return;
    state.panel = b.dataset.panel;
    renderCopy();
  });
  $('#againClaude').addEventListener('click', readAgainWithClaude);
  $('#editJson').addEventListener('click', openEditor);
  $('#applyJson').addEventListener('click', applyJson);
  $('#startOver').addEventListener('click', () => okToLeave() && startNew());
  $('#newCopyBtn').addEventListener('click', () => okToLeave() && startNew());
  $('#openPdf').addEventListener('click', () => openOutput('open'));
  $('#showFolder').addEventListener('click', () => openOutput('folder'));

  // The website only.
  $('#madeBy').addEventListener('change', saveMadeBy);
  $('#adminBtn').addEventListener('click', () => okToLeave() && showLogin());
  $('#loginBack').addEventListener('click', backToWork);
  $('#loginForm').addEventListener('submit', login);
  $('#historyBtn').addEventListener('click', () => okToLeave() && openHistory());
  let searchTimer = null;
  $('#historySearch').addEventListener('input', () => {
    renderHistory();
    // With booking records, the server searches all of them once typing stops.
    clearTimeout(searchTimer);
    if (state.status?.records) searchTimer = setTimeout(() => loadHistory(true), 350);
  });
  $('#historyRefresh').addEventListener('click', () => loadHistory(true));
  $('#historyMore').addEventListener('click', () => loadHistory(false));
  $('#historyTable').addEventListener('click', onHistoryClick);
  $('#deleteCopy').addEventListener('click', deleteCurrentCopy);
  $('#passwordBtn').addEventListener('click', () => openPassword(false));
  $('#passwordForm').addEventListener('submit', savePassword);
  const pwDialog = $('#passwordDlg');
  pwDialog.addEventListener('cancel', (e) => forcedPassword && e.preventDefault());
  pwDialog.addEventListener('close', () => forcedPassword && setTimeout(() => openPassword(true), 0));
  $('#signOutBtn').addEventListener('click', signOut);
  $('#accountsBtn').addEventListener('click', openAccounts);
  $('#addForm').addEventListener('submit', addAccount);
  $('#accountsTable').addEventListener('click', onAccountsClick);
  $('#accountsTable').addEventListener('change', (e) => {
    const sel = e.target.closest('[data-role]');
    if (sel) accountAction('role', sel.dataset.role, { role: sel.value });
  });
  $('#accountsMsg').addEventListener('click', copyText);
}

async function start() {
  document.body.dataset.mode = MODE;
  wire();
  if (!WEB) {
    show('start');
    startPing();
    try {
      await loadStatus();
    } catch (e) {
      put($('#readError'), alertBox('bad', e.message));
    }
    return;
  }
  // No sign-in to make a copy: straight to the file, with the name this browser remembers.
  loadMadeBy();
  show('start');
  warmUp();
  try {
    await loadStatus();
    if (state.status.user?.mustChange) openPassword(true);
  } catch (e) {
    if (!e.handled) put($('#readError'), alertBox('bad', e.message));
  }
}

start();
