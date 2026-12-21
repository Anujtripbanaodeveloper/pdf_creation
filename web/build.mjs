#!/usr/bin/env node
/*
 * Builds the website's static files into web/dist (Vercel runs this: vercel.json buildCommand).
 *
 * The page is the PC window's page (app/ui) in web mode. Its files go into a folder named after their
 * content, /ui/<version>/, which browsers keep for good; the page itself is always asked for again. So an
 * unchanged site loads from the browser's cache, and an update loads at once. /version.json tells a page
 * left open that a newer version is out. Only these files are public: the functions in api/ answer the rest.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VENDOR } from './vendor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'web', 'dist');
const UI = path.join(ROOT, 'app', 'ui');

const copy = (from, to) => fs.cpSync(path.join(ROOT, from), path.join(DIST, to), { recursive: true });

/** Every script the page loads as it opens: main.js and what it imports, and so on. */
function importsOf(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, name] of fs.readFileSync(path.join(UI, file), 'utf8').matchAll(/^(?:import|export)\b[^;]*? from '(\.[^']+)';/gm)) importsOf(path.posix.join(path.posix.dirname(file), name), seen);
  return seen;
}

const files = fs.readdirSync(UI, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
const hash = crypto.createHash('sha256');
for (const f of files) hash.update(path.relative(UI, f).replaceAll('\\', '/')).update(fs.readFileSync(f));
const version = hash.digest('hex').slice(0, 12);

let html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
function swap(old, now) {
  if (html.split(old).length !== 2) throw new Error(`web/build.mjs: index.html should have this once: ${old}`);
  html = html.replace(old, now);
}
// All scripts are named up front, so the browser fetches them together and not one after the other.
const preload = [...importsOf('main.js')].slice(1).map((f) => `  <link rel="modulepreload" href="/ui/${version}/${f}">\n`).join('');
swap('<meta name="mode" content="local">', '<meta name="mode" content="web">');
swap('<meta name="token" content="{{TOKEN}}">', `<meta name="version" content="${version}">`);
swap('/ui/app.css', `/ui/${version}/app.css`);
swap('  <script type="module" src="/ui/main.js"></script>', `${preload}  <script type="module" src="/ui/${version}/main.js"></script>`);

fs.rmSync(DIST, { recursive: true, force: true });
copy('app/ui', `ui/${version}`);
fs.rmSync(path.join(DIST, 'ui', version, 'index.html'));
copy('logos', 'logos');
copy('app/icon.ico', 'favicon.ico');
for (const [to, from] of Object.entries(VENDOR)) copy(from, to);
fs.writeFileSync(path.join(DIST, 'index.html'), html);
fs.writeFileSync(path.join(DIST, 'version.json'), JSON.stringify({ version }));
fs.writeFileSync(path.join(DIST, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
console.log(`web/dist: version ${version}, ${files.length} page files`);
