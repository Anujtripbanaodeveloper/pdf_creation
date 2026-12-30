// What the person pastes, drops or chooses → the bookings in it. Pictures, Word files and text are read here
// in the browser; only a PDF goes to the server, which deletes it as soon as it has been read.
import { AppError, api } from './api.js';
import { docxText } from './docx.js';

const KINDS = [
  ['pdf', /\.pdf$/i, /^application\/pdf$/],
  ['image', /\.(?:png|jpe?g|webp|bmp|gif)$/i, /^image\/(?:png|jpeg|webp|bmp|gif)$/],
  ['docx', /\.docx$/i, /officedocument\.wordprocessingml/],
  ['text', /\.(?:txt|eml)$/i, /^text\/plain$/],
];
const kindOf = (file) => KINDS.find(([, name, type]) => type.test(file.type) || name.test(file.name ?? ''))?.[0];

/** Files or text from a paste or a drop. A picture copied from a web page comes with HTML: the picture wins. */
export function takeFrom(transfer) {
  const files = [...(transfer?.files ?? [])].filter(kindOf);
  if (files.length) return { files };
  if (transfer?.files?.length) return { refused: transfer.files[0].name };
  return { text: transfer?.getData('text/plain')?.trim() ?? '' };
}

/** One thing given to read, kept so that a second screenshot can be read together with the first. */
export function itemsFrom({ files = [], text = '' }) {
  const items = files.map((file) => {
    const kind = kindOf(file);
    if (!kind) throw new AppError(`“${file.name}” cannot be read. Use a screenshot, a photo, a PDF or a Word file (.docx).`);
    return { kind, file, name: file.name || 'Screenshot', url: kind === 'pdf' || kind === 'image' ? URL.createObjectURL(file) : null };
  });
  if (text) items.push({ kind: 'text', text, name: 'Pasted text', url: null });
  return items;
}

/** Lets go of the files, but not of one that kept items show too: a PDF can hold several bookings. */
export function release(items, kept = []) {
  const inUse = new Set(kept.map((i) => i.url));
  for (const { url } of items) if (url && !inUse.has(url)) URL.revokeObjectURL(url);
}

// One picture after another: the engine reads one at a time.
let pictures = Promise.resolve();
const recognise = (blob) => (pictures = pictures.catch(() => {}).then(async () => (await import('./ocr.js')).readPicture(blob)));
const blobOf = (dataUrl) => new Blob([Uint8Array.from(atob(dataUrl.split(',')[1]), (c) => c.charCodeAt(0))]);

/** Fills item.pages (words with places) or item.text; a PDF of a known layout also gets item.known, its booking. */
async function readItem(item) {
  if (item.pages || item.text) return;
  if (item.kind === 'image') item.pages = [await recognise(item.file)];
  else if (item.kind === 'docx') item.text = await docxText(item.file);
  else if (item.kind === 'text') item.text = await item.file.text();
  else {
    const pdf = await api('/api/pdf', item.file);
    item.source = pdf.text;
    item.known = pdf.job ?? null;
    item.barcodes = pdf.barcodes ?? [];
    // A scanned PDF has no text: its pages come back as pictures.
    item.pages = pdf.pages ?? await Promise.all((pdf.images ?? []).map((url) => recognise(blobOf(url))));
  }
}

const PDFS_AT_ONCE = 4;

/** Reads every file: the PDFs side by side on the server, everything else here. */
async function readAll(items, onProgress) {
  let done = 0;
  const say = () => onProgress(items.length > 1 ? `Reading ${Math.min(done + 1, items.length)} of ${items.length}…` : 'Reading…');
  const work = async (queue) => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        await readItem(item);
      } catch (e) {
        if (items.length > 1) e.message = `“${item.name}”: ${e.message}`;
        throw e;
      }
      done += 1;
      say();
    }
  };
  say();
  const pdfs = items.filter((i) => i.kind === 'pdf');
  await Promise.all([work(items.filter((i) => i.kind !== 'pdf')), ...Array.from({ length: PDFS_AT_ONCE }, () => work(pdfs))]);
}

/** The airline's barcodes in a PDF, one for each passenger in the ticket's order. Any other number: none is used. */
function addBarcodes(job, items) {
  const barcodes = items.flatMap((i) => i.barcodes ?? []);
  const passengers = job?.air?.passengers ?? [];
  if (passengers.length && barcodes.length === passengers.length) passengers.forEach((p, i) => { p.barcode = barcodes[i]; });
}

/**
 * items → [{ job, marks, text, items }], the bookings they hold (reader/several.js). text: what the supplier's
 * own file says, to check typed codes against (null for pictures). current: the booking on the screen, when
 * the items are added to it.
 */
export async function readItems(items, { suppliers, onProgress = () => {}, current = null }) {
  await readAll(items, onProgress);
  const [{ read }, { bookingsIn }] = await Promise.all([import('./reader/index.js'), import('./reader/several.js')]);
  const together = (some) => {
    if (some.length === 1 && some[0].known) {
      addBarcodes(some[0].known, some);
      return { job: some[0].known, marks: {}, text: some[0].source, by: null };
    }
    const seen = some.some((i) => i.kind === 'image' || i.pages?.some((p) => p.ocr));
    const source = seen ? 'image' : some.some((i) => i.kind === 'pdf') ? 'pdf' : 'text';
    const result = read({ pages: some.flatMap((i) => i.pages ?? []), text: some.map((i) => i.text ?? '').join('\n\n') }, { supplierNames: suppliers, source });
    addBarcodes(result.job, some);
    return { ...result, text: seen ? null : result.text };
  };
  return bookingsIn(items, together, current);
}
