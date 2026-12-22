// The website's History: every copy made in the last 20 days, for signed-in people.
import { api } from './api.js';
import { $, ask, button, dateText, el, fill, note, stampText, toast } from './dom.js';
import { copyUrl } from './make.js';
import { state } from './state.js';

const KIND = { AIR: 'Flight', HOTEL: 'Hotel', PACKAGE: 'Flight + hotel', DOCUMENT: 'Document' };

let items = [];
let cursor = null;
let turn = 0; // the latest search wins, whatever order the answers come in
let onOpen = () => {};

async function openCopy(key) {
  try {
    onOpen(await api(`/api/copy?${new URLSearchParams({ key, what: 'meta' })}`));
  } catch (e) {
    if (!e.handled) toast(e.message);
  }
}

function row(c) {
  const sub = [c.route, c.hotel].filter(Boolean).join(' · ');
  return el('tr', {},
    el('td', {}, el('b', {}, c.lead ?? c.file), sub ? el('small', {}, sub) : null),
    el('td', { class: 'code' }, c.ref ?? '—'),
    el('td', {}, KIND[String(c.type ?? '').split('_')[0]] ?? '—'),
    el('td', {}, dateText(c.travel)),
    el('td', {}, stampText(c.at), el('small', {}, `by ${c.byName ?? c.by}`)),
    el('td', { class: 'actions' },
      c.pdf === false
        ? el('span', { class: 'hint' }, 'PDF deleted')
        : [el('a', { class: 'btn', href: copyUrl(c, true), download: c.file }, 'Download'), button('Open', () => openCopy(c.key))],
      c.canDelete ? el('button', { type: 'button', class: 'x', title: 'Delete', 'aria-label': `Delete ${c.file}`, onclick: () => remove(c) }, '×') : null));
}

function draw() {
  $('#older').hidden = !cursor;
  if (!items.length) {
    fill($('#historyList'), el('p', { class: 'empty' }, $('#search').value.trim() ? 'Nothing found.' : 'No copies yet.'));
    return;
  }
  const heads = ['Customer', 'PNR / Conf. no.', 'Type', 'Travel', 'Made', ''].map((t) => el('th', {}, t));
  fill($('#historyList'), el('table', {}, el('thead', {}, el('tr', {}, heads)), el('tbody', {}, items.map(row))));
}

async function load(older = false) {
  turn += 1;
  const mine = turn;
  const query = new URLSearchParams({ limit: 50, q: $('#search').value.trim() });
  if (older && cursor) query.set('cursor', cursor);
  try {
    const page = await api(`/api/history?${query}`);
    if (mine !== turn) return;
    items = older ? [...items, ...page.items] : page.items;
    cursor = page.cursor;
    draw();
  } catch (e) {
    if (mine === turn && !e.handled) fill($('#historyList'), note('bad', e.message));
  }
}

async function remove(c) {
  if (!(await ask(`Delete ${c.file} from the History? It cannot be brought back.`, 'Delete', { danger: true }))) return;
  try {
    await api('/api/copy-delete', { key: c.key });
    items = items.filter((x) => x.key !== c.key);
    draw();
    toast('Copy deleted.');
  } catch (e) {
    if (!e.handled) toast(e.message);
  }
}

export function openHistory() {
  const { keepDays, historyDays } = state.status;
  $('#historyHint').textContent = `Copies of the last ${historyDays} days. Each PDF is deleted after ${keepDays} days.`;
  if (!items.length) fill($('#historyList'), el('p', { class: 'empty' }, 'Loading…'));
  load();
}

/** open(copy) shows a copy with its booking and options, ready to change. */
export function wireHistory(open) {
  onOpen = open;
  let timer;
  $('#search').addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(load, 300);
  });
  $('#older').addEventListener('click', () => load(true));
}
