// What the person pastes, drops or chooses → the booking. Pictures, Word files and text are read here in
// the browser; only a PDF goes to the server, which deletes it as soon as it has been read.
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

export const release = (items) => items.forEach((i) => i.url && URL.revokeObjectURL(i.url));

const recognise = async (blob) => (await import('./ocr.js')).readPicture(blob);
const blobOf = (dataUrl) => new Blob([Uint8Array.from(atob(dataUrl.split(',')[1]), (c) => c.charCodeAt(0))]);

/** Fills item.pages (words with places) or item.text; a PDF of a known supplier also gets item.known. */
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
    item.pages = pdf.pages ?? [];
    // A scanned PDF has no text: its pages come back as pictures.
    for (const url of pdf.images ?? []) item.pages.push(await recognise(blobOf(url)));
  }
}

/** The airline's barcodes in a PDF, one for each passenger in the ticket's order. Any other number: none is used. */
function addBarcodes(job, items) {
  const barcodes = items.flatMap((i) => i.barcodes ?? []);
  const passengers = job?.air?.passengers ?? [];
  if (passengers.length && barcodes.length === passengers.length) passengers.forEach((p, i) => { p.barcode = barcodes[i]; });
}

/** items → { job, marks, text }. text: what the supplier's own file says, to check typed codes against (null for pictures). */
export async function readItems(items, { suppliers, onProgress = () => {} }) {
  for (const [i, item] of items.entries()) {
    onProgress(items.length > 1 ? `Reading ${i + 1} of ${items.length}…` : 'Reading…');
    await readItem(item);
  }
  if (items.length === 1 && items[0].known) {
    addBarcodes(items[0].known, items);
    return { job: items[0].known, marks: {}, text: items[0].source };
  }
  const { read } = await import('./reader/index.js');
  const source = items.some((i) => i.kind === 'image') ? 'image' : items.some((i) => i.kind === 'pdf') ? 'pdf' : 'text';
  const input = { pages: items.flatMap((i) => i.pages ?? []), text: items.map((i) => i.text ?? '').join('\n\n') };
  const result = read(input, { supplierNames: suppliers, source });
  addBarcodes(result.job, items);
  const exact = items.every((i) => i.kind !== 'image' && !(i.pages ?? []).some((p) => p.ocr));
  return { ...result, text: exact ? result.text : null };
}
