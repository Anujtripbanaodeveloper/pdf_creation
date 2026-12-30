// Step 3: the logo and the price, then the customer copy and what to do with it.
import { api, WEB } from './api.js';
import { isBlank, isDocument, listOf } from './check.js';
import { $, $$, ask, button, closePanel, el, fill, moneyText, note, openPanel, stampText, toast } from './dom.js';
import { jobToPrint } from './form.js';
import { state } from './state.js';

const NAME_KEY = 'bnt.madeBy';

/** What other screens do for this one. Set by main.js. */
export const go = { newCopy: () => {}, next: () => {}, forget: () => {}, check: () => {}, history: () => {} };

// ---------------------------------------------------------------- who makes it (the website)

export const madeBy = () => localStorage.getItem(NAME_KEY) ?? '';

/** Asks for the name; this browser remembers it. Resolves to true when there is one. */
export function askName() {
  return new Promise((resolve) => {
    const input = el('input', { id: 'yourName', type: 'text', value: madeBy(), maxlength: 60, minlength: 2, required: true, autocomplete: 'name' });
    const save = (e) => {
      e.preventDefault();
      const name = input.value.replace(/\s+/g, ' ').trim();
      if (name.length < 2) return;
      localStorage.setItem(NAME_KEY, name);
      showName();
      closePanel();
    };
    $('#panel').addEventListener('close', () => resolve(Boolean(madeBy())), { once: true });
    openPanel('Who is making copies?', el('form', { onsubmit: save },
      el('div', { class: 'f' }, el('label', { class: 'fl', for: 'yourName' }, 'Your name'), input),
      el('p', { class: 'hint' }, 'Kept in the History. It is never printed on the copy.'),
      el('div', { class: 'dialog-foot' }, el('button', { class: 'btn primary' }, 'Save'))));
    input.focus();
  });
}

export function showName() {
  $('#madeBy').hidden = !WEB;
  $('#madeBy').textContent = madeBy() ? `Made by: ${madeBy()}` : 'Add your name';
}

// ---------------------------------------------------------------- the choices

const options = () => Object.fromEntries(new FormData($('#options')));

/** The booking, the choices and the company's details together: the same again means nothing new to print. */
export const fingerprint = () => JSON.stringify([jobToPrint(), options(), state.status.company.details]);

const amountOf = (typed) => {
  const s = String(typed ?? '').replace(/[,\s₹]/g, '');
  return s ? Number(s) : null;
};

export function drawLogos() {
  const { logos, defaultLogo } = state.status.company;
  const chosen = options().logo ?? defaultLogo;
  fill($('#logos'), logos.map((l) => el('label', { class: 'tile', title: l.label },
    el('input', { type: 'radio', name: 'logo', value: l.key, checked: l.key === chosen }), el('span', {}, el('img', { src: l.url, alt: l.label })))));
}

/**
 * The choices for a new booking (nothing given), or those a copy in the History was made with. keep: 'all' of
 * them, when something was added to the booking; or the 'look', for the next of several: not the amounts, nor
 * what is typed for one customer.
 */
export function setOptions(request = null, keep = null) {
  const form = $('#options');
  const before = options();
  if (keep !== 'all') form.reset();
  const pick = (name, value) => {
    const radio = $$(`input[name="${name}"]`, form).find((r) => r.value === value && !r.disabled);
    if (radio) radio.checked = true;
  };
  const source = $('input[value="SOURCE"]', form);
  source.disabled = !state.job.source_price && !isDocument(state.job);
  if (source.disabled && source.checked) pick('price', 'HIDE');
  if (keep === 'look') for (const name of ['logo', 'bookingDate', 'price', 'gstMode']) pick(name, before[name]);
  else if (!keep) pick('logo', request?.logo ?? state.status.company.defaultLogo);
  if (request) {
    pick('price', request.price);
    pick('gstMode', request.custom?.gst_mode);
    form.amount.value = request.custom?.amount ?? '';
    form.gst.value = request.custom?.gst ?? '';
    pick('bookingDate', request.show_booking_date === false ? 'HIDE' : 'SHOW');
    form.bookingId.value = request.booking_id ?? '';
    form.customer.value = request.customer ?? '';
    form.notes.value = listOf(request.notes).join('\n');
  }
  drawChoices();
}

function priceText({ price, amount: typedAmount, gst: typedGst, gstMode }) {
  const [amount, gst] = [amountOf(typedAmount), amountOf(typedGst)];
  if (isDocument(state.job) && price !== 'CUSTOM') return price === 'SOURCE' ? 'Prints the prices as the document has them.' : 'Lines with a price are left out. Choose “With price” to keep them.';
  if (price === 'SOURCE') {
    const { total, currency } = state.job.source_price;
    return `Prints ${isBlank(total) ? '—' : moneyText(total, currency ?? 'INR')}, the fare on the supplier’s ticket.`;
  }
  if (price !== 'CUSTOM') return 'No price is printed.';
  if (!(amount > 0)) return 'Type the amount the customer pays.';
  if (!gst) return `Prints a total of ${moneyText(amount)}.`;
  if (gstMode === 'extra') return `Prints ${moneyText(amount)} + GST ${moneyText(gst)} = ${moneyText(amount + gst)}.`;
  return `Prints a total of ${moneyText(amount)}, including GST ${moneyText(gst)}.`;
}

