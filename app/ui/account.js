// The menu: company details, people, passwords, signing in and out, and clearing the cache.
import { api, WEB } from './api.js';
import { $, ask, button, closePanel, el, fill, note, openPanel, toast } from './dom.js';
import { isAdmin, state } from './state.js';

/** Draws what depends on who is signed in and on the company. Set by main.js. */
export const after = { statusChanged: () => {} };

function setStatus(status) {
  state.status = status;
  after.statusChanged();
}

const labelled = (text, input, w = 12) => el('div', { class: `f w${w}` }, el('label', { class: 'fl', for: input.id }, text), input);
const foot = (...children) => el('div', { class: 'dialog-foot' }, children);

/** A form in the panel: send(values) does the work; a problem shows above the button. */
function panelForm(title, fields, buttonText, send, { hint = null, fixed = false } = {}) {
  const problem = el('div');
  const save = el('button', { class: 'btn primary' }, buttonText);
  const submit = async (e) => {
    e.preventDefault();
    save.disabled = true;
    fill(problem);
    try {
      await send(Object.fromEntries(new FormData(e.target)));
    } catch (err) {
      if (!err.handled) fill(problem, note('bad', err.message));
    } finally {
      save.disabled = false;
    }
  };
  openPanel(title, el('form', { onsubmit: submit }, hint ? el('p', { class: 'hint' }, hint) : null, el('div', { class: 'grid' }, fields), problem, foot(save)), { fixed });
}

// ---------------------------------------------------------------- company details

const COMPANY = [
  ['name', 'Company name', 6], ['phone', 'Phone / WhatsApp', 6], ['address', 'Address', 12], ['email', 'Email', 6],
  ['website', 'Website', 6], ['gstin', 'GSTIN', 6], ['emergency', '24x7 emergency number', 6], ['footer_note', 'Footer note', 12],
];

export function openSettings() {
  const { details } = state.status.company;
  const input = (name) => el('input', { id: `c-${name}`, name, type: 'text', value: details[name] ?? '', maxlength: 300, autocomplete: 'off' });
  panelForm('Company details', COMPANY.map(([name, text, w]) => labelled(text, input(name), w)), 'Save', async (values) => {
    setStatus(await api('/api/company', values));
    closePanel();
    toast('Company details saved.');
  }, { hint: 'Printed at the top and bottom of every copy. Copies are marked SAMPLE until every field is filled in.' });
}

// ---------------------------------------------------------------- signing in

