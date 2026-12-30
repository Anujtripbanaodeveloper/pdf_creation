// Words with positions → rows (one printed line each) of cells (phrases with a wide gap between them,
// like table columns). Everything the reader finds, it finds on these rows.

export const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
export const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
export const uniq = (list) => [...new Set(list)];

/** One spelling for look-alike characters: dashes, quotes, ligatures, no-break spaces. */
const clean = (s) => String(s ?? '')
  .normalize('NFKC')
  .replace(/[\u2010-\u2015\u2212]/g, '-')
  .replace(/[\u2018\u2019\u201B]/g, "'")
  .replace(/[\u201C\u201D]/g, '"')
  .replace(/[\u00A0\u200B]/g, ' ');

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

/**
 * pages: [{ boxes: [[x0, y0, x1, y1, word, confidence?], …], ocr? }, …], y from the top. pairs: false keeps
 * a line of several "label: value" as it is printed.
 */
export function rowsFromPages(pages, { pairs = true } = {}) {
  const rows = [];
  pages.forEach((page, p) => {
    const words = (page.boxes ?? [])
      .map(([x0, y0, x1, y1, t, c]) => ({ x0: +x0, y0: +y0, x1: +x1, y1: +y1, t: clean(t).trim(), c: c === undefined ? 100 : +c }))
      .filter((w) => w.t && w.x1 >= w.x0 && w.y1 > w.y0);
    // "1King Bed": recognition drops a narrow space after a digit.
    if (page.ocr) for (const w of words) w.t = w.t.replace(/^(\d)(?=[A-Z][a-z]{2})/, '$1 ');
    // "Sara)": a "j" it takes for a bracket. The confidence says to look at it.
    if (page.ocr) for (const w of words) if (/^[A-Z][a-z]+\)$/.test(w.t) && w.c < 90) Object.assign(w, { t: w.t.replace(')', 'j'), c: 0 });
    const lines = page.ocr ? inkLines(words) : fontLines(words);
    // Text recognition gives the ink's box, a PDF the font's box, which is taller: the gap between two
    // words is measured against either.
    const wide = page.ocr ? 1.1 : 0.85;
    for (const line of lines) {
      line.words.sort((a, b) => a.x0 - b.x0);
      const h = median(line.words.map((w) => w.y1 - w.y0));
      const cells = [];
      for (const w of line.words) {
        const cell = cells[cells.length - 1];
        // Small headings in spaced capitals ("GUEST  NAME") have wide word gaps and low ink.
        const gap = page.ocr && CAPS.test(w.t) && CAPS.test(cell?.words.at(-1).t) ? 2.3 : wide;
        if (cell && w.x0 - cell.x1 <= gap * h) {
          cell.words.push(w);
          cell.x1 = Math.max(cell.x1, w.x1);
        } else cells.push({ x0: w.x0, x1: w.x1, words: [w] });
      }
      const clear = page.ocr ? cells.map(withoutIcons).filter(Boolean) : cells;
      const kept = pairs ? clear.flatMap(pairsIn) : clear;
      if (kept.length) rows.push(Object.assign(makeRow(p, h, joinTracked(kept, h)), { ocr: Boolean(page.ocr) }));
    }
  });
  return rows;
}

/** Words of a PDF → lines. Every box has its font's height, so the middles of a line's words agree. */
function fontLines(words) {
  const lines = [];
  for (const w of words.sort((a, b) => a.y0 + a.y1 - b.y0 - b.y1 || a.x0 - b.x0)) {
    const cy = (w.y0 + w.y1) / 2;
    const h = w.y1 - w.y0;
    const last = lines[lines.length - 1];
    if (last && Math.abs(cy - last.cy) <= 0.45 * Math.min(h, last.h)) {
      last.words.push(w);
      last.cy += (cy - last.cy) / last.words.length;
    } else lines.push({ cy, h, words: [w] });
  }
  return lines;
}

