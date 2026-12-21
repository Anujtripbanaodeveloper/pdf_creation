// Small helpers for building the page. Text always goes in as text, never as HTML.
export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/** el('button', { class: 'btn', onclick: fn, 'data-x': 1 }, 'Text', child, [more]) */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'selected') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
  return node;
}

export const fill = (node, ...children) => node.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== ''));

export const button = (text, onclick, kind = '', props = {}) => el('button', { type: 'button', class: `btn ${kind}`.trim(), onclick, ...props }, text);

/** A short message box: tone is bad, warn, ok or info. */
export const note = (tone, ...content) => el('div', { class: `note ${tone}`, role: tone === 'bad' ? 'alert' : null }, content);

let toastTimer;
export function toast(message) {
  const box = $('#toast');
  box.textContent = message;
  box.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('on'), 3500);
}

/** Asks a question with a few answers: choices are [value, text, kind]. Resolves to the value, or null for Cancel. */
export function choose(message, choices) {
  const dialog = $('#ask');
  $('#askText').textContent = message;
  const answer = (value, text, kind) => el('button', { value, class: `btn ${kind ?? ''}`.trim() }, text);
  fill($('#askButtons'), answer('', 'Cancel', 'quiet'), choices.map((c) => answer(...c)));
  dialog.returnValue = '';
  dialog.showModal();
  $('#askButtons').lastElementChild.focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue || null), { once: true });
  });
}

/** Asks before something that cannot be undone. Resolves to true or false. */
export const ask = async (message, yes = 'Yes', { danger = false } = {}) => (await choose(message, [['yes', yes, danger ? 'danger' : 'primary']])) === 'yes';

/** One dialog serves the settings, the people, passwords and the raw data. */
export function openPanel(title, content, { wide = false, fixed = false } = {}) {
  const dialog = $('#panel');
  $('#panelTitle').textContent = title;
  $('#panelClose').hidden = fixed;
  dialog.classList.toggle('wide', wide);
  dialog.oncancel = (e) => fixed && e.preventDefault();
  fill($('#panelBody'), content);
  if (!dialog.open) dialog.showModal();
}
export const closePanel = () => $('#panel').close();

// ---------------------------------------------------------------- dates and money

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-15T15:50" → "15 Dec 2026" (or "15 Dec 2026, 15:50" with the time). */
export function dateText(iso, { time = false } = {}) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/.exec(String(iso ?? ''));
  if (!m) return '—';
  const day = `${m[3]} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
  return time && m[4] ? `${day}, ${m[4]}` : day;
}

/** When something was made, in this PC's time. */
export const stampText = (iso) => new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export const moneyText = (amount, currency = 'INR') => {
  const n = Number(amount).toLocaleString(currency === 'INR' ? 'en-IN' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency === 'INR' ? `₹${n}` : `${currency} ${n}`;
};
