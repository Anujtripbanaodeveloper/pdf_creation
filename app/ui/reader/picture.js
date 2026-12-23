// A screenshot, made ready for text recognition: dark text on white everywhere, whatever the colours.

/**
 * Each pixel becomes its distance from the background around it, so white text on a dark or coloured
 * badge reads like any other text. grey: one byte per pixel. The background is the median of small
 * tiles, which text never fills by half.
 */
export function flatten(grey, width, height, tile = 20) {
  const out = new Uint8ClampedArray(width * height);
  const count = new Uint16Array(256);
  for (let ty = 0; ty < height; ty += tile) {
    const y1 = Math.min(ty + tile, height);
    for (let tx = 0; tx < width; tx += tile) {
      const x1 = Math.min(tx + tile, width);
      count.fill(0);
      for (let y = ty; y < y1; y += 1) for (let x = tx; x < x1; x += 1) count[grey[y * width + x]] += 1;
      const half = ((y1 - ty) * (x1 - tx)) / 2;
      let back = 0;
      for (let seen = count[0]; seen < half; seen += count[back]) back += 1;
      for (let y = ty; y < y1; y += 1) {
        for (let x = tx; x < x1; x += 1) {
          const i = y * width + x;
          out[i] = 255 - Math.abs(grey[i] - back) * 1.7;
        }
      }
    }
  }
  return out;
}

const overlap = (a, b) => {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? (w * h) / Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1])) : 0;
};

/** A box far wider than its letters runs into the next column: cut to what they need. Spaced capitals are wide. */
function tight(w) {
  const h = w[3] - w[1];
  const { length } = w[4];
  return length > 1 && !/^[A-Z.-]+$/.test(w[4]) && w[2] - w[0] > 1.1 * h * length ? [w[0], w[1], Math.round(w[0] + 0.65 * h * length), ...w.slice(3)] : w;
}

/**
 * Two readings of one picture, put together: at each spot, the surer word. words: [x0, y0, x1, y1,
 * text, confidence]. A word read with little confidence is kept only next to a sure one: alone, it is
 * a logo or a photo.
 */
export function mergeWords(...passes) {
  const all = passes.flat().filter((w) => /[A-Za-z0-9₹$€£&()/+-]/.test(w[4])).map(tight);
  if (!all.length) return [];
  const usual = all.map((w) => w[3] - w[1]).sort((a, b) => a - b)[Math.floor(all.length / 2)];
  const surest = all
    .filter((w) => w[5] >= 60 || w[3] - w[1] < 3 * usual)
    .sort((a, b) => b[5] + Math.min(b[4].length, 6) - a[5] - Math.min(a[4].length, 6));
  const out = [];
  for (const w of surest) {
    if (out.some((o) => overlap(o, w) > 0.35)) continue;
    const h = w[3] - w[1];
    const besideSure = (o) => o[5] >= 60 && Math.max(o[0] - w[2], w[0] - o[2]) < 1.5 * h && Math.min(o[3], w[3]) - Math.max(o[1], w[1]) > 0.5 * h;
    if (w[5] > 20 || (/[A-Za-z0-9]{2}/.test(w[4]) && out.some(besideSure))) out.push(w);
  }
  for (const w of out) {
    w[4] = w[4].replace(/^Intemational/, 'International'); // "rn" read as "m"
    // Letters drawn alike in both cases: "w4QTZM" is W4QTZM. Only in a code (it has a digit), never in a name.
    if (/^(?=.*\d)(?=.*[A-Z])(?![A-Z][a-z]+\d+$)[A-Z\dckopsuvwxz]{5,8}$/.test(w[4])) w[4] = w[4].toUpperCase();
  }
  return out;
}

// ---------------------------------------------------------------- the ₹ sign

