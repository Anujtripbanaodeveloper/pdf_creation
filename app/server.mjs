#!/usr/bin/env node
/*
 * The Customer Copy window: a small web server on this PC only (127.0.0.1), shown in an Edge app
 * window. The desktop shortcut runs app/start.vbs, which runs `node app/server.mjs --open`.
 *
 *   node app/server.mjs [--open] [--stay]
 *
 * Flow: the supplier file is saved to inbox/ and read, by a built-in reader (free; readers/builtin.py)
 * or, once an API key is connected, by Claude. Without Claude, a file no reader knows opens with an
 * empty booking for the person to type in. The person checks the details, picks the logo and the
 * price, and render.mjs builds the customer copy into output/, as the command line does.
 *
 * Safety: requests are served only when their Host is 127.0.0.1 or localhost on this port (so no
 * website can reach the server through DNS tricks), and every API call must carry the token
 * written into the page, which other websites cannot read. The API key is kept in the user's
 * AppData folder, never in the project folder. The server stops two minutes after the last window
 * closes (--stay keeps it running).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { renderJob, companyStatus, JobError, ROOT, findPython, findBrowser } from '../render.mjs';
import { readWithClaude, checkConnection, credentialSource, ReaderError, MODEL } from './readers/claude.mjs';
import { DOCX_MIME, DocxError, docxText } from './readers/docx.mjs';
import { blankJob, validateJob, crossCheck } from './readers/check.mjs';
import { buildRequest, OptionsError } from './options.mjs';

const APP = 'bookntravel-customer-copy';
const PORTS = [4317, 4318, 4319, 4320, 4321];
const DATA = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'BookNtravel Customer Copy');
const SETTINGS = path.join(DATA, 'settings.json');
const STATE = path.join(DATA, 'server.json');
const LOG = path.join(DATA, 'server.log');
const UI = path.join(ROOT, 'app', 'ui');
const INBOX = path.join(ROOT, 'inbox');
const OUTPUT = path.join(ROOT, 'output');
const PREVIEWS = path.join(ROOT, 'work', 'previews');
const TOKEN = crypto.randomBytes(24).toString('hex');
const IDLE_MS = 2 * 60 * 1000;
// Supplier files in inbox/ and copies in output/ are deleted 5 hours after they arrive (the user's
// rule, 16 Dec 2026), when the window starts and every 10 minutes while it runs. Only files at the
// top of those folders: output/samples keeps the made-up examples.
const KEEP_HOURS = 5;
const MAX_UPLOAD = 30 * 1024 * 1024;
const PROFILE_FIELDS = ['name', 'address', 'phone', 'email', 'website', 'gstin', 'emergency', 'footer_note'];
const PLACEHOLDER = { address: 'ADDRESS', phone: 'PHONE', email: 'EMAIL', website: 'WEBSITE', gstin: 'GSTIN', emergency: 'EMERGENCY' };
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};
const UPLOAD_TYPES = { '.pdf': 'application/pdf', '.docx': DOCX_MIME, '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

fs.mkdirSync(DATA, { recursive: true });
const log = (...parts) => {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${parts.join(' ')}\n`);
  } catch {
    // logging must never stop the window
  }
};

/** A problem the person using the window can act on; shown as it is. */
class UserError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

let lastSeen = Date.now();
let busy = 0;
const docs = new Map();

// ---------------------------------------------------------------- settings and status

function settings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  } catch {
    return {};
  }
}

const profilesFile = () => path.join(ROOT, 'config', 'profiles.json');

function status() {
  const company = companyStatus();
  const p = JSON.parse(fs.readFileSync(profilesFile(), 'utf8'))[company.key];
  const details = Object.fromEntries(PROFILE_FIELDS.map((f) => [f, typeof p[f] === 'string' && !p[f].includes('{{') ? p[f] : '']));
  const source = credentialSource(settings().apiKey);
  return {
    mode: 'local',
    company: { ...company, details, logos: company.logos.map((l) => ({ ...l, url: `/logos/${encodeURIComponent(path.basename(l.file))}` })) },
    sample: company.gaps.length > 0,
    claude: { connected: Boolean(source), source, model: MODEL },
    keepHours: KEEP_HOURS,
  };
}

/** Deletes the files in inbox/ and output/ that arrived more than 5 hours ago. */
function sweepOldFiles() {
  const limit = Date.now() - KEEP_HOURS * 60 * 60 * 1000;
  let n = 0;
  for (const dir of [INBOX, OUTPUT]) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile()) continue;
      const file = path.join(dir, e.name);
      try {
        const st = fs.statSync(file);
        // When it arrived: a file copied in keeps its old date, so the later of created and changed.
        if (Math.max(st.birthtimeMs, st.mtimeMs) > limit) continue;
        fs.rmSync(file);
        n += 1;
      } catch {
        // open in a PDF viewer: the next sweep deletes it
      }
    }
  }
  if (n) log('deleted after 5 hours:', n, n === 1 ? 'file' : 'files');
}

