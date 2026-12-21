#!/usr/bin/env node
/*
 * Runs the website on this PC for testing, the way Vercel runs it: the static files of web/dist,
 * api/app.mjs and api/render.mjs as fetch handlers, api/pdf.py in a local Python server, and the
 * rewrites and headers of vercel.json. PDFs are printed with Edge instead of @sparticuz/chromium.
 *
 *   node web/build.mjs
 *   node --env-file=<file> web/dev.mjs [--port 4400]      then open http://localhost:4400/
 *
 * The env file needs SESSION_SECRET and BLOB_READ_WRITE_TOKEN. The Blob store is the real one:
 * test only with made-up bookings, and delete test accounts and copies afterwards. Not uploaded
 * to Vercel (.vercelignore).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findPython } from '../render.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'web', 'dist');
const argAt = process.argv.indexOf('--port');
const PORT = argAt > 0 ? Number(process.argv[argAt + 1]) : 4400;
const PY_PORT = PORT + 1;
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };

for (const v of ['SESSION_SECRET', 'BLOB_READ_WRITE_TOKEN']) {
  if (!process.env[v]) {
    console.error(`${v} is not set: pass an env file with --env-file.`);
    process.exit(2);
  }
}
if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('Run node web/build.mjs first.');
  process.exit(2);
}

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const app = (await import('../api/app.mjs')).default;
const render = (await import('../api/render.mjs')).default;

// vercel.json `source` patterns (path-to-regexp) for the forms used there: /api/:name(a|b), /(.*), /x.
function pattern(source) {
  const re = source
    .replace(/[.]/g, '\\.')
    .replace(/:(\w+)\(([^)]*)\)/g, '(?<$1>$2)')
    .replace(/:(\w+)/g, '(?<$1>[^/]+)');
  return new RegExp(`^${re}$`);
}
const rewrites = (config.rewrites ?? []).map((r) => ({ re: pattern(r.source), destination: r.destination }));
const headerRules = (config.headers ?? []).map((r) => ({ re: pattern(r.source), headers: r.headers }));

// The Python reader, as Vercel would run api/pdf.py.
const PY = `
import importlib.util, sys
from http.server import ThreadingHTTPServer
spec = importlib.util.spec_from_file_location("pdf_api", sys.argv[2])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), mod.handler).serve_forever()
`;
const python = spawn(findPython(), ['-I', '-c', PY, String(PY_PORT), path.join(ROOT, 'api', 'pdf.py')], { stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
process.on('exit', () => python.kill());

async function toRequest(req, url) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) headers.append(k, x);
  }
  headers.set('x-forwarded-host', req.headers.host ?? '');
  headers.set('x-forwarded-proto', 'http');
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
  return new Request(url, { method: req.method, headers, body });
}

async function respond(res, response, extra) {
  const headers = { ...extra };
  response.headers.forEach((v, k) => {
    if (k !== 'set-cookie') headers[k] = v;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

async function toPython(req, res, url, extra) {
  const request = await toRequest(req, url);
  const r = await fetch(`http://127.0.0.1:${PY_PORT}${url.pathname}${url.search}`, { method: req.method, headers: request.headers, body: request.body ? Buffer.from(await request.arrayBuffer()) : undefined });
  await respond(res, r, extra);
}

function staticFile(res, pathname, extra) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const file = path.join(DIST, rel);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain', ...extra });
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', ...extra });
  return fs.createReadStream(file).pipe(res);
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const extra = {};
    for (const rule of headerRules) if (rule.re.test(url.pathname)) for (const h of rule.headers) extra[h.key] = h.value;
    let target = url;
    for (const r of rewrites) {
      const m = r.re.exec(url.pathname);
      if (m) {
        const dest = new URL(r.destination.replace(/:(\w+)/g, (_, n) => m.groups[n]), url);
        for (const [k, v] of url.searchParams) dest.searchParams.append(k, v);
        target = dest;
        break;
      }
    }
    if (target.pathname === '/api/pdf') return await toPython(req, res, target, extra);
    if (target.pathname === '/api/app') return await respond(res, await app.fetch(await toRequest(req, target)), extra);
    if (target.pathname === '/api/render') return await respond(res, await render.fetch(await toRequest(req, target)), extra);
    if (target.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    return staticFile(res, target.pathname, extra);
  } catch (e) {
    console.error('dev server:', e);
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    return res.end('dev server error');
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Website (test): http://localhost:${PORT}/  (Python reader on ${PY_PORT})`));
