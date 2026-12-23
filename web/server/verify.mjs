/**
 * Checks a finished customer copy by reading the PDF back, for the website and the PC window: the
 * JavaScript version of tools/verify.py, which the command line uses. Same checks, same result shape:
 * every code is in the text exactly as written, no blocked supplier term is, every page of
 * a longer copy says "Page X of Y", no private-use characters, and which fonts the PDF embeds. No page previews:
 * the web page shows the PDF itself.
 */
import fs from 'node:fs';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';

// Parse in this thread: a serverless function has no worker file to start.
globalThis.pdfjsWorker = pdfjsWorker;

function blockedHit(term, text) {
  const t = term.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  return new RegExp(`(?<![A-Za-z0-9])${t}(?![A-Za-z0-9])`, 'i').test(text);
}

/**
 * The text of each page, leaving out rotated letters (the watermark), like verify.py. A rotation
 * has b != 0 in the text matrix; slanted letters (italic drawn from an upright font) have only
 * c != 0 and are kept: Chromium on Linux slants italics that way.
 */
async function pageTexts(bytes) {
  const task = getDocument({ data: bytes, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const texts = [];
    for (let i = 1; i <= pdf.numPages; i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        if (Math.abs(item.transform[1]) > 1e-6) continue;
        text += item.str + (item.hasEOL ? '\n' : '');
      }
      texts.push(text);
      page.cleanup();
    }
    return texts;
  } finally {
    await task.destroy();
  }
}

/** Font names from the PDF's font descriptors: "ABCDEF+Arimo-Regular" -> "Arimo-Regular". */
function fontNames(buffer) {
  const names = new Set();
  for (const m of buffer.toString('latin1').matchAll(/\/FontName\s*\/([^\s/<>[\]()]+)/g)) names.add(m[1].split('+').pop());
  return [...names].sort();
}

/** verifier(pdfFile, doc, terms) for renderJob: returns what verify.py prints with --json. */
export async function verifyPdfJs(pdfFile, doc, terms) {
  const buffer = fs.readFileSync(pdfFile);
  const texts = await pageTexts(new Uint8Array(buffer));
  const full = texts.join('\n');
  const flat = full.replace(/\s+/g, ' ');
  const squash = (s) => s.replace(/\s+/g, '');
  const result = { pages: texts.length, codes: [], blocked_hits: [], page_numbers_ok: true, pua_chars: [], fonts: fontNames(buffer), previews: [] };
  for (const c of doc.codes) {
    const value = String(c.value);
    // pdf.js splits text runs differently from pdfplumber: also accept the value with the spacing removed.
    result.codes.push({ label: c.label, value, found: full.includes(value) || flat.includes(value) || squash(full).includes(squash(value)) });
  }
  result.blocked_hits = terms.filter((t) => String(t).trim() && blockedHit(String(t), flat));
  texts.forEach((t, i) => {
    if (texts.length > 1 && !squash(t).includes(`Page${i + 1}of${texts.length}`)) result.page_numbers_ok = false;
  });
  const pua = new Set();
  for (const ch of full) {
    const cp = ch.codePointAt(0);
    if (cp >= 0xe000 && cp <= 0xf8ff) pua.add(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
  }
  result.pua_chars = [...pua].sort();
  result.ok = result.codes.every((c) => c.found) && !result.blocked_hits.length && result.page_numbers_ok && !result.pua_chars.length;
  return result;
}
