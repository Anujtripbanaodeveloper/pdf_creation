// A document that is not a ticket (a tour plan, a quote, a letter) → its own text, line by line, for our
// layout. Nothing is interpreted. render.mjs leaves out the supplier's details and, unless asked, prices.
import { uniq } from './layout.js';

const PAGE_NO = /\bpage\s*\d+(?:\s*(?:of|\/)\s*\d+)?\b/i;
const MIN_LINES = 3; // fewer than this is not a document: a picture that could not be read

const usual = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const sameText = (row) => row.text.replace(/\d+/g, '#').toLowerCase();

/** rows → { title, blocks } or null. A block is { h: heading, big }, { p: paragraph } or { cells: [[x, text]] }, x from 0 to 1. */
export function readDocument(rows) {
  if (rows.length < MIN_LINES) return null;
  // The source's own page headers and footers: the same line on several pages prints once, page numbers never.
  const pagesOf = new Map();
  for (const r of rows) pagesOf.set(sameText(r), (pagesOf.get(sameText(r)) ?? new Set()).add(r.p));
  const seen = new Set();
  const kept = rows.filter((r) => {
    const key = sameText(r);
    if (PAGE_NO.test(r.text) && r.text.length < 120 && (pagesOf.get(key).size > 1 || r.text.replace(PAGE_NO, '').trim() === '')) return false;
    if (pagesOf.get(key).size < 2 || pagesOf.get(key).size < new Set(rows.map((x) => x.p)).size) return true;
    return !seen.has(key) && seen.add(key);
  });
  const body = usual(kept.map((r) => r.h));
  const left = Math.min(...kept.map((r) => r.cells[0].x0));
  const right = Math.max(...kept.map((r) => r.cells.at(-1).x1));
  const at = (x) => Math.round((1000 * (x - left)) / Math.max(right - left, 1)) / 1000;

  // "1½" comes out of a PDF as "11⁄2".
  for (const r of kept) for (const c of r.cells) c.t = c.t.replace(/(\d)(\d)\u2044(\d)/g, '$1 $2/$3').replace(/\u2044/g, '/');

  const blocks = [];
  let open = null; // the paragraph the next line may continue
  for (const [i, r] of kept.entries()) {
    const before = kept[i - 1];
    const [cell] = r.cells;
    if (r.cells.length === 1 && r.h >= 1.2 * body && cell.t.length < 100) {
      blocks.push({ h: cell.t, big: r.h >= 1.35 * body });
      open = null;
    } else if (r.cells.length === 1 && at(cell.x0) < 0.12) {
      const follows = open && before.p === r.p && Math.abs(before.h - r.h) < 0.15 * body && Math.abs(before.cells[0].x0 - cell.x0) < r.h && r.y0 - before.y1 < 0.6 * r.h;
      // A line that stopped well before the right edge ended its paragraph; a bullet or number starts one.
      const ended = before && at(before.cells[0].x1) < 0.8;
      if (follows && !ended && !/^(?:[•\-*▪✓]|\d{1,2}[.):])\s/.test(cell.t)) open.p += ` ${cell.t}`;
      else blocks.push(open = { p: cell.t });
    } else {
      blocks.push({ cells: r.cells.map((c) => [at(c.x0), c.t]) });
      open = null;
    }
  }
  const title = uniq(blocks.filter((b) => b.h).map((b) => b.h))[0] ?? blocks.map((b) => b.p).find(Boolean) ?? 'Document';
  return { title: title.slice(0, 80), blocks };
}