/**
 * Words of a picture → lines. A box is as tall as its ink ("on" is lower than "By", "-" is a dot), so
 * each word joins the line it shares most of its height with, the tall words first.
 */
function inkLines(words) {
  const usual = median(words.map((w) => w.y1 - w.y0));
  const lines = [];
  for (const w of words.sort((a, b) => Math.abs(Math.log((a.y1 - a.y0) / usual)) - Math.abs(Math.log((b.y1 - b.y0) / usual)))) {
    const h = w.y1 - w.y0;
    let best = null;
    let most = 0.5;
    for (const line of lines) {
      const near = line.words.reduce((a, b) => (Math.abs(b.x0 - w.x0) < Math.abs(a.x0 - w.x0) ? b : a));
      const shared = (Math.min(w.y1, near.y1) - Math.max(w.y0, near.y0)) / Math.min(h, near.y1 - near.y0);
      if (shared > most && Math.max(h, line.h) < 2.6 * Math.min(h, line.h) + 0.6 * usual) {
        most = shared;
        best = line;
      }
    }
    if (best) best.words.push(w);
    else lines.push({ h, words: [w] });
  }
  for (const line of lines) line.cy = median(line.words.map((w) => (w.y0 + w.y1) / 2));
  return lines.sort((a, b) => a.cy - b.cy);
}

const CAPS = /^[A-Z][A-Z-]+\.?$/;

// What recognition makes of icons, rules and boxes: no letter or digit in it, or one in brackets.
const JUNK = /^(?:[^A-Za-z0-9₹$]+|[([{][A-Za-z0-9][)\]}]?|[A-Z=][,|\]])$/;

/** A cell without the icons before and after its text, or null when it was only an icon. */
function withoutIcons(cell) {
  let { words } = cell;
  while (words.length && JUNK.test(words[0].t) && !/^[-•*+]$/.test(words[0].t)) words = words.slice(1);
  while (words.length && JUNK.test(words.at(-1).t) && !/^\([A-Z]\)$/.test(words.at(-1).t)) words = words.slice(0, -1);
  if (words.length === 1 && words[0].c < 60 && /^[a-z]{1,2}$/.test(words[0].t)) return null;
  return words.length ? { x0: words[0].x0, x1: Math.max(...words.map((w) => w.x1)), words } : null;
}

// Where another "label: value" starts on a line that has one already. A code's label starts one anywhere.
const CODE_LABEL = '(?:airline |hotel |booking )?(?:pnr|conf(?:irmation|\\.)?)(?: ?(?:no|number|code|id)\\.?)?';
const LABELS = [
  '(?:booking|reservation|voucher|e-?ticket|ticket) ?(?:id|no|number|ref(?:erence)?(?: ?(?:no|number))?|status|date)\\.?', 'status', '(?:booked|issued) on',
  'check[ -]?(?:in|out)(?: ?(?:date|time))?', '(?:hotel|property)(?: ?name)?', '(?:lead |primary )?(?:guest|passenger|pax)s?(?: ?names?)?',
  'room ?(?:type|category)', '(?:no\\.? of |number of )?(?:rooms|nights|adults|children|guests)', 'meals?(?: ?plan)?', 'address', 'phone', 'e-?mail',
];
const PAIR = new RegExp(`(?<=^| )${CODE_LABEL}(?= ?:)|(?<=:.* )(?:${LABELS.join('|')})(?= ?:)`, 'gi');

/** "Status: CONFIRMED PNR: AB12CD" → a cell for each label with its value. */
function pairsIn(cell) {
  const starts = [];
  let text = '';
  for (const w of cell.words) {
    if (text) text += ' ';
    starts.push(text.length);
    text += w.t;
  }
  const cuts = uniq([0, ...[...text.matchAll(PAIR)].map((m) => starts.indexOf(m.index)).filter((i) => i > 0)]);
  if (cuts.length < 2) return [cell];
  return cuts.map((from, i) => {
    const words = cell.words.slice(from, cuts[i + 1]);
    const last = words.at(-1);
    if (i < cuts.length - 1) words[words.length - 1] = { ...last, t: last.t.replace(/(?<=.)[,;|]+$/, '') };
    return { x0: words[0].x0, x1: Math.max(...words.map((w) => w.x1)), words };
  });
}