export function openSignIn(message = null) {
  panelForm('Admin sign-in', [
    labelled('Username', el('input', { id: 'username', name: 'username', type: 'text', required: true, autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' })),
    labelled('Password', el('input', { id: 'password', name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
  ], 'Sign in', async (values) => {
    setStatus(await api('/api/login', values));
    closePanel();
    if (state.status.user.mustChange) openPassword(true);
  }, { hint: message ?? 'For the History and the settings. Making a copy needs no sign-in.' });
}

/** first: signed in with a temporary password, which must be changed before anything else. */
export function openPassword(first = false) {
  const input = (name, autocomplete) => el('input', { id: `p-${name}`, name, type: 'password', required: true, minlength: name === 'current' ? null : 10, autocomplete });
  panelForm(first ? 'Choose your own password' : 'Change my password', [
    labelled(first ? 'The temporary password' : 'Current password', input('current', 'current-password')),
    labelled('New password (10 characters or more)', input('next', 'new-password')),
    labelled('New password again', input('again', 'new-password')),
  ], 'Save', async ({ current, next, again }) => {
    if (next !== again) throw new Error('The two new passwords are not the same.');
    setStatus(await api('/api/password', { current, next }));
    closePanel();
    toast('Password changed.');
  }, { fixed: first });
}

async function signOut() {
  try {
    await api('/api/logout', {});
    setStatus(await api('/api/status'));
    toast('Signed out.');
  } catch (e) {
    if (!e.handled) toast(e.message);
  }
}

// ---------------------------------------------------------------- people

const passwordNote = (username, password) => note('ok', `Temporary password for ${username}: `, el('b', { class: 'code' }, password), ' Give it to them now: it is not shown again.');

async function act(action, username, more = {}) {
  let message = null;
  try {
    const { password } = await api('/api/account', { action, username, ...more });
    if (password) message = passwordNote(username, password);
  } catch (e) {
    if (e.handled) return;
    message = note('bad', e.message);
  }
  await openPeople(message);
}

function personRow(u) {
  const info = [u.role === 'admin' ? 'Admin' : 'Staff', !u.active && 'switched off', u.mustChange && 'has a temporary password', u.locked && 'locked'].filter(Boolean).join(' · ');
  const confirmed = (text, yes, action) => async () => (await ask(text, yes, { danger: true })) && act(action, u.username);
  const own = u.username === state.status.user.username;
  return el('tr', {},
    el('td', {}, el('b', {}, u.name), el('small', {}, `${u.username} · ${info}`)),
    el('td', { class: 'actions' },
      button('New password', confirmed(`Give ${u.name} a new temporary password? The old one stops working.`, 'Yes', 'reset')),
      own ? null : [
        button(u.role === 'admin' ? 'Make staff' : 'Make admin', () => act('role', u.username, { role: u.role === 'admin' ? 'staff' : 'admin' })),
        button(u.active ? 'Switch off' : 'Switch on', () => act(u.active ? 'disable' : 'enable', u.username)),
        button('Delete', confirmed(`Delete the account of ${u.name}?`, 'Delete', 'delete'), 'danger'),
      ]));
}

async function openPeople(message = null) {
  let users;
  try {
    ({ users } = await api('/api/users'));
  } catch (e) {
    if (!e.handled) toast(e.message);
    return;
  }
  const add = (e) => {
    e.preventDefault();
    const { username, name, role } = Object.fromEntries(new FormData(e.target));
    act('create', username.trim().toLowerCase(), { name, role });
  };
  openPanel('People', [
    message,
    el('table', {}, el('tbody', {}, users.map(personRow))),
    el('form', { onsubmit: add },
      el('h3', {}, 'Add a person'),
      el('div', { class: 'grid' },
        labelled('Username', el('input', { id: 'newUser', name: 'username', type: 'text', required: true, pattern: '[a-z0-9][a-z0-9.\\-]{1,31}', autocomplete: 'off', autocapitalize: 'none' }), 4),
        labelled('Name', el('input', { id: 'newName', name: 'name', type: 'text', autocomplete: 'off' }), 4),
        labelled('Role', el('select', { id: 'newRole', name: 'role' }, el('option', { value: 'staff' }, 'Staff'), el('option', { value: 'admin' }, 'Admin')), 4)),
      el('p', { class: 'hint' }, 'Staff see the History. Admins also change the settings and people, and delete copies.'),
      foot(el('button', { class: 'btn primary' }, 'Add'))),
  ], { wide: true });
}

// ---------------------------------------------------------------- the cache

/** Empties what this browser saved of the page, then loads the newest version. The name typed under Made by stays. */
async function clearCache() {
  toast('Clearing the cache…');
  try {
    await api('/api/clear');
    sessionStorage.setItem('cleared', '1');
    location.reload();
  } catch (e) {
    if (!e.handled) toast(e.message);
  }
}

// ---------------------------------------------------------------- the menu

export function drawMenu() {
  const { user } = state.status;
  $('#openHistory').hidden = !WEB || !user;
  const item = (text, run) => button(text, run, 'quiet');
  const sign = user ? item('Sign out', signOut) : item('Admin sign-in', () => openSignIn());
  fill($('#menuItems'),
    user ? el('p', { class: 'hint' }, `${user.name} · ${user.role === 'admin' ? 'admin' : 'staff'}`) : null,
    isAdmin() ? item('Company details', openSettings) : null,
    WEB && isAdmin() ? item('People', () => openPeople()) : null,
    user ? item('Change my password', () => openPassword()) : null,
    item('Clear cache', clearCache),
    WEB ? sign : null);
}
