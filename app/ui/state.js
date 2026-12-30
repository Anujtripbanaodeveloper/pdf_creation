// What the page is working on. Every screen reads it; only these fields exist.
import { WEB } from './api.js';

export const state = {
  status: null, // the server's /api/status: the company, logos, who is signed in
  items: [], // what was pasted or dropped, kept so another screenshot can be added
  asRead: null, // the booking as it was read, for "Undo all changes"
  job: null, // the booking as it is now
  marks: {}, // doubts of the reader: '["air","pnr"]' → what to check
  text: null, // the supplier file's own text, to check typed codes against (null for pictures)
  saved: '', // the booking and options as last read or printed: anything else is unsaved work
  result: null, // the copy made last
  waiting: [], // bookings that came in together with this one, each to get its own copy after it
};

export const isAdmin = () => !WEB || state.status?.user?.role === 'admin';

// ---------------------------------------------------------------- one value of the booking, by its path

export const getAt = (obj, path) => path.reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);

export function setAt(obj, path, value) {
  const last = path.length - 1;
  let o = obj;
  path.slice(0, last).forEach((k, i) => {
    if (!o[k] || typeof o[k] !== 'object') o[k] = typeof path[i + 1] === 'number' ? [] : {};
    o = o[k];
  });
  o[path[last]] = value;
}

/** Bookings from the History or typed as raw data can hold one object where the form needs a list. */
export function normalJob(job) {
  const j = structuredClone(job);
  const records = (holder, key) => {
    if (!holder || typeof holder !== 'object') return [];
    const v = holder[key];
    if (v === undefined || v === null) return [];
    holder[key] = (Array.isArray(v) ? v : [v]).filter((x) => x && typeof x === 'object');
    return holder[key];
  };
  for (const hotel of records(j, 'hotels')) {
    for (const room of records(hotel, 'rooms')) records(room, 'guests');
    records(hotel.payment, 'pay_at_hotel');
  }
  records(j.air, 'passengers');
  for (const journey of records(j.air, 'journeys')) records(journey, 'segments');
  records(j.source_price, 'lines');
  return j;
}
