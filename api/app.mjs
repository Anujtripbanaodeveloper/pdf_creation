/**
 * The website's API, except making the PDF (api/render.mjs) and reading a PDF (api/pdf.py).
 * vercel.json sends /api/<route> here as /api/app?route=<route>.
 *
 * Making a copy needs no sign-in (the user's choice, 16 Dec 2026), and the copy a browser just made
 * opens with its token. The History needs a signed-in person (web/server/auth.mjs), and accounts
 * and company details an admin. Every route has a limit (web/server/limit.mjs). Nothing here logs
 * booking data.
 */
import { HttpError, json, bytes, sameSite, readJson, guarded } from '../web/server/http.mjs';
import { requireUser, optionalUser, copyTokenOk, signIn, sessionCookie, clearCookie, newAccount, hashPassword, checkPassword, passwordProblem, tempPassword, publicUser } from '../web/server/auth.mjs';
import { getUser, saveUser, deleteUser, listUsers, listCopies, getCopy, deleteCopy, parseCopyKey, pdfExpired, sweepExpired, USERNAME, StoreConflict } from '../web/server/store.mjs';
import { status, saveCompany } from '../web/server/settings.mjs';
import { KEEP_PDF_DAYS } from '../app/options.mjs';
import { limit } from '../web/server/limit.mjs';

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

// ---------------------------------------------------------------- copies

// Admins delete any copy; the browser that made one deletes it with its token.
const canDelete = (user) => user?.role === 'admin';

/** user: the signed-in person, or null when the copy's token was given (the PDF only). */
async function copyFile(user, url) {
  const info = parseCopyKey(url.searchParams.get('key'));
  const asPdf = url.searchParams.get('what') === 'pdf';
  if (!info) throw new HttpError(404, 'No such copy.');
  if (!user && !asPdf) throw new HttpError(401, 'Please sign in.', { login: true });
  if (pdfExpired(info)) throw new HttpError(410, `This PDF was deleted ${KEEP_PDF_DAYS} days after it was made.`);
  const copy = await getCopy(info.key);
  if (!copy) throw new HttpError(404, 'This copy has been deleted.');
  const { pdf, ...meta } = copy;
  if (!asPdf) return json({ ...meta, ...info, canDelete: canDelete(user) });
  // Only this site may show the PDF in a frame. No default-src here: it can stop the browser's
  // own PDF viewer from drawing the file.
  return bytes(Buffer.from(pdf, 'base64'), 'application/pdf', {
    'Content-Disposition': `${url.searchParams.get('download') ? 'attachment' : 'inline'}; filename="${info.file.replace(/[^\w.-]/g, '_')}"`,
    'Content-Security-Policy': "frame-ancestors 'self'",
    'X-Frame-Options': 'SAMEORIGIN',
  });
}

async function removeCopy(request) {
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

async function history(user, url) {
  const q = String(url.searchParams.get('q') ?? '').trim().slice(0, 80);
  const most = Math.min(200, Math.max(10, Number(url.searchParams.get('limit')) || 50));
  await sweep();
  const page = await listCopies({ cursor: url.searchParams.get('cursor') || undefined, limit: most, q });
  return json({ ...page, items: page.items.map((c) => ({ ...c, canDelete: canDelete(user) })) });
}

/** What is past its days goes whenever the site is used; a problem with that never stops the page. */
const sweep = () => sweepExpired().catch((e) => console.error('[sweep]', e?.name ?? 'Error', String(e?.message ?? '').slice(0, 160)));

// ---------------------------------------------------------------- routes

/** Ends the session on the server too (the session number goes up), on the person's other devices as well. */
async function signOut(request) {
  try {
    const { user } = await requireUser(request, { mustChangeOk: true });
    await saveUser({ ...user, sv: user.sv + 1 });
  } catch (e) {
    if (!(e instanceof HttpError || e instanceof StoreConflict)) throw e;
  }
  return withCookie(json({ ok: true }), clearCookie);
}

// Open to everyone: no sign-in is needed to make a copy.
const OPEN = {
  'GET status': async (request) => {
    const { user, renew } = await optionalUser(request);
    await sweep();
    return withCookie(json(await status(user)), renew);
  },
  // The "Clear cache" button: the browser forgets the site's saved files and loads them again.
  'GET clear': () => json({ ok: true }, 200, { 'Clear-Site-Data': '"cache"' }),
  'POST login': async (request) => {
    const body = await readJson(request);
    const user = await signIn(body.username, body.password);
    return withCookie(json(await status(user)), sessionCookie(user));
  },
  'POST logout': signOut,
  // Vercel's daily cron (vercel.json): it only deletes what is past its days already, so it needs no sign-in.
  'GET cleanup': async () => json({ deleted: await sweepExpired({ all: true }) }),
  'POST copy-delete': removeCopy,
};

const SIGNED_IN = {
  'GET history': (request, user, url) => history(user, url),
  'GET copy': (request, user, url) => copyFile(user, url),
};

const ADMIN = {
  'GET users': async () => json({ users: (await listUsers()).map(publicUser).sort((a, b) => a.username.localeCompare(b.username)) }),
  'POST account': async (request, user) => json(await accountAction(user, await readJson(request))),
  'POST company': async (request, user) => {
    await saveCompany(await readJson(request));
    return json(await status(user));
  },
};

async function route(request) {
  const url = new URL(request.url);
  const name = url.searchParams.get('route') ?? url.pathname.split('/').pop();
  const call = `${request.method} ${name}`;
  sameSite(request);
  await limit(request, name);

  if (Object.hasOwn(OPEN, call)) return OPEN[call](request);
  // The copy a browser just made, with the token api/render.mjs gave it.
  const key = url.searchParams.get('key');
  if (call === 'GET copy' && parseCopyKey(key) && copyTokenOk(key, url.searchParams.get('t'))) return copyFile(null, url);
  if (call === 'POST password') {
    const { user } = await requireUser(request, { mustChangeOk: true });
    const saved = await changePassword(user, await readJson(request));
    return withCookie(json(await status(saved)), sessionCookie(saved));
  }
  const admin = Object.hasOwn(ADMIN, call);
  if (!admin && !Object.hasOwn(SIGNED_IN, call)) throw new HttpError(404, 'Not found.');
  const { user, renew } = await requireUser(request, { admin });
  return withCookie(await (admin ? ADMIN : SIGNED_IN)[call](request, user, url), renew);
}

export default {
  fetch(request) {
    return guarded('app', () => route(request));
  },
};
