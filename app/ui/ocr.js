/*
 * Reads a screenshot or photo in the browser with Tesseract (open source, served by this site): the
 * picture never leaves the PC. Two passes run side by side, the picture as it is and one with every
 * background flattened to white, and the surer word wins at each spot.
 */
import { findRupees, flatten, mergeWords, wipe, withRupees } from './reader/picture.js';

const FILES = '/ocr/7'; // web/vendor.mjs puts the engine there; change both when it is updated
const PASSES = [{ mode: '6', prepare: stretch }, { mode: '11', prepare: flatten }];
const MAX_PIXELS = 12e6;

let engine = null;

/** Starts the engine, once. Called as the page opens, so the first screenshot does not wait for it. */
export function startOcr() {
  engine ??= (async () => {
    const { createWorker } = (await import(`${FILES}/tesseract.esm.min.js`)).default;
    const start = () => createWorker('eng', 1, { workerPath: `${FILES}/worker.min.js`, corePath: FILES, langPath: FILES, workerBlobURL: false, cacheMethod: 'none' });
    // A small PC runs the passes one after the other.
    const strong = (navigator.hardwareConcurrency ?? 4) >= 4 && (navigator.deviceMemory ?? 8) >= 4;
    return Promise.all(Array.from({ length: strong ? 2 : 1 }, start));
  })().catch((e) => {
    engine = null; // the next picture tries again
    throw e;
  });
  return engine;
}

/** One byte per pixel, on white where the picture is transparent. */
function greyOf(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const grey = new Uint8ClampedArray(data.length / 4);
  for (let i = 0; i < grey.length; i += 1) grey[i] = 0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2];
  return grey;
}

/** The picture with its full contrast, and dark text on light when it was a dark-mode screen. */
function stretch(grey) {
  const count = new Uint32Array(256);
  for (const v of grey) count[v] += 1;
  const level = (share) => {
    let v = 0;
    for (let seen = count[0]; seen < share * grey.length && v < 255; seen += count[v]) v += 1;
    return v;
  };
  const [low, middle, high] = [level(0.01), level(0.5), level(0.99)];
  const scale = 255 / Math.max(high - low, 1);
  return grey.map((v) => (middle < 110 ? 255 - (v - low) * scale : (v - low) * scale));
}

/** Screen text is small for the engine: it reads best with the picture enlarged. */
function enlargement(width, height) {
  const wanted = width <= 1000 ? 3 : width <= 1500 ? 2.5 : width <= 2100 ? 2 : 1;
  return Math.min(wanted, Math.sqrt(MAX_PIXELS / (width * height)));
}

/** Grey pixels, enlarged. */
function enlarge(grey, width, height, scale) {
  const small = new OffscreenCanvas(width, height);
  const image = new ImageData(width, height);
  const pixels = new Uint32Array(image.data.buffer);
  for (let i = 0; i < grey.length; i += 1) pixels[i] = 0xff000000 | (grey[i] * 0x010101);
  small.getContext('2d').putImageData(image, 0, 0);
  const [w, h] = [Math.round(width * scale), Math.round(height * scale)];
  const large = new OffscreenCanvas(w, h);
  const ctx = large.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i += 1) out[i] = data[4 * i];
  return { grey: out, width: w, height: h };
}

/** As a PGM file: the simplest picture the engine opens, with no encoding to wait for. */
const fileOf = ({ grey, width, height }) => new Blob([`P5 ${width} ${height} 255\n`, grey]);

const wordsOf = (data) => (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words.map((w) => [w.bbox.x0, w.bbox.y0, w.bbox.x1, w.bbox.y1, w.text, w.confidence]))));

/** A picture (a File or Blob) → one page for the reader: { ocr: true, boxes: [[x0, y0, x1, y1, word, confidence], …] }. */
export async function readPicture(blob) {
  const workers = await startOcr();
  const bitmap = await createImageBitmap(blob);
  const { width, height } = bitmap;
  const grey = greyOf(bitmap);
  bitmap.close();
  const scale = enlargement(width, height);
  const pictures = PASSES.map(({ prepare }) => enlarge(prepare(grey, width, height), width, height, scale));
  const flat = pictures[1];
  const rupees = findRupees(flat.grey, flat.width, flat.height);
  for (const p of pictures) for (const sign of rupees) wipe(p.grey, p.width, sign);
  const pass = async (i, worker) => {
    await worker.setParameters({ tessedit_pageseg_mode: PASSES[i].mode });
    return wordsOf((await worker.recognize(fileOf(pictures[i]), {}, { blocks: true, text: false })).data);
  };
  const words = [];
  if (workers.length > 1) words.push(...(await Promise.all(PASSES.map((_, i) => pass(i, workers[i])))));
  else for (const i of PASSES.keys()) words.push(await pass(i, workers[0]));
  return { ocr: true, boxes: withRupees(mergeWords(...words), rupees) };
}
