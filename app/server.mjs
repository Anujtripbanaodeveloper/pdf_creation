#!/usr/bin/env node
/*
 * The Customer Copy window: a small web server on this PC only (127.0.0.1), shown in an Edge app
 * window. The desktop shortcut runs app/start.vbs, which runs `node app/server.mjs --open`.
 *
 *   node app/server.mjs [--open] [--stay]
 *
 * The page (app/ui) reads screenshots, Word files and text by itself. A PDF comes here to be read by
 * app/readers/builtin.py and is deleted at once. render.mjs then makes the copy into output/, as
 * the command line does.
 *
 * Safety: requests are served only when their Host is 127.0.0.1 or localhost on this port (so no
 * website can reach the server through DNS tricks), and every API call must carry the token written
 * into the page, which other websites cannot read. The server stops two minutes after the last
 * window closes (--stay keeps it running).
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { companyStatus, findBrowser, findPython, JobError, renderJob, ROOT } from '../render.mjs';
import { verifyPdfJs } from '../web/server/verify.mjs';
import { VENDOR } from '../web/vendor.mjs';
import { buildRequest, DAY_MS, KEEP_PDF_DAYS, OptionsError, pageStatus, PROFILE_FIELDS } from './options.mjs';
import { problemsIn } from './ui/check.js';

const APP = 'bookntravel-customer-copy';
const PORTS = [4317, 4318, 4319, 4320, 4321];
const DATA = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'BookNtravel Customer Copy');
const STATE = path.join(DATA, 'server.json');
const LOG = path.join(DATA, 'server.log');
const PROFILES = path.join(ROOT, 'config', 'profiles.json');
const OUTPUT = path.join(ROOT, 'output');
// Files older than 5 days are deleted from these, at the top level only: output/samples stays.
const SWEPT = [path.join(ROOT, 'inbox'), OUTPUT, path.join(ROOT, 'work', 'previews')];
const TOKEN = crypto.randomBytes(24).toString('hex');
const IDLE_MS = 2 * 60 * 1000;
const MAX_PDF = 30 * 1024 * 1024;
const MAX_JSON = 2 * 1024 * 1024;
const PLACEHOLDER = { address: 'ADDRESS', phone: 'PHONE', email: 'EMAIL', website: 'WEBSITE', gstin: 'GSTIN', emergency: 'EMERGENCY' };
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.gz': 'application/octet-stream',
};
const CSP = "default-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

fs.mkdirSync(DATA, { recursive: true });
function log(...parts) {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${parts.join(' ')}\n`);
  } catch {
    // logging must never stop the window
  }
}

/** A problem the person using the window can act on; shown as it is. */
class UserError extends Error {}

let lastSeen = Date.now();
let busy = 0;

/** Keeps the server from stopping while run() works. */
async function working(run) {
  busy += 1;
  try {
    return await run();
  } finally {
    busy -= 1;
  }
}

// ---------------------------------------------------------------- keeping and settings

/** Deletes the supplier files and copies that arrived more than 5 days ago. */
function sweepOldFiles() {
  const limit = Date.now() - KEEP_PDF_DAYS * DAY_MS;
  let deleted = 0;
  for (const dir of SWEPT) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      try {
        const { birthtimeMs, mtimeMs } = fs.statSync(file);
        // When it arrived: a file copied in keeps its old date, so the later of created and changed.
        if (Math.max(birthtimeMs, mtimeMs) > limit) continue;
        fs.rmSync(file);
        deleted += 1;
      } catch {
        // open in a PDF viewer: the next sweep deletes it
      }
    }
  }
  if (deleted) log('deleted, older than', KEEP_PDF_DAYS, 'days:', deleted);
}

function saveCompany(body) {
  const profiles = JSON.parse(fs.readFileSync(PROFILES, 'utf8'));
  const { key } = companyStatus(null, profiles);
  for (const field of PROFILE_FIELDS) {
    if (!(field in body)) continue;
    const value = String(body[field] ?? '').trim().slice(0, 300);
    if (field === 'name' && !value) throw new UserError('The company name cannot be empty.');
    profiles[key][field] = value || (PLACEHOLDER[field] ? `{{${key}_${PLACEHOLDER[field]}}}` : '');
  }
  fs.writeFileSync(PROFILES, `${JSON.stringify(profiles, null, 2)}\n`);
  return pageStatus();
}

