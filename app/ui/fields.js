// The form's fields: each shows one value of the booking and reads it back in the booking's own form.
import { isBlank, listOf } from './check.js';
import { el } from './dom.js';
import { getAt, state } from './state.js';

const two = (n) => String(n).padStart(2, '0');

/** 24-hour HH:MM from what was typed: "9:05" → "09:05", "0905" → "09:05", "2:00 PM" → "14:00"; else as typed. */
function time24(typed) {
  const text = typed.trim();
  const m = /^(\d{1,2})[:.]?(\d{2})\s*(?:([ap])\.?\s*m\.?)?$/i.exec(text);
  if (!m) return text;
  let hour = Number(m[1]);
  if (m[3]) {
    if (hour < 1 || hour > 12) return text;
    hour = (hour % 12) + (/p/i.test(m[3]) ? 12 : 0);
  }
  return hour < 24 && Number(m[2]) < 60 ? `${two(hour)}:${m[2]}` : text;
}

const numberFrom = (typed) => {
  const s = typed.replace(/[,\s₹]/g, '');
  if (!s) return null;
  return Number.isFinite(Number(s)) ? Number(s) : typed;
};
const parts = (typed) => typed.split(',').map((x) => x.trim()).filter(Boolean);

const textInput = (o, value, more = {}) => el('input', { id: o.id, type: 'text', value, autocomplete: 'off', spellcheck: 'false', placeholder: o.ph, list: o.list, 'aria-label': o.bare ? o.label : null, ...more });
const box = (node) => node.querySelector('input, select, textarea');
const typedIn = (node) => box(node).value.trim();

/** kind → make(value, options): the control; read(field): its value; odd(value): what to say when it cannot be shown. */
const KINDS = {
  text: { make: (v, o) => textInput(o, typeof v === 'boolean' ? (v ? o.yes : o.no) : String(v ?? '')), read: (f) => typedIn(f) || null },
  number: { make: (v, o) => textInput(o, String(v ?? ''), { inputmode: 'decimal' }), read: (f) => numberFrom(typedIn(f)) },
  // One value, or a list when there are several: e-ticket numbers.
  tickets: {
    make: (v, o) => textInput(o, listOf(v).join(', ')),
    read: (f) => {
      const all = parts(typedIn(f));
      return all.length > 1 ? all : all[0] ?? null;
    },
  },
  list: { make: (v, o) => textInput(o, listOf(v).join(', ')), read: (f) => parts(typedIn(f)).map((x) => (/^\d+$/.test(x) ? Number(x) : x)) },
  lines: {
    make: (v, o) => el('textarea', { id: o.id, rows: Math.max(2, Math.min(8, listOf(v).length + 1)), value: listOf(v).join('\n') }),
    read: (f) => box(f).value.split('\n').map((x) => x.trim()).filter(Boolean),
  },
  select: {
    make: (v, o) => {
      const now = isBlank(v) ? '' : String(v);
      const options = now && !o.options.some(([k]) => k === now) ? [...o.options, [now, now]] : o.options;
      return el('select', { id: o.id, 'aria-label': o.bare ? o.label : null }, o.noEmpty && now ? null : el('option', { value: '' }, o.empty ?? '—'), options.map(([k, t]) => el('option', { value: k, selected: k === now }, t)));
    },
    read: (f) => box(f).value || null,
  },
  // A few choices side by side, all in view.
  choice: {
    make: (v, o) => {
      const now = isBlank(v) ? '' : String(v).toUpperCase();
      const options = now && !o.options.some(([k]) => k === now) ? [...o.options, [now, String(v)]] : o.options;
      return el('div', { class: 'choice', role: 'radiogroup', 'aria-label': o.label }, options.map(([k, t]) => el('label', {}, el('input', { type: 'radio', name: o.id, value: k, checked: k === now }), el('span', {}, t))));
    },
    read: (f) => f.querySelector('input:checked')?.value ?? null,
  },
  yesno: {
    make: (v, o) => KINDS.select.make(v === true ? 'yes' : v === false ? 'no' : null, { ...o, options: [['yes', 'Yes'], ['no', 'No']] }),
    read: (f) => ({ yes: true, no: false })[box(f).value] ?? null,
  },
  date: {
    make: (v, o) => el('input', { id: o.id, type: 'date', value: /^\d{4}-\d{2}-\d{2}/.exec(String(v ?? ''))?.[0] ?? '' }),
    read: (f) => typedIn(f) || null,
    odd: (v) => (isBlank(v) || /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? '' : `Read as “${v}”. Choose the date.`),
  },
  time: { make: (v, o) => textInput(o, String(v ?? ''), { placeholder: 'HH:MM', maxlength: 8 }), read: (f) => time24(typedIn(f)) || null },
  datetime: {
    make: (v, o) => {
      const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?$/.exec(String(v ?? ''));
      return el('div', { class: 'datetime' },
        el('input', { id: o.id, type: 'date', value: m?.[1] ?? '', 'aria-label': `${o.label}: date` }),
        el('input', { type: 'text', value: m?.[2] ?? '', placeholder: 'HH:MM', maxlength: 8, autocomplete: 'off', 'aria-label': `${o.label}: time, 24-hour` }));
    },
    read: (f) => {
      const [day, time] = [...f.querySelectorAll('input')].map((x) => x.value);
      const hm = time24(time);
      return day ? (hm ? `${day}T${hm}` : day) : null;
    },
    odd: (v) => (isBlank(v) || /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? '' : `Read as “${v}”. Set the date and time.`),
  },
};

let count = 0;

/**
 * One field: field('Airline', [...path], { w: 4 }). w: its width in twelfths; kind: see KINDS; mono: a
 * code; bare: no label above it (rows of a small table).
 */
export function field(label, path, { kind = 'text', w = 3, mono = false, bare = false, ...more } = {}) {
  count += 1;
  const o = { id: `f${count}`, label, bare, ...more };
  const value = getAt(state.job, path);
  const odd = KINDS[kind].odd?.(value);
  return el('div', { class: `f w${w}${mono ? ' mono' : ''}`, 'data-path': JSON.stringify(path), 'data-kind': kind },
    bare ? null : el(kind === 'choice' ? 'span' : 'label', { class: 'fl', for: kind === 'choice' ? null : o.id }, label),
    KINDS[kind].make(value, o),
    el('small', { class: 'fn', 'data-odd': odd || null }, odd));
}

export const pathOf = (f) => JSON.parse(f.dataset.path);
export const readField = (f) => KINDS[f.dataset.kind].read(f);