/** Plain text → rows. Cells split at tabs or three spaces; a character counts as half a line's height. */
export function rowsFromText(text, page = 0, { pairs = true } = {}) {
  const rows = [];
  // Bold and italics of a chat message: "*Hotel:* Sea View".
  const plain = clean(text).replace(/(?<![A-Za-z0-9])[*_~]+(?=\S)|(?<=[^\s\d])[*_~]+(?![A-Za-z0-9])/g, '');
  plain.replace(/\r\n?/g, '\n').split('\n').forEach((line, i) => {
    const cells = [];
    for (const m of line.matchAll(/[^\t ]+(?: {1,2}[^\t ]+)*/g)) {
      const words = [...m[0].matchAll(/\S+/g)].map((w) => ({ x0: (m.index + w.index) / 2, x1: (m.index + w.index + w[0].length) / 2, y0: i, y1: i + 1, t: w[0], c: 100 }));
      const cell = { x0: words[0].x0, x1: words.at(-1).x1, words };
      cells.push(...(pairs ? pairsIn(cell) : [cell]));
    }
    if (cells.length) rows.push(makeRow(page, 1, cells));
  });
  return rows;
}

/** Headings printed "C H E C K - I N": the letters go back together, one word per run. */
function joinTracked(cells, h) {
  const out = [];
  for (const cell of cells) {
    const single = cell.words.filter((w) => w.t.length === 1).length;
    cell.tracked = single >= 3 && single >= 0.7 * cell.words.length;
    const prev = out[out.length - 1];
    if (cell.tracked && prev?.tracked && cell.x0 - prev.x1 <= 2.5 * h) {
      prev.parts.push(cell.words);
      prev.words = [...prev.words, ...cell.words];
      prev.x1 = cell.x1;
    } else out.push(Object.assign(cell, { parts: [cell.words] }));
  }
  return out;
}

function makeRow(p, h, cells) {
  let text = '';
  const done = cells.map((c) => {
    const t = c.tracked ? c.parts.map((ws) => ws.map((w) => w.t).join('')).join(' ') : squash(c.words.map((w) => w.t).join(' '));
    if (text) text += '  ';
    const cell = { t, x0: c.x0, x1: c.x1, y0: Math.min(...c.words.map((w) => w.y0)), y1: Math.max(...c.words.map((w) => w.y1)), h: median(c.words.map((w) => w.y1 - w.y0)), at: text.length, conf: [] };
    if (!c.tracked) {
      let at = 0;
      for (const w of c.words) {
        cell.conf.push([at, at + w.t.length, w.c]);
        at += w.t.length + 1;
      }
    }
    text += t;
    return cell;
  });
  const row = { p, h, cells: done, text, y0: Math.min(...done.map((c) => c.y0)), y1: Math.max(...done.map((c) => c.y1)) };
  row.cy = (row.y0 + row.y1) / 2;
  return row;
}

/** The cell that holds a character of the row's text. */
export const cellAt = (row, i) => row.cells.findLast((c) => c.at <= i) ?? row.cells[0];

/** Where a character of the row's text stands across the page. */
export function xAt(row, i) {
  const c = cellAt(row, i);
  return c.x0 + ((c.x1 - c.x0) * Math.min(Math.max(i - c.at, 0), c.t.length)) / Math.max(c.t.length, 1);
}

/** The lowest recognition confidence among the words of a stretch of the row's text (100 in a PDF). */
export function confAt(row, start, end) {
  let conf = 100;
  for (const c of row.cells) for (const [a, b, v] of c.conf) if (c.at + a < end && c.at + b > start) conf = Math.min(conf, v);
  return conf;
}