function saveCompany(body) {
  const file = profilesFile();
  const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
  const key = companyStatus().key;
  const p = profiles[key];
  for (const f of PROFILE_FIELDS) {
    if (!(f in body)) continue;
    const v = String(body[f] ?? '').trim().slice(0, 300);
    if (f === 'name' && !v) throw new UserError('The company name cannot be empty.');
    p[f] = v || (PLACEHOLDER[f] ? `{{${key}_${PLACEHOLDER[f]}}}` : '');
  }
  fs.writeFileSync(file, `${JSON.stringify(profiles, null, 2)}\n`);
  return status();
}

function saveKey(body) {
  const s = settings();
  const key = String(body.key ?? '').trim();
  if (key) {
    if (!/^sk-ant-[\w-]{20,}$/.test(key)) throw new UserError('That does not look like a Claude API key. Keys start with sk-ant-.');
    s.apiKey = key;
  } else delete s.apiKey;
  fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2));
  return status();
}

// ---------------------------------------------------------------- reading a supplier file

function saveUpload(name, bytes) {
  const ext = path.extname(name).toLowerCase();
  const mime = UPLOAD_TYPES[ext];
  if (ext === '.doc') throw new UserError('Old Word files (.doc) cannot be read. Open it in Word and save it as .docx or PDF.');
  if (!mime) throw new UserError('Choose a PDF, a Word file (.docx) or a photo (JPG or PNG).');
  if (!bytes.length) throw new UserError('The file is empty.');
  if (mime === 'application/pdf' && bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new UserError('This file is not a PDF, although its name ends in .pdf.');
  if (mime === DOCX_MIME && bytes.subarray(0, 2).toString('latin1') !== 'PK') throw new UserError('This is not a Word (.docx) file. Old .doc files: save them as .docx or PDF.');
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const safe = path.basename(name).replace(/[^\w.\-() ]+/g, '_').slice(-80);
  fs.mkdirSync(INBOX, { recursive: true });
  const file = path.join(INBOX, `${stamp}_${safe}`);
  fs.writeFileSync(file, bytes);
  const doc = { id: crypto.randomUUID(), path: file, mime, name: path.basename(name) };
  docs.set(doc.id, doc);
  return doc;
}

let pythonExe = null;

function python(script, args) {
  const py = (pythonExe ??= findPython());
  if (!py) throw new UserError('Python with pdfplumber is needed to read PDFs, and it was not found on this PC.');
  const r = spawnSync(py, ['-I', path.join(ROOT, 'app', 'readers', script), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: ROOT, windowsHide: true });
  try {
    return JSON.parse(r.stdout);
  } catch {
    log('python failed', script, r.stderr);
    throw new Error(`The ${script} step failed: ${(r.stderr || 'no output').trim().split('\n').pop()}`);
  }
}

/** A Word file's text, once: Claude reads it, and the checks compare the booking with it. */
function wordText(doc) {
  if (doc.words === undefined) {
    try {
      doc.words = docxText(fs.readFileSync(doc.path));
    } catch (e) {
      if (e instanceof DocxError) throw new UserError(e.message);
      throw e;
    }
  }
  return doc.words;
}

async function read(doc, { useClaude = false } = {}) {
  let result = null;
  let builtinReason = null;
  if (doc.mime === 'application/pdf' && !useClaude) {
    // One Python run gives the reader's answer and the text the checks need (two runs took a second more).
    const r = python('builtin.py', [doc.path, '--logos', path.join(ROOT, 'assets', 'airlines'), '--text']);
    if (typeof r.text === 'string') doc.pdfText = r.text;
    if (r.ok) result = { reader: 'built-in', layout: r.layout, job: r.job, unused: r.unused ?? [] };
    else builtinReason = r.reason;
  }
  if (!result) {
    const key = settings().apiKey;
    if (!credentialSource(key) && !useClaude) {
      // No reader knows the file and Claude is not connected: it opens beside an empty booking.
      result = { reader: 'manual', job: blankJob(), unused: [] };
    } else {
      if (!credentialSource(key)) throw new UserError('Claude is not connected: add the API key in Settings.', { needsClaude: true });
      const r = await readWithClaude({ ...doc, text: doc.mime === DOCX_MIME ? wordText(doc) : null }, key, ROOT);
      log('claude read', JSON.stringify(r.usage ?? {}));
      result = { reader: 'claude', job: r.job, unused: [] };
    }
  }
  const job = result.job;
  if (String(job.type ?? '').toUpperCase() === 'OTHER') {
    throw new UserError(`This does not look like a flight ticket or a hotel voucher (${job._report?.detected_type ?? 'unknown document'}).`);
  }
  if (doc.mime === 'application/pdf') doc.pdfText ??= python('pdftext.py', [doc.path]).text;
  const text = doc.mime === 'application/pdf' ? doc.pdfText : doc.mime === DOCX_MIME ? wordText(doc) : '';
  doc.job = job;
  doc.text = text;
  return {
    id: doc.id,
    file: doc.name,
    reader: result.reader,
    layout: result.layout ?? null,
    builtinReason,
    job,
    text: doc.mime === DOCX_MIME ? text : undefined, // a Word file is shown as its text
    unused: result.unused,
    problems: validateJob(job),
    check: crossCheck(job, text),
  };
}

// ---------------------------------------------------------------- making the copy

let queue = Promise.resolve();
const serial = (fn) => {
  const p = queue.then(fn);
  queue = p.catch(() => {});
  return p;
};

async function makeCopy(body) {
  // The page sends the job it shows (it may have been edited, or opened from a job file).
  const source = body.job ?? docs.get(body.id)?.job;
  if (!source) throw new UserError('Choose the supplier file again: this window was opened before the last restart.');
  const job = structuredClone(source);
  const problems = validateJob(job);
  if (problems.length) throw new UserError(`The booking data has problems: ${problems.join(' ')}`);
  const company = companyStatus();
  try {
    job.request = buildRequest(body.request, company, job);
  } catch (e) {
    if (e instanceof OptionsError) throw new UserError(e.message);
    throw e;
  }
  busy += 1;
  try {
    const result = await serial(() => renderJob(job, { sample: company.gaps.length > 0 }));
    const name = path.basename(result.file);
    const v = Date.now();
    log('copy made', name, result.ok === false ? 'VERIFY FAILED' : 'ok');
    return {
      name,
      pdf: `/files/out/${encodeURIComponent(name)}?t=${TOKEN}&v=${v}`,
      previews: result.report.previews.map((p) => `/files/preview/${encodeURIComponent(path.basename(p))}?t=${TOKEN}&v=${v}`),
      report: result.report,
      ok: result.ok,
      sample: result.sample,
    };
  } finally {
    busy -= 1;
  }
}

function openFile(body) {
  const file = path.join(OUTPUT, path.basename(String(body.name ?? '')));
  if (!body.name || !fs.existsSync(file)) throw new UserError('That file is no longer in the output folder.');
  const args = body.how === 'folder' ? [`/select,"${file}"`] : [`"${file}"`];
  spawn('explorer.exe', args, { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
  return { ok: true };
}

// ---------------------------------------------------------------- http

function send(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(data));
}

function sendFile(res, dir, encodedName, extra = {}) {
  let name;
  try {
    name = path.basename(decodeURIComponent(encodedName));
  } catch {
    return send(res, 400, 'Bad request');
  }
  const file = path.join(dir, name);
  if (!name || name.startsWith('.') || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'Not found');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  fs.createReadStream(file).pipe(res);
}

function page(res) {
  log('window loaded');
  const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8').replace('{{TOKEN}}', TOKEN);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(html);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new UserError(`The file is too large (${Math.round(limit / 1024 / 1024)} MB at most).`));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function jsonBody(req) {
  const b = await readBody(req, 2 * 1024 * 1024);
  try {
    return JSON.parse(b.toString('utf8') || '{}');
  } catch {
    throw new UserError('Bad request.');
  }
}

async function handle(req, res, port) {
  lastSeen = Date.now();
  const host = String(req.headers.host ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, 'Forbidden');
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const p = url.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/hello') return json(res, 200, { app: APP });
      if (p === '/') return page(res);
      if (p.startsWith('/ui/')) return sendFile(res, UI, p.slice(4));
      if (p.startsWith('/logos/')) return sendFile(res, path.join(ROOT, 'logos'), p.slice(7));
      if (p === '/fonts/Inter.ttf' || p === '/fonts/RobotoMono.ttf') return sendFile(res, path.join(ROOT, 'assets', 'fonts'), p.slice(7));
      if (p === '/favicon.ico') return sendFile(res, path.join(ROOT, 'app'), 'icon.ico');
    }
    // Everything below belongs to the page this server served, which carries the token.
    const token = req.headers['x-token'] ?? url.searchParams.get('t');
    if (token !== TOKEN) return json(res, 403, { error: 'This window has expired. Close it and open the Customer Copy shortcut again.' });
    if (req.method === 'GET' && p.startsWith('/files/out/')) return sendFile(res, OUTPUT, p.slice(11), { 'Content-Disposition': 'inline' });
    if (req.method === 'GET' && p.startsWith('/files/preview/')) return sendFile(res, PREVIEWS, p.slice(15));
    if (req.method !== 'POST') return send(res, 404, 'Not found');
    switch (p) {
      case '/api/ping':
        return json(res, 200, { ok: true });
      case '/api/status':
        return json(res, 200, status());
      case '/api/read': {
        let name = 'ticket.pdf';
        try {
          name = decodeURIComponent(String(req.headers['x-filename'] ?? name));
        } catch {
          // keep the default name
        }
        const doc = saveUpload(name, await readBody(req, MAX_UPLOAD));
        busy += 1;
        try {
          return json(res, 200, await read(doc));
        } finally {
          busy -= 1;
        }
      }
      case '/api/read-claude': {
        const doc = docs.get((await jsonBody(req)).id);
        if (!doc) throw new UserError('Choose the supplier file again.');
        busy += 1;
        try {
          return json(res, 200, await read(doc, { useClaude: true }));
        } finally {
          busy -= 1;
        }
      }
      case '/api/check': {
        // After "Edit data", or for a job file: check the job, against the supplier text if there is one.
        const body = await jsonBody(req);
        const doc = body.id ? docs.get(body.id) : null;
        if (body.id && !doc) throw new UserError('Choose the supplier file again.');
        return json(res, 200, { problems: validateJob(body.job), check: crossCheck(body.job, doc?.text ?? '') });
      }
      case '/api/render':
        return json(res, 200, await makeCopy(await jsonBody(req)));
      case '/api/open':
        return json(res, 200, openFile(await jsonBody(req)));
      case '/api/company':
        return json(res, 200, saveCompany(await jsonBody(req)));
      case '/api/key':
        return json(res, 200, saveKey(await jsonBody(req)));
      case '/api/key/check':
        return json(res, 200, await checkConnection(settings().apiKey));
      default:
        return send(res, 404, 'Not found');
    }
  } catch (e) {
    if (e instanceof UserError || e instanceof ReaderError) return json(res, 400, { error: e.message, needsClaude: Boolean(e.needsClaude) });
    if (e instanceof JobError) return json(res, 422, { error: `The copy was not made: ${e.message}` });
    log('error', req.method, p, e.stack ?? String(e));
    return json(res, 500, { error: `Something went wrong: ${e.message}` });
  }
}

