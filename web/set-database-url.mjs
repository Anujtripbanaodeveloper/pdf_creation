/**
 * Connects the website to its Supabase database: tests the password, saves DATABASE_URL in Vercel
 * (production, stored as a secret) and redeploys. The password is typed hidden in the terminal, so
 * it never appears in a chat, a command line or a file in the project.
 *
 *   node web/set-database-url.mjs --ref <supabase project ref> [--host aws-1-ap-south-1.pooler.supabase.com]
 *   node web/set-database-url.mjs --ref <ref> --password-file <file>     (no prompt)
 *
 * Use it after resetting the database password in Supabase (Project Settings → Database → Reset
 * database password). Needs the Vercel CLI signed in to the account that owns the website
 * (npx vercel login) and this folder linked to it (.vercel/project.json).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const ref = arg('--ref');
const host = arg('--host') ?? 'aws-1-ap-south-1.pooler.supabase.com';
if (!ref || !/^[a-z0-9]{20}$/.test(ref)) {
  console.error('Usage: node web/set-database-url.mjs --ref <supabase project ref, 20 letters> [--host <pooler host>] [--password-file <file>]');
  process.exit(2);
}

/** Reads a line without showing it (each key is hidden; Backspace works; Ctrl+C stops). */
function hidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let text = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(text);
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u0008' || ch === '\u007f') text = text.slice(0, -1);
        else if (ch >= ' ') text += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const file = arg('--password-file');
const password = (file ? fs.readFileSync(file, 'utf8') : await hidden('Supabase database password (hidden as you type or paste): ')).trim();
if (!password) {
  console.error('No password given.');
  process.exit(2);
}

// 1. The password works through the pooler (the address Vercel can reach).
const sql = postgres({ host, port: 6543, database: 'postgres', username: `postgres.${ref}`, password, prepare: false, max: 1, connect_timeout: 15, ssl: 'require', onnotice: () => {} });
try {
  await sql`select 1`;
  console.log('1/3 The password works.');
} catch (e) {
  console.error(`The database refused it (${e.code ?? e.name}). Check the password and try again; nothing was changed.`);
  process.exit(1);
} finally {
  await sql.end().catch(() => {});
}

// One command line of fixed words (npx is a .cmd on Windows, which needs the shell); never the password.
const vercel = (cmd, input) => spawnSync(['npx', '--yes', 'vercel', ...cmd].join(' '), { cwd: ROOT, input, encoding: 'utf8', shell: true, timeout: 600_000 });
const clean = (r) => `${r.stdout ?? ''}\n${r.stderr ?? ''}`.replaceAll(password, '***').replaceAll(encodeURIComponent(password), '***');

// 2. Into Vercel, from stdin: never on a command line.
const url = `postgresql://postgres.${ref}:${encodeURIComponent(password)}@${host}:6543/postgres`;
const add = vercel(['env', 'add', 'DATABASE_URL', '--environment', 'production', '--sensitive', '--force'], url);
if (add.status !== 0) {
  console.error('Vercel did not save it:', clean(add).trim().split('\n').slice(-3).join(' '));
  process.exit(1);
}
console.log('2/3 Saved in Vercel as DATABASE_URL (production, secret).');

// 3. A new deployment reads the new value.
const list = vercel(['list', '--environment', 'production', '--format', 'json']);
let latest = null;
try {
  const j = JSON.parse(list.stdout);
  latest = (j.deployments ?? j).find((d) => (d.state ?? d.readyState) === 'READY')?.url ?? null;
  if (latest && !/^[a-z0-9.-]+$/.test(latest)) latest = null;
} catch {
  // handled below
}
if (!latest) {
  console.error('Saved, but the latest deployment was not found: redeploy it in Vercel (Deployments → ⋯ → Redeploy).');
  process.exit(1);
}
console.log('    Redeploying (about a minute)…');
const re = vercel(['redeploy', latest, '--environment', 'production']);
if (re.status !== 0) {
  console.error('Saved, but the redeploy failed:', clean(re).trim().split('\n').slice(-3).join(' '));
  process.exit(1);
}
console.log('3/3 Redeployed. The website now uses this password.');
