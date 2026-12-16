/**
 * The web version's API, except making the PDF (api/render.mjs) and reading a PDF's text
 * (api/pdf.py). vercel.json sends /api/<route> here as /api/app?route=<route>.
 *
 * Making a copy needs no sign-in (the user's choice, 16 Dec 2026): status, reading with Claude, a
 * Word file's text (docx) and the checks are open to everyone, and the copy a browser just made
 * opens with its token. The
 * History, accounts and Settings need a signed-in person (web/server/auth.mjs), changes an admin.
 * Nothing here logs booking data.
 */
import { ROOT } from '../render.mjs';
import { checkConnection, readWithClaude } from '../app/readers/claude.mjs';
import { DOCX_MIME, DocxError, docxText } from '../app/readers/docx.mjs';
import { validateJob, crossCheck } from '../app/readers/check.mjs';
import { HttpError, json, bytes, sameSite, readJson, readBody, guarded } from '../web/server/http.mjs';
import { requireUser, optionalUser, copyTokenOk, signIn, sessionCookie, clearCookie, newAccount, hashPassword, checkPassword, passwordProblem, tempPassword, publicUser } from '../web/server/auth.mjs';
import { getUser, saveUser, deleteUser, listUsers, listCopies, getCopy, deleteCopy, parseCopyKey, pdfExpired, sweepExpired, USERNAME, StoreConflict } from '../web/server/store.mjs';
import { status, saveCompany, claudeKey, saveClaudeKey, claudeState } from '../web/server/settings.mjs';