// ---------------------------------------------------------------- reading a PDF

let python = null;

/** A PDF → what a reader made of it, its text and its words with their places (or its pages as pictures). */
async function readPdf(bytes) {
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new UserError('This file is not a PDF.');
  python ??= findPython();
  if (!python) throw new UserError('Python with pdfplumber is needed to read PDFs, and it was not found on this PC. Paste a screenshot instead.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-'));
  const file = path.join(dir, 'ticket.pdf');
  try {
    fs.writeFileSync(file, bytes);
    const args = ['-I', path.join(ROOT, 'app', 'readers', 'builtin.py'), file, '--logos', path.join(ROOT, 'assets', 'airlines')];
    const answer = await new Promise((resolve, reject) => {
      execFile(python, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: ROOT, windowsHide: true, timeout: 90_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    return JSON.parse(answer);
  } catch (e) {
    log('reading a PDF failed', e.code ?? e.name);
    throw new UserError('This PDF could not be read. Paste a screenshot of it instead.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- making the copy

let queue = Promise.resolve();

/** One copy at a time. */
function inTurn(run) {
  const mine = queue.then(run);
  queue = mine.catch(() => {});
  return mine;
}

async function makeCopy({ job, request }) {
  const problems = problemsIn(job);
  if (problems.length) throw new UserError(problems.map((p) => p.text).join(' '));
  const company = companyStatus();
  const result = await inTurn(() => renderJob({ ...job, request: buildRequest(request, company, job) }, { sample: company.gaps.length > 0, verifier: verifyPdfJs }));
  const name = path.basename(result.file);
  log('copy made', result.ok === false ? 'VERIFY FAILED' : 'ok');
  return { name, pdf: `/files/${encodeURIComponent(name)}?t=${TOKEN}&v=${Date.now()}`, report: result.report, ok: result.ok, sample: result.sample };
}

function openFile({ name, how }) {
  const file = path.join(OUTPUT, path.basename(String(name ?? '')));
  if (!name || !fs.existsSync(file)) throw new UserError('That file is no longer in the output folder.');
  spawn('explorer.exe', [how === 'folder' ? `/select,"${file}"` : `"${file}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
  return { ok: true };
}

// ---------------------------------------------------------------- http

function send(res, code, type, body, headers = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
}
const text = (res, code, message) => send(res, code, 'text/plain; charset=utf-8', message);
const json = (res, code, data, headers) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(data), headers);

/** A file inside dir, and never outside it. */
function sendFile(res, dir, name, headers = {}) {
  const file = path.resolve(dir, name);
  if (!file.startsWith(dir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    text(res, 404, 'Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ...headers });
  fs.createReadStream(file).pipe(res);
}

function sendPage(res) {
  const html = fs.readFileSync(path.join(ROOT, 'app', 'ui', 'index.html'), 'utf8').replace('{{TOKEN}}', TOKEN);
  send(res, 200, MIME['.html'], html, { 'Content-Security-Policy': CSP, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
}

/** The page's own files, open to any request: they hold nothing private. True when it answered. */
function sendPublic(res, pathname) {
  if (pathname === '/') sendPage(res);
  else if (pathname === '/hello') json(res, 200, { app: APP });
  else if (pathname.startsWith('/ui/')) sendFile(res, path.join(ROOT, 'app', 'ui'), pathname.slice(4));
  else if (pathname.startsWith('/logos/')) sendFile(res, path.join(ROOT, 'logos'), pathname.slice(7));
  else if (pathname === '/favicon.ico') sendFile(res, path.join(ROOT, 'app'), 'icon.ico');
  else if (VENDOR[pathname.slice(1)]) sendFile(res, ROOT, VENDOR[pathname.slice(1)], { 'Cache-Control': 'public, max-age=31536000, immutable' });
  else return false;
  return true;
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new UserError(`The file is too large (${Math.round(limit / 1024 / 1024)} MB at most).`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function jsonBody(req) {
  const body = await readBody(req, MAX_JSON);
  try {
    return JSON.parse(body.toString('utf8') || '{}');
  } catch {
    throw new UserError('Bad request.');
  }
}

const ROUTES = {
  'POST /api/ping': async () => ({ ok: true }),
  'GET /api/status': async () => pageStatus(),
  'POST /api/pdf': (req) => working(async () => readPdf(await readBody(req, MAX_PDF))),
  'POST /api/render': (req) => working(async () => makeCopy(await jsonBody(req))),
  'POST /api/open': async (req) => openFile(await jsonBody(req)),
  'POST /api/company': async (req) => saveCompany(await jsonBody(req)),
};

async function handle(req, res, port) {
  lastSeen = Date.now();
  const host = String(req.headers.host ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return text(res, 403, 'Forbidden');
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return text(res, 400, 'Bad request');
  }
  if (req.method === 'GET' && sendPublic(res, pathname)) return undefined;
  // Everything below belongs to the page this server served, which carries the token.
  if ((req.headers['x-token'] ?? url.searchParams.get('t')) !== TOKEN) return json(res, 403, { error: 'This window has expired. Close it and open the Customer Copy shortcut again.' });
  if (req.method === 'GET' && pathname.startsWith('/files/')) return sendFile(res, OUTPUT, pathname.slice(7), { 'Cache-Control': 'no-store', 'Content-Disposition': 'inline' });
  if (req.method === 'GET' && pathname === '/api/clear') return json(res, 200, { ok: true }, { 'Clear-Site-Data': '"cache"' });
  const route = ROUTES[`${req.method} ${pathname}`];
  if (!route) return text(res, 404, 'Not found');
  try {
    return json(res, 200, await route(req));
  } catch (e) {
    if (e instanceof UserError || e instanceof OptionsError) return json(res, 400, { error: e.message });
    if (e instanceof JobError) return json(res, 422, { error: `The copy was not made: ${e.message}` });
    log('error', req.method, pathname, e.stack ?? String(e));
    return json(res, 500, { error: `Something went wrong: ${e.message}` });
  }
}

// ---------------------------------------------------------------- start

async function alive(port) {
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/hello`, { signal: AbortSignal.timeout(1500) });
    return (await answer.json()).app === APP;
  } catch {
    return false;
  }
}

function listen() {
  return new Promise((resolve, reject) => {
    const attempt = (i) => {
      if (i >= PORTS.length) {
        reject(new Error(`No free port for the window (${PORTS[0]}-${PORTS.at(-1)}).`));
        return;
      }
      const server = http.createServer((req, res) => {
        handle(req, res, PORTS[i]).catch((e) => {
          log('request failed', e.stack ?? String(e));
          res.destroy();
        });
      });
      server.once('error', (e) => (e.code === 'EADDRINUSE' ? attempt(i + 1) : reject(e)));
      server.listen(PORTS[i], '127.0.0.1', () => resolve(PORTS[i]));
    };
    attempt(0);
  });
}

function openWindow(port) {
  const args = [`--app=http://127.0.0.1:${port}/`, `--user-data-dir=${path.join(DATA, 'window')}`, '--no-first-run', '--no-default-browser-check', '--start-maximized'];
  spawn(findBrowser(), args, { detached: true, stdio: 'ignore' }).unref();
}

/** The port of a server that is already running, or null. */
async function runningPort() {
  try {
    const { port } = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    return (await alive(port)) ? port : null;
  } catch {
    return null;
  }
}

function stopWhenIdle() {
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    // After the PC sleeps, give the window a moment to ping before deciding it has closed.
    if (now - lastTick > 60_000) lastSeen = now;
    lastTick = now;
    if (busy || now - lastSeen <= IDLE_MS) return;
    log('no window for 2 minutes: stopping');
    process.exit(0);
  }, 15_000);
}

async function main() {
  const open = process.argv.includes('--open');
  const running = await runningPort();
  if (running) {
    if (open) openWindow(running);
    else console.log(`Already running: http://127.0.0.1:${running}/`);
    return;
  }
  const port = await listen();
  sweepOldFiles();
  setInterval(sweepOldFiles, 60 * 60 * 1000).unref();
  fs.writeFileSync(STATE, JSON.stringify({ port, pid: process.pid }));
  log('started on port', port);
  console.log(`Customer Copy window: http://127.0.0.1:${port}/`);
  if (open) openWindow(port);
  if (!process.argv.includes('--stay')) stopWhenIdle();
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