/** What the price will look like, and what the button does. */
export function drawChoices() {
  const chosen = options();
  $('#custom').hidden = chosen.price !== 'CUSTOM';
  $('#gstMode').hidden = !amountOf(chosen.gst);
  $('#priceText').textContent = priceText(chosen);
  const make = $('#make');
  make.textContent = state.result ? 'Update the copy' : 'Make customer copy';
  make.disabled = Boolean(state.result) && fingerprint() === state.saved;
}

// ---------------------------------------------------------------- the copy

export function copyUrl(copy, download = false) {
  const query = new URLSearchParams({ key: copy.key, what: 'pdf' });
  if (copy.t) query.set('t', copy.t);
  if (download) query.set('download', '1');
  return `/api/copy?${query}`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function copyButtons(r) {
  if (WEB) {
    return [
      el('a', { class: 'btn primary', href: copyUrl(r, true), download: r.name }, 'Download'),
      el('a', { class: 'btn', href: copyUrl(r), target: '_blank', rel: 'noopener' }, 'Open'),
      r.canDelete ? button('Delete', removeCopy, 'quiet danger') : null,
    ];
  }
  const open = (how) => () => api('/api/open', { name: r.name, how }).catch((e) => toast(e.message));
  return [button('Open PDF', open('file'), 'primary'), button('Show in folder', open('folder'))];
}

function notesOn(r) {
  const failed = r.report.checks.filter((c) => c.ok === false).map((c) => [c.label, c.text].filter(Boolean).join(': '));
  const empty = listOf(r.report.missing);
  const lines = [...listOf(r.report.warnings), ...(empty.length ? [`Printed as “—”, because the booking does not have it: ${empty.join(', ')}.`] : [])];
  return [
    r.ok === false ? note('bad', el('b', {}, 'Do not send this copy. '), 'It failed its checks: ', failed.join(' ')) : null,
    lines.length ? el('details', { class: 'more notes' }, el('summary', {}, plural(lines.length, 'note')), el('ul', {}, lines.map((x) => el('li', {}, x)))) : null,
  ];
}

/** Several bookings came in together: how many still have no copy, on every step. */
export function drawWaiting() {
  const n = state.waiting.length;
  $('#waiting').hidden = !n || Boolean(state.result);
  fill($('#waiting'), state.job
    ? [`${n === 1 ? 'One more booking' : `${n} more bookings`} after this one. `, button('Skip this one', () => go.next(), 'link')]
    : [`${n === 1 ? 'One booking still needs its copy' : `${n} bookings still need their copies`}. `, button('Open the next one', () => go.next(), 'link'), button('Forget', () => go.forget(), 'link')]);
}

export function drawCopy() {
  const r = state.result;
  drawWaiting();
  $('#copyBar').hidden = !r;
  if (!r) {
    const doubts = $('#left').classList.contains('doubt') && $('#left').textContent;
    fill($('#copyNotes'), doubts ? note('warn', `${doubts}. `, button('Look at them', () => go.check(), 'link')) : null);
    fill($('#copy'), el('div', { class: 'empty-copy' }, el('div', { class: 'sheet', 'aria-hidden': 'true' }, Array.from({ length: 7 }, () => el('i'))), el('p', {}, 'The copy appears here.')));
    return;
  }
  const kept = r.fromHistory ? `made by ${r.byName ?? r.by}, ${stampText(r.at)}` : `deleted after ${state.status.keepDays} days`;
  fill($('#copyBar'),
    el('div', { class: 'copy-name' }, el('b', {}, r.name), el('small', {}, `${plural(r.report.pages ?? 1, 'page')} · ${kept}`)),
    copyButtons(r), state.waiting.length ? button(`Next booking (${state.waiting.length} left)`, () => go.next()) : button('New copy', () => go.newCopy()));
  fill($('#copyNotes'), notesOn(r));
  fill($('#copy'), el('iframe', { src: `${WEB ? copyUrl(r) : r.pdf}#view=FitH`, title: 'The customer copy' }));
}

export async function makeCopy() {
  const make = $('#make');
  if (make.disabled) return;
  if (WEB && !madeBy() && !(await askName())) return;
  fill($('#makeProblem'));
  make.disabled = true;
  make.textContent = 'Making the copy…';
  $('#copy').classList.add('busy');
  try {
    const print = fingerprint();
    const body = { job: jobToPrint(), request: options() };
    if (WEB) {
      const { items, result } = state;
      // The name goes beside the print options, never in them: it is for the History only.
      Object.assign(body, { madeBy: madeBy(), file: [...new Set(items.map((i) => i.name))].join(', '), reader: items[0]?.known ? 'layout' : items.length ? 'general' : 'typed' });
      // Made again on this screen: the new copy takes the place of the one before.
      if (result?.t && !result.fromHistory) body.replace = { key: result.key, t: result.t };
    }
    state.result = await api('/api/render', body);
    state.saved = print;
    drawCopy();
    $('#copyBar').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (e) {
    if (!e.handled) fill($('#makeProblem'), note('bad', e.message));
  } finally {
    $('#copy').classList.remove('busy');
    drawChoices();
  }
}

async function removeCopy() {
  const r = state.result;
  if (!(await ask(`Delete ${r.name}? It cannot be brought back.`, 'Delete', { danger: true }))) return;
  try {
    await api('/api/copy-delete', { key: r.key, t: r.t });
    toast('Copy deleted.');
    state.result = null;
    if (r.fromHistory) go.history();
    else {
      drawCopy();
      drawChoices();
    }
  } catch (e) {
    if (!e.handled) toast(e.message);
  }
}