// ---------------------------------------------------------------- start

async function alive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/hello`, { signal: AbortSignal.timeout(1500) });
    return (await r.json()).app === APP;
  } catch {
    return false;
  }
}

function listen() {
  return new Promise((resolve, reject) => {
    const attempt = (i) => {
      if (i >= PORTS.length) return reject(new Error(`No free port for the window (${PORTS[0]}-${PORTS.at(-1)}).`));
      const server = http.createServer((req, res) => handle(req, res, PORTS[i]));
      server.once('error', (e) => (e.code === 'EADDRINUSE' ? attempt(i + 1) : reject(e)));
      server.listen(PORTS[i], '127.0.0.1', () => resolve({ server, port: PORTS[i] }));
    };
    attempt(0);
  });
}

function openWindow(port) {
  const args = [`--app=http://127.0.0.1:${port}/`, `--user-data-dir=${path.join(DATA, 'window')}`, '--no-first-run', '--no-default-browser-check', '--start-maximized'];
  spawn(findBrowser(), args, { detached: true, stdio: 'ignore' }).unref();
}

async function main() {
  const open = process.argv.includes('--open');
  const stay = process.argv.includes('--stay');
  try {
    const running = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    if (running.port && (await alive(running.port))) {
      if (open) openWindow(running.port);
      else console.log(`Already running: http://127.0.0.1:${running.port}/`);
      return;
    }
  } catch {
    // not running yet
  }
  const { port } = await listen();
  sweepOldFiles();
  setInterval(sweepOldFiles, 10 * 60 * 1000).unref();
  fs.writeFileSync(STATE, JSON.stringify({ port, pid: process.pid }));
  log('started on port', port);
  console.log(`Customer Copy window: http://127.0.0.1:${port}/`);
  if (open) openWindow(port);
  if (!stay) {
    let lastTick = Date.now();
    setInterval(() => {
      const now = Date.now();
      // After the PC sleeps, give the window a moment to ping before deciding it has closed.
      if (now - lastTick > 60_000) lastSeen = now;
      lastTick = now;
      if (!busy && now - lastSeen > IDLE_MS) {
        log('no window for 2 minutes: stopping');
        process.exit(0);
      }
    }, 15_000);
  }
}

process.on('uncaughtException', (e) => {
  log('crash', e.stack ?? String(e));
  process.exit(1);
});

main().catch((e) => {
  log('could not start', e.stack ?? String(e));
  console.error(e.message);
  process.exitCode = 1;
});