/** The stretch of the page a heading cell stands over: up to the next cell of its row. */
export function columnOf(row, cell) {
  const i = row.cells.indexOf(cell);
  const prev = row.cells[i - 1];
  const next = row.cells[i + 1];
  return [prev ? Math.max(prev.x1 + 1, cell.x0 - 3 * row.h) : cell.x0 - 3 * row.h, next ? next.x0 - 1 : cell.x1 + 12 * row.h];
}

/** The cells of a row that lie in a column: they start in it, or stand over the heading itself. */
export function inColumn(row, [x0, x1]) {
  return row.cells.filter((c) => (c.x0 >= x0 && c.x0 < x1) || Math.min(c.x1, x1) - Math.max(c.x0, x0) > 0.6 * (c.x1 - c.x0));
}

/**
 * What a label could be naming, best guess first: the text after it in its cell, the cell to its right
 * (with that cell's wrapped lines), and the lines under it. { row, cell, texts: [{ text, parts, row, how, conf }] },
 * parts: the text of each cell in it.
 */
export function labelled(rows, label, { right = true, under = 3, wrapped: most = 3 } = {}) {
  const out = [];
  rows.forEach((row, ri) => {
    for (const cell of row.cells) {
      const m = label.exec(cell.t);
      if (!m || m.index > 14) continue;
      const texts = [];
      const add = (cells, how, r = ri) => {
        const text = squash(cells.map((c) => c.t).join(' '));
        if (text) texts.push({ text, parts: cells.map((c) => c.t), how, row: r, conf: Math.min(100, ...cells.flatMap((c) => c.conf.map(([, , v]) => v))) });
      };
      const rest = cell.t.slice(m.index + m[0].length).replace(/^[\s:#.\-–|]+/, '');
      if (rest) texts.push({ text: rest, parts: [rest], how: 'inline', row: ri, conf: confAt(row, cell.at + cell.t.length - rest.length, cell.at + cell.t.length) });
      if (!rest || rest.length < 4) {
        const next = row.cells[row.cells.indexOf(cell) + 1];
        if (right && next) {
          const wrapped = wrappedBelow(rows, ri, next, cell, most);
          add([next], 'right');
          if (wrapped.length) add([next, ...wrapped], 'wrapped');
        }
        if (right && !next) {
          // The value's lines stand around the label: "12 Sample Road … / ADDRESS / Testville …".
          const around = [ri - 1, ri + 1].flatMap((k) => (rows[k]?.p === row.p && Math.abs(rows[k].cy - row.cy) < 1.05 * row.h && rows[k].cells.length === 1 && rows[k].cells[0].x0 > cell.x1 ? rows[k].cells : []));
          if (around.length) add(around, 'around');
        }
        const column = columnOf(row, cell);
        const found = [];
        let bottom = row.y1;
        for (let k = ri + 1, lines = 0; k < rows.length && lines < under; k += 1) {
          const r = rows[k];
          if (r.p !== row.p || r.y0 - bottom > 4.5 * Math.max(row.h, r.h)) break;
          const cells = inColumn(r, column);
          if (!cells.length) continue;
          bottom = r.y1;
          lines += 1;
          found.push(...cells);
          add(found, 'under', k);
        }
      }
      out.push({ row: ri, cell, texts });
    }
  });
  return out;
}

/** The lines a value goes on to: under it, at the same place, with nothing beside them on the label's side. */
function wrappedBelow(rows, ri, cell, label, most) {
  const out = [];
  let last = cell;
  for (let k = ri + 1; k < rows.length && out.length < most; k += 1) {
    const r = rows[k];
    const c = r.cells[0];
    if (r.p !== rows[ri].p || c.y0 - last.y1 > 0.5 * last.h || Math.abs(c.x0 - cell.x0) > 0.6 * cell.h || c.x0 <= label.x1) break;
    out.push(c);
    last = c;
  }
  return out;
}

/** The first value a label names that take() accepts: { value, row, conf, how, label } or null. */
export function findValue(rows, label, take, options) {
  return findValues(rows, label, take, options)[0] ?? null;
}

/** Every value a label names that take() accepts, one per place the label is printed. */
export function findValues(rows, label, take, options) {
  const out = [];
  for (const place of labelled(rows, label, options)) {
    for (const t of place.texts) {
      const value = take(t.text, t);
      if (!blank(value)) {
        out.push({ value, row: t.row, conf: t.conf, how: t.how, label: place.cell });
        break;
      }
    }
  }
  return out;
}

/**
 * Tables: a row whose cells are known headings, and the records under it. kinds: [[kind, regex], …].
 * A record is a group of lines close together; its text is read column by column. A table that fills its
 * page goes on over the next one. heads: how many cells of the heading row are headings.
 * [{ row, heads, kinds: Set, spans: { kind: [x0, x1, closed] }, records: [{ rows: [k…], cells: { kind: [cell…] } }] }]
 */
export function tablesIn(rows, kinds, need) {
  const kindOf = (t) => kinds.find(([, re]) => re.test(t.replace(/[:*]+$/, '').trim()))?.[0];
  const headings = rows.map((row) => row.cells.map((cell) => ({ kind: kindOf(cell.t), cell })).filter((c) => c.kind));
  const isHeader = (k) => uniq(headings[k].map((h) => h.kind)).length >= 2;
  const out = [];
  rows.forEach((row, ri) => {
    const cols = headings[ri];
    if (!cols.some((c) => c.kind === need) || (!isHeader(ri) && !/name/i.test(cols.find((c) => c.kind === need).cell.t))) return;
    const spanIn = (r, cell) => [...columnOf(r, cell), cell !== r.cells.at(-1)]; // closed: another heading stands right of it
    const columns = cols.map((c) => ({ kind: c.kind, span: spanIn(row, c.cell) }));
    // A heading of two lines ("Baggage / (Check-in | Cabin)") stands a little above or below the others.
    for (const k of [ri - 1, ri + 1]) {
      if (!rows[k] || rows[k].p !== row.p || Math.abs(rows[k].cy - row.cy) > 1.2 * row.h || isHeader(k)) continue;
      for (const h of headings[k]) {
        if (columns.some((c) => c.kind === h.kind)) continue;
        for (const c of columns) if (c.span[0] < h.cell.x0 && c.span[1] >= h.cell.x0) c.span = [c.span[0], h.cell.x0 - 1, true];
        columns.push({ kind: h.kind, span: spanIn(rows[k], h.cell) });
      }
    }
    const records = [];
    const main = columns.find((c) => c.kind === need).span;
    const cellsOf = (r) => {
      const cells = {};
      for (const c of columns) {
        const hit = inColumn(r, c.span);
        if (hit.length) (cells[c.kind] ??= []).push(...hit);
      }
      return cells;
    };
    const heading = (k) => isHeader(k) || headings[k].some((h) => h.kind === need && inColumn(rows[k], main).includes(h.cell));
    // A line that runs across the columns is text after the table.
    const across = (r) => r.cells.some((c) => columns.some((o) => c.x0 < o.span[0] - r.h && c.x1 > o.span[0] + 3 * r.h));
    let { p, y1: bottom } = row;
    for (let k = ri + 1; k < rows.length; k += 1) {
      if (rows[k].p !== p || rows[k].y0 - bottom > (records.length ? 3.3 : 4.5) * rows[k].h || across(rows[k])) {
        // Over the page's end: nothing but a footer stood under it, and the next page starts with a record.
        const next = rows.findIndex((r, i) => i >= k && r.p > p);
        if (!records.length || next < 0 || next - k > 3 || rows[k].ocr) break;
        const first = rows.findIndex((r, i) => i >= next && i < next + 8 && r.p === rows[next].p && (heading(i) || (!across(r) && need in cellsOf(r) && Object.keys(cellsOf(r)).length > 1)));
        if (first < 0) break;
        k = first;
        p = rows[k].p;
        bottom = rows[k].y0 - 1.5 * rows[k].h;
      }
      const r = rows[k];
      if (heading(k)) break;
      const gap = r.y0 - bottom;
      const cells = cellsOf(r);
      if (Object.keys(cells).length) {
        const rec = records[records.length - 1];
        if (rec && gap <= 0.9 * r.h) {
          rec.rows.push(k);
          for (const [kind, hit] of Object.entries(cells)) (rec.cells[kind] ??= []).push(...hit);
        } else records.push({ rows: [k], cells });
      }
      bottom = Math.max(bottom, r.y1);
    }
    out.push({ row: ri, heads: cols.length, kinds: new Set(columns.map((c) => c.kind)), spans: Object.fromEntries(columns.map((c) => [c.kind, c.span])), records });
  });
  return out;
}

export const cellText = (cells) => squash((cells ?? []).map((c) => c.t).join(' '));

/** A line that stops in the middle: "Floating Cottage with" / "Balcony", "(16:00 to" / "18:00)". */
export const unfinished = (t) => /(?:[,&/(+-]|\b(?:with|and|or|of|in|to|for|the|by|at|on|plus))$/i.test(t) || t.split('(').length > t.split(')').length;

/**
 * The lines of a column's cells, each as one text, with the lines one goes on to: it stops in the middle,
 * or the next word had no room left in the column (span, as tablesIn gives it).
 */
export function linesOf(cells, [, right, closed] = []) {
  const out = [];
  for (const c of cells ?? []) {
    const last = out.at(-1);
    const word = ((c.x1 - c.x0) * c.t.split(' ')[0].length) / c.t.length;
    const full = last && closed && last.x1 + word + 0.3 * c.h > right - 0.5 * c.h;
    if (last && (Math.abs(last.y1 - c.y1) < 0.4 * c.h || full || unfinished(last.t) || /^[a-z(]/.test(c.t))) Object.assign(last, { t: squash(`${last.t} ${c.t}`), y1: c.y1, x1: c.x1 });
    else out.push({ t: c.t, y1: c.y1, x1: c.x1 });
  }
  return out.map((l) => l.t);
}

/** Running text: the cells joined into paragraphs, column by column, with wrapped lines put together. */
export function paragraphs(rows) {
  const out = [];
  const BULLET = /^[•·▪●*»>|-]\s*/;
  // A line goes on to the next one only when it fills its column.
  const cells = rows.flatMap((r) => r.cells.map((c) => ({ p: r.p, c })));
  const fills = (p, c) => c.x1 - c.x0 > 0.78 * Math.max(...cells.filter((o) => o.p === p && Math.abs(o.c.x0 - c.x0) < 2.2 * c.h).map((o) => o.c.x1 - o.c.x0));
  rows.forEach((row, ri) => {
    let bullet = false;
    for (const cell of row.cells) {
      if (/^[•·▪●*]$/.test(cell.t)) {
        bullet = true;
        continue;
      }
      const starts = bullet || BULLET.test(cell.t);
      bullet = false;
      const t = cell.t.replace(BULLET, '');
      const prev = starts ? null : out.findLast((q) => q.p === row.p && cell.y0 - q.y1 < 1.3 * cell.h && cell.y0 > q.y0 && Math.abs(cell.x0 - q.x0) < 2.2 * cell.h && Math.abs(cell.h - q.h) < 0.2 * cell.h);
      if (prev && !/[.!?:;]$/.test(prev.t) && (prev.wide || /^[a-z(]/.test(t))) {
        prev.t = `${prev.t} ${t}`;
        prev.y1 = cell.y1;
        prev.wide = fills(row.p, cell);
      } else out.push({ t, p: row.p, row: ri, x0: cell.x0, y0: cell.y0, y1: cell.y1, h: cell.h, wide: fills(row.p, cell) });
    }
  });
  return out.flatMap((q) => q.t.split('|').map((t) => ({ t: squash(t), row: q.row })));
}
