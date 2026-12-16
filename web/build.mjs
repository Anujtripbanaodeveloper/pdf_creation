#!/usr/bin/env node
/*
 * Builds the website's static files into web/dist (Vercel runs this: vercel.json buildCommand).
 * The page is the PC window's page (app/ui), switched to web mode: people sign in, and there is
 * no token. Logos, fonts and the icon are copied next to it. Only these files are public; the
 * functions in api/ answer everything else, and only to signed-in people.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'web', 'dist');
const from = (...p) => path.join(ROOT, ...p);
const to = (...p) => path.join(DIST, ...p);

function copy(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

fs.rmSync(DIST, { recursive: true, force: true });

let html = fs.readFileSync(from('app', 'ui', 'index.html'), 'utf8');
const before = html;
html = html.replace('<meta name="mode" content="local">', '<meta name="mode" content="web">').replace(/\s*<meta name="token"[^>]*>/, '');
if (html === before || html.includes('{{TOKEN}}') || !html.includes('content="web"')) throw new Error('web/build.mjs: index.html no longer has the mode and token lines it expects.');
fs.mkdirSync(DIST, { recursive: true });
fs.writeFileSync(to('index.html'), html);

for (const f of ['app.js', 'app.css']) copy(from('app', 'ui', f), to('ui', f));
for (const f of fs.readdirSync(from('logos')).filter((n) => n.endsWith('.png'))) copy(from('logos', f), to('logos', f));
for (const f of ['Inter.ttf', 'RobotoMono.ttf']) copy(from('assets', 'fonts', f), to('fonts', f));
copy(from('app', 'icon.ico'), to('favicon.ico'));
fs.writeFileSync(to('robots.txt'), 'User-agent: *\nDisallow: /\n');

const files = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else files.push(path.relative(DIST, p).replaceAll('\\', '/'));
  }
};
walk(DIST);
console.log(`web/dist: ${files.length} files (${files.join(', ')})`);