/** Every separate shape of ink in the picture, as [x0, y0, x1, y1]. */
function shapes(ink, width, height) {
  const boxes = [];
  const parent = [];
  const root = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  let above = [];
  for (let y = 0; y < height; y += 1) {
    const runs = [];
    let a = 0; // the first run above that can still touch
    for (let x = 0; x < width; x += 1) {
      if (!ink(x, y)) continue;
      const start = x;
      while (x + 1 < width && ink(x + 1, y)) x += 1;
      let id = -1;
      while (a < above.length && above[a].end < start - 1) a += 1;
      for (let k = a; k < above.length && above[k].start <= x + 1; k += 1) {
        const other = root(above[k].id);
        if (id < 0) id = other;
        else if (other !== id) {
          const [into, from] = [boxes[id], boxes[other]];
          boxes[id] = [Math.min(into[0], from[0]), Math.min(into[1], from[1]), Math.max(into[2], from[2]), Math.max(into[3], from[3])];
          parent[other] = id;
        }
      }
      if (id < 0) {
        id = boxes.length;
        parent.push(id);
        boxes.push([start, y, x, y]);
      } else boxes[id] = [Math.min(boxes[id][0], start), boxes[id][1], Math.max(boxes[id][2], x), y];
      runs.push({ start, end: x, id });
    }
    above = runs;
  }
  return boxes.filter((_, i) => parent[i] === i);
}

/** ₹ has two bars right across its upper half, joined on the right only. No letter or digit has ("ff" joins twice). */
function isRupee(ink, [x0, y0, x1, y1]) {
  const [w, h] = [x1 - x0 + 1, y1 - y0 + 1];
  if (h < 14 || h > 160 || w < 0.4 * h || w > 1.05 * h) return false;
  const covered = (y, from, to) => {
    let n = 0;
    for (let x = from; x <= to; x += 1) n += ink(x, y);
    return n / (to - from + 1);
  };
  const bars = [];
  for (let y = y0; y <= y1; y += 1) {
    if (covered(y, x0, x1) < 0.72) continue;
    if (bars.length && y - bars.at(-1)[1] === 1) bars.at(-1)[1] = y;
    else bars.push([y, y]);
  }
  if (bars.length !== 2 || bars[0][0] - y0 > 0.12 * h || bars[1][1] - y0 > 0.55 * h) return false;
  const [from, to] = [bars[0][1] + 1, bars[1][0] - 1];
  if (to <= from) return false;
  const middle = Math.round((from + to) / 2);
  const joins = [];
  for (let x = x0; x <= x1; x += 1) if (ink(x, middle) && (x === x0 || !ink(x - 1, middle))) joins.push(x);
  return joins.length === 1 && joins[0] - x0 > 0.3 * w;
}

/**
 * The ₹ signs in a flattened picture. The text recognition has no ₹ and reads it as a digit ("₹3,000"
 * → "33,000"), so ocr.js wipes these out of the picture first; withRupees() puts them back.
 */
export function findRupees(grey, width, height) {
  const ink = (x, y) => (grey[y * width + x] < 140 ? 1 : 0);
  return shapes(ink, width, height).filter((box) => isRupee(ink, box));
}

/** Paints a box over with the colour just left of it. */
export function wipe(grey, width, [x0, y0, x1, y1]) {
  const back = grey[y0 * width + Math.max(0, x0 - 3)];
  for (let y = Math.max(0, y0 - 1); y <= y1 + 1; y += 1) grey.fill(back, y * width + Math.max(0, x0 - 1), Math.min(y * width + x1 + 2, (y + 1) * width));
}

/** Gives each ₹ back to the number on its right. words: [x0, y0, x1, y1, text, confidence]. */
export function withRupees(words, signs) {
  for (const [x0, y0, x1, y1] of signs) {
    const h = y1 - y0;
    const next = words
      .filter((w) => w[0] > x0 && w[0] - x1 < 1.2 * h && Math.min(w[3], y1) - Math.max(w[1], y0) > 0.4 * h && /^\d/.test(w[4]))
      .sort((a, b) => a[0] - b[0])[0];
    if (next) [next[0], next[4]] = [x0, `₹${next[4]}`];
  }
  return words;
}