const UPLOAD_TYPES = { pdf: 'application/pdf', docx: DOCX_MIME, png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const MAX_UPLOAD = 4.4 * 1024 * 1024; // Vercel's limit for a request body is 4.5 MB

const withCookie = (response, cookieValue) => {
  if (cookieValue) response.headers.append('Set-Cookie', cookieValue);
  return response;
};

// ---------------------------------------------------------------- accounts

async function accountAction(admin, body) {
  const action = String(body.action ?? '');
  const username = String(body.username ?? '').trim().toLowerCase();
  if (!USERNAME.test(username)) throw new HttpError(400, 'Usernames are 2-32 lowercase letters, digits, dots or hyphens, starting with a letter or digit.');
  if (action === 'create') {
    const { user, password } = await newAccount({ username, name: body.name, role: body.role });
    try {
      await saveUser(user, { create: true });
    } catch (e) {
      if (e instanceof StoreConflict) throw new HttpError(409, `The username "${username}" is taken.`);
      throw e;
    }
    return { user: publicUser(user), password };
  }
  const user = await getUser(username);
  if (!user) throw new HttpError(404, 'No such account.');
  const self = user.username === admin.username;
  const otherAdmins = async () => (await listUsers()).filter((u) => u.role === 'admin' && u.active && u.username !== user.username).length;
  let password = null;
  let next;
  if (action === 'reset') {
    password = tempPassword();
    next = { ...user, hash: await hashPassword(password), mustChange: true, sv: user.sv + 1, fails: 0, lockedUntil: null, active: true };
  } else if (action === 'disable') {
    if (self) throw new HttpError(400, 'You cannot switch off your own account.');
    next = { ...user, active: false, sv: user.sv + 1 };
  } else if (action === 'enable') {
    next = { ...user, active: true, fails: 0, lockedUntil: null };
  } else if (action === 'role') {
    const role = body.role === 'admin' ? 'admin' : 'staff';
    if (role === 'staff' && user.role === 'admin' && !(await otherAdmins())) throw new HttpError(400, 'Keep at least one admin.');
    next = { ...user, role };
  } else if (action === 'rename') {
    next = { ...user, name: String(body.name ?? '').trim().slice(0, 80) || user.username };
  } else if (action === 'delete') {
    if (self) throw new HttpError(400, 'You cannot delete your own account.');
    if (user.role === 'admin' && !(await otherAdmins())) throw new HttpError(400, 'Keep at least one admin.');
    await deleteUser(user.username);
    return { deleted: username };
  } else throw new HttpError(400, 'Unknown action.');
  try {
    const saved = await saveUser(next);
    return { user: publicUser(saved), password };
  } catch (e) {
    if (e instanceof StoreConflict) throw new HttpError(409, 'Someone changed this account at the same time. Try again.');
    throw e;
  }
}

async function changePassword(user, body) {
  if (!(await checkPassword(String(body.current ?? ''), user.hash))) throw new HttpError(400, 'Your current password is not right.');
  const problem = passwordProblem(body.next, user.username);
  if (problem) throw new HttpError(400, problem);
  if (body.next === body.current) throw new HttpError(400, 'Choose a password different from the current one.');
  try {
    return await saveUser({ ...user, hash: await hashPassword(String(body.next)), mustChange: false, sv: user.sv + 1, fails: 0, lockedUntil: null });
  } catch (e) {
    if (e instanceof StoreConflict) throw new HttpError(409, 'Try again.');
    throw e;
  }
}

// ---------------------------------------------------------------- reading with Claude

/** A Word file's text (free, no Claude): shown beside the form and compared with the booking. */
async function wordFileText(request) {
  const file = await readBody(request, MAX_UPLOAD);
  if (!file.length) throw new HttpError(400, 'The file is empty.');
  try {
    return { text: docxText(file) };
  } catch (e) {
    if (e instanceof DocxError) throw new HttpError(400, e.message);
    throw e;
  }
}

async function readClaude(request) {
  let name = 'file.pdf';
  try {
    name = decodeURIComponent(request.headers.get('x-filename') ?? name);
  } catch {
    // keep the default
  }
  const ext = name.split('.').pop().toLowerCase();
  const mime = UPLOAD_TYPES[ext];
  if (ext === 'doc') throw new HttpError(400, 'Old Word files (.doc) cannot be read. Open it in Word and save it as .docx or PDF.');
  if (!mime) throw new HttpError(400, 'Choose a PDF, a Word file (.docx) or a photo (JPG or PNG).');
  const file = await readBody(request, MAX_UPLOAD);
  if (!file.length) throw new HttpError(400, 'The file is empty.');
  if (mime === 'application/pdf' && file.subarray(0, 5).toString('latin1') !== '%PDF-') throw new HttpError(400, 'This file is not a PDF, although its name ends in .pdf.');
  // A Word file goes to Claude as its text, which also comes back for the page's checks.
  let text = null;
  if (mime === DOCX_MIME) {
    try {
      text = docxText(file);
    } catch (e) {
      if (e instanceof DocxError) throw new HttpError(400, e.message);
      throw e;
    }
  }
  const key = await claudeKey();
  if (!key && !process.env.ANTHROPIC_API_KEY) throw new HttpError(400, 'Claude is not connected. An admin can add the API key in Settings.', { needsClaude: true });
  const r = await readWithClaude({ bytes: file, mime, text }, key, ROOT);
  console.log('[read-claude]', JSON.stringify({ input: r.usage?.input_tokens, output: r.usage?.output_tokens, model: r.model }));
  return { job: r.job, text };
}

// ---------------------------------------------------------------- history

// Admins delete any copy; the browser that made one deletes it with its token.
const canDelete = (user) => user?.role === 'admin';

/** user: the signed-in person, or null when the copy's token was given (the PDF only). */
async function copyFile(user, url) {
  const key = url.searchParams.get('key');
  const info = parseCopyKey(key);
  if (!info) throw new HttpError(404, 'No such copy.');
  if (!user && url.searchParams.get('what') !== 'pdf') throw new HttpError(401, 'Please sign in.', { login: true });
  if (pdfExpired(info)) throw new HttpError(410, 'This PDF was deleted 5 hours after it was made. Its booking details stay in the History.');
  const copy = await getCopy(key);
  if (!copy) throw new HttpError(404, 'This copy has been deleted.');
  if (url.searchParams.get('what') === 'pdf') {
    const pdf = Buffer.from(copy.pdf, 'base64');
    const disposition = url.searchParams.get('download') ? 'attachment' : 'inline';
    // Only this site may show the PDF in a frame. No default-src here: it can stop the browser's
    // own PDF viewer from drawing the file.
    return bytes(pdf, 'application/pdf', {
      'Content-Disposition': `${disposition}; filename="${info.file.replace(/[^\w.-]/g, '_')}"`,
      'Content-Security-Policy': "frame-ancestors 'self'",
      'X-Frame-Options': 'SAMEORIGIN',
    });
  }
  const { pdf, ...meta } = copy;
  return json({ ...meta, key: info.key, at: info.at, by: info.by, file: info.file, canDelete: canDelete(user) });
}

// ---------------------------------------------------------------- routes

async function route(request) {
  const url = new URL(request.url);
  const name = url.searchParams.get('route') ?? url.pathname.split('/').pop();
  const method = request.method;
  sameSite(request);

  if (name === 'login' && method === 'POST') {
    const body = await readJson(request);
    const user = await signIn(body.username, body.password);
    return withCookie(json(await status(user)), sessionCookie(user));
  }
  if (name === 'logout' && method === 'POST') {
    // Ends the session on the server too (the session number goes up), so a copy of the cookie
    // left in a browser stops working. This signs the person out on their other devices as well.
    try {
      const { user } = await requireUser(request, { mustChangeOk: true });
      await saveUser({ ...user, sv: user.sv + 1 });
    } catch (e) {
      if (!(e instanceof HttpError || e instanceof StoreConflict)) throw e;
    }
    return withCookie(json({ ok: true }), clearCookie);
  }

  // Open to everyone: no sign-in is needed to make a copy.
  if (name === 'status' && method === 'GET') {
    const { user, renew } = await optionalUser(request);
    // Whenever the page is opened, PDFs past their 5 hours go (one database query, every 10 minutes at most).
    await sweepExpired().catch((e) => console.error('[sweep]', e?.name ?? 'Error', String(e?.message ?? '').slice(0, 160)));
    return withCookie(json(await status(user)), renew);
  }
  // Vercel's daily cron (vercel.json), and a backstop for days nobody opens the site: it only
  // deletes PDFs that are past their 5 hours already, so it needs no sign-in.
  if (name === 'cleanup' && method === 'GET') return json({ deleted: await sweepExpired({ all: true }) });
  if (name === 'read-claude' && method === 'POST') return json(await readClaude(request));
  if (name === 'docx' && method === 'POST') return json(await wordFileText(request));
  if (name === 'check' && method === 'POST') {
    // The supplier text comes from the page, which got it from api/pdf.py: a help for the
    // person checking, not a security check.
    const body = await readJson(request, 4 * 1024 * 1024);
    return json({ problems: validateJob(body.job), check: crossCheck(body.job, String(body.text ?? '')) });
  }
  // The copy a browser just made, with the token api/render.mjs gave it.
  const tokenKey = parseCopyKey(url.searchParams.get('key'))?.key;
  if (name === 'copy' && method === 'GET' && tokenKey && copyTokenOk(tokenKey, url.searchParams.get('t'))) return copyFile(null, url);
  if (name === 'copy-delete' && method === 'POST') {
    const body = await readJson(request);
    const info = parseCopyKey(body.key);
    if (!info) throw new HttpError(404, 'No such copy.');
    if (copyTokenOk(info.key, body.t)) {
      await deleteCopy(info.key);
      return json({ ok: true });
    }
    const { user, renew } = await requireUser(request);
    if (!canDelete(user)) throw new HttpError(403, 'Only an admin, or the browser that made it, can delete this copy.');
    await deleteCopy(info.key);
    return withCookie(json({ ok: true }), renew);
  }

  // Everything below needs a signed-in person.
  if (name === 'password' && method === 'POST') {
    const { user } = await requireUser(request, { mustChangeOk: true });
    const saved = await changePassword(user, await readJson(request));
    return withCookie(json(await status(saved)), sessionCookie(saved));
  }

  const admin = ['users', 'account', 'company', 'key', 'key-check'].includes(name);
  const { user, renew } = await requireUser(request, { admin });
  let response;
  switch (`${method} ${name}`) {
    case 'GET users':
      response = json({ users: (await listUsers()).map(publicUser).sort((a, b) => a.username.localeCompare(b.username)) });
      break;
    case 'POST account':
      response = json(await accountAction(user, await readJson(request)));
      break;
    case 'POST company':
      await saveCompany(await readJson(request));
      response = json(await status(user));
      break;
    case 'POST key': {
      const key = String((await readJson(request)).key ?? '').trim();
      if (key && !/^sk-ant-[\w-]{20,}$/.test(key)) throw new HttpError(400, 'That does not look like a Claude API key. Keys start with sk-ant-.');
      await saveClaudeKey(key || null);
      response = json(await status(user));
      break;
    }
    case 'POST key-check':
      response = json((await claudeState()).connected ? await checkConnection(await claudeKey()) : { ok: false, message: 'No API key is saved.' });
      break;
    case 'GET history': {
      const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit')) || 60));
      const q = String(url.searchParams.get('q') ?? '').trim().slice(0, 80);
      await sweepExpired().catch((e) => console.error('[sweep]', e?.name ?? 'Error', String(e?.message ?? '').slice(0, 160)));
      const page = await listCopies({ cursor: url.searchParams.get('cursor') || undefined, limit, q });
      response = json({ items: page.items.map((c) => ({ ...c, canDelete: canDelete(user) })), cursor: page.cursor, records: page.records, q });
      break;
    }
    case 'GET copy':
      response = await copyFile(user, url);
      break;
    default:
      throw new HttpError(404, 'Not found.');
  }
  return withCookie(response, renew);
}

export default {
  fetch(request) {
    return guarded('app', () => route(request));
  },
};
