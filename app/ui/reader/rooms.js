// The rooms of a hotel voucher: from a table, from blocks one under the other (over as many pages as
// they take), or from labels. Each with its bed, its meals and its people.
import { cellText, findValue, labelled, linesOf, squash, tablesIn, unfinished, uniq } from './layout.js';
import { namesIn } from './values.js';

// ---------------------------------------------------------------- beds, meals, people

const SIZES = 'king|queen|twin|double|single|full|sofa|bunk';
const BED = new RegExp(`\\b(?:(\\d{1,2})\\s*(?:x\\s*)?)?(${SIZES})(?:\\s*-?\\s*size)?\\s*-?\\s*beds?\\b`, 'gi');
// A line of beds and nothing else ("1 King Bed or 2 Twin Beds") is never a room's name.
const ONE_BED = `(?:\\d{1,2}\\s*(?:x\\s*)?)?(?:(?:extra|super|large|small)\\s+)*(?:${SIZES}|day|roll-?away)(?:\\s*-?\\s*size)?\\s*-?\\s*(?:beds?)?`;
const BEDS_ONLY = new RegExp(`^${ONE_BED}(?:\\s*(?:,|/|&|\\+|and|or)\\s*${ONE_BED})*$`, 'i');

/** "1 Queenbed, 1 Sofabed" → "1 Queen bed, 1 Sofa bed" · "King size bed" → "King bed" · null without a bed. */
export function bedOf(text) {
  const beds = [...String(text ?? '').matchAll(BED)].map(([, n, size]) => `${n ? `${Number(n)} ` : ''}${size[0].toUpperCase()}${size.slice(1).toLowerCase()} bed${n > 1 ? 's' : ''}`);
  return beds.length ? uniq(beds).join(', ') : null;
}

const MEALS = [
  ['EP', /\broom\s+only\b|\bEP\b/i],
  ['AP', /\bfull\s+board\b|\bAP\b|\ball\s+meals\b/i],
  ['MAP', /\bhalf\s+board\b|\bMAP\b|\bbreakfast\s*(?:,|&|and|\+)\s*(?:lunch\s*(?:or|\/)\s*)?dinner\b/i],
  ['CP', /\bbreakfast\b|\bCP\b/i],
];

/** { meal_plan: 'CP', meal_words: 'Breakfast included' } for a short text about meals, else null. */
export function mealOf(text) {
  if (!text || text.length > 60) return null;
  const code = MEALS.find(([, re]) => re.test(text))?.[0];
  if (!code) return null;
  const words = squash(text.replace(/^[•·\-*]\s*/, '').replace(/^meal\s+plan\s*:\s*/i, '').replace(new RegExp(`^${code}\\s*[-(]?\\s*`), '').replace(/\)$/, ''));
  return { meal_plan: code, meal_words: /[a-z]{4}/i.test(words) ? words : null };
}

/** "2 Adults & 1 Child (7 yrs)" · "2 children (5 & 8 yrs)" · "Child age: 5 years" · "1 Child  9yrs" */
export function occupancyOf(text) {
  const adults = /(\d{1,2})\s*adults?\b/i.exec(text)?.[1];
  const children = /(\d{1,2})\s*(?:child(?:ren)?|kids?)\b/i.exec(text)?.[1];
  const stated = /\(([^()]*\d[^()]*?)\s*(?:y(?:ea)?rs?|y\/o|y)\b/i.exec(text)?.[1] ?? /\bages?\s*:?\s*([\d,&\s]+)(?:y|$)/i.exec(text)?.[1]
    ?? /\bchild(?:ren)?\s+((?:\d{1,2}\s*y(?:ea)?rs?\W*)+)/i.exec(text)?.[1];
  const ages = stated ? stated.match(/\d{1,2}/g).map(Number) : [];
  const out = { adults: adults ? Number(adults) : null, children_ages: ages };
  if (children && Number(children) !== ages.length) out.children = Number(children);
  return out;
}

/** "2 Adults" · "2 Adults, 1 Child (4 yrs)", each in a cell of its own: one for every room, when there are as many. */
export const inEachRoom = (rows) => rows.flatMap((r) => r.cells).map((c) => c.t).filter((t) => /^\d{1,2}\s*adults?(?:\s*[,&+]\s*\d{1,2}\s*child(?:ren)?(?:\s*\([^)]*\))?)?$/i.test(t)).map(occupancyOf);

/** The people of the whole booking, as the voucher sums them up, or null. */
export function everybody(rows) {
  const named = findValue(rows, /^(?:occupancy|(?:(?:no\.?|number|total)\s*(?:of\s*)?)?(?:guests?|pax|persons))(?=$|\s*:)/i, (t) => (/\d\s*adults?\b/i.test(t) ? t : null))?.value;
  if (named) return occupancyOf(named);
  // A line of its own: "2 Adults", and "1 Child  9yrs" under it. "The rate covers 2 adults" is a rule.
  const k = rows.findIndex((r) => r.cells.some((c) => c.t.length < 45 && /\b\d{1,2}\s*adults?\b/i.test(c.t)));
  if (k >= 0) {
    const cell = rows[k].cells.find((c) => c.t.length < 45 && /\b\d{1,2}\s*adults?\b/i.test(c.t));
    const child = /\bchild/i.test(cell.t) ? null : rows.slice(k, k + 4).find((r) => r.p === rows[k].p && r.cells.some((c) => /^\d{1,2}\s*child(?:ren)?\b/i.test(c.t)));
    return occupancyOf(`${cell.t} ${child?.cells.filter((c) => /^\d{1,2}\s*(?:child|y(?:ea)?rs?\b)/i.test(c.t)).map((c) => c.t).join(' ') ?? ''}`);
  }
  const adults = countBy(rows, /^(?:no\.?\s*of\s*)?adults?(?=$|\s*:)/i);
  const children = countBy(rows, /^(?:no\.?\s*of\s*)?child(?:ren)?(?=$|\s*:)/i);
  return adults ? { adults, children_ages: [], ...(children ? { children } : {}) } : null;
}

const countBy = (rows, label) => Number(findValue(rows, label, (t) => /^\d{1,2}(?=$|\s)/.exec(t)?.[0])?.value) || null;

/** How many stay in all the rooms together, in words: "8 adults", "4 guests". Null when the voucher does not say. */
export function peopleInAll(rows, all) {
  const words = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  if (all?.adults) {
    const children = all.children ?? all.children_ages.length;
    return [words(all.adults, 'adult', 'adults'), children ? words(children, 'child', 'children') : ''].filter(Boolean).join(', ');
  }
  const beside = rows.flatMap((r) => r.cells).map((c) => /^(\d{1,2})\s+(?:guests?|pax|persons?)$/i.exec(c.t)?.[1]).find(Boolean);
  const guests = countBy(rows, /^(?:(?:no\.?|number|total)\s*(?:of\s*)?)?(?:guests|pax|persons)(?=$|\s*:)/i) ?? Number(beside);
  return guests ? words(guests, 'guest', 'guests') : null;
}

export const newRoom = (type, more) => ({ type: type || null, bed: null, meal_plan: null, meal_words: null, adults: null, children_ages: [], guests: [], ...more });

// ---------------------------------------------------------------- a room's name

const ROOM_WORD = /\b(?:rooms?|suites?|villas?|cottages?|studios?|chalets?|tents?|apartments?|bungalows?|cabins?|houseboats?|deluxe|superior|premium|executive|twin|king|queen|double)\b/i;
const NOT_TYPE = /^(?:\d+\s+)?rooms?(?:\s*\d+)?$|^(?:no\.?|number)\s*of\b|^(?:bed(?:ding|s)?|inclusions?)$|\b\d+\s*(?:adults?|guests?|child(?:ren)?|nights?)\b|\b(?:amenities|features|facilities|service|type|category|details|only|policy|terms|total|charges?|contact|confirmation|requests?)\b/i;
const isType = (t) => t.length <= 70 && /^(?:\d{1,2}\s*(?:[x×]\s*)?)?[A-Z]/.test(t) && ROOM_WORD.test(t) && !NOT_TYPE.test(t) && !BEDS_ONLY.test(t) && !/[.:!?]$/.test(t);

/** "5 X Classic Room" → 5 of them · "1 × Garden View Room" → 1 · "2 Deluxe Rooms" → 2 × "Deluxe Room" · "Room 1: Deluxe" → "Deluxe" */
function countedType(text) {
  const t = text.replace(/^room\s*\d{1,2}\s*[:.)-]\s*(?=[A-Z\d])/i, '');
  const times = /^(\d{1,2})\s*[x×]\s*(?=[A-Z])/i.exec(t);
  if (times) return { n: Number(times[1]), type: t.slice(times[0].length) };
  const several = /^(\d{1,2})\s+((?!bed)[A-Z]\D*\b(?:room|suite|cottage|villa|tent|apartment))s$/i.exec(t);
  return several ? { n: Number(several[1]), type: several[2] } : { n: 1, type: t };
}

/** What the lines about one room say of its bed, meals and people. */
function detailsOf(lines) {
  const parts = lines.flatMap((t) => t.split(/\s*[|·]\s*/)).filter((t) => t.length < 60);
  const adults = parts.find((t) => /^\(?\d{1,2}\s*adults?\b/i.test(t)) ?? parts.find((t) => t.length < 40 && /\b\d{1,2}\s*adults?\b/i.test(t));
  const child = parts.find((t) => t !== adults && /^\d{1,2}\s*child(?:ren)?\b/i.test(t));
  return {
    bed: parts.map(bedOf).find(Boolean) ?? null,
    ...parts.map(mealOf).find(Boolean),
    ...(adults ? occupancyOf(`${adults} ${child ?? ''}`) : {}),
  };
}

/**
 * One entry of the rooms found: { n: how many rooms it stands for, room: as the job wants it, guests: the
 * names beside it, conf: its confirmation number(s), sure: how surely that was read, inclusions, alone: it
 * names the kind of room, not one room of several }.
 */
const entry = (type, n, details, more) => ({ n, room: newRoom(n > 1 ? `${n} × ${type}` : type, details), guests: [], conf: null, sure: 100, inclusions: [], alone: false, ...more });
export const total = (entries) => entries.reduce((n, e) => n + e.n, 0);
export const kindOf = (e) => String(e.room.type).replace(/^\d+ × /, '');

/** Rooms alike, and nothing says how many people are in each: one line for all of them, "4 × Deluxe Room". */
export function alikeAsOne(found) {
  const [first, ...rest] = found;
  const same = (e) => JSON.stringify({ ...e.room, type: kindOf(e) }) === JSON.stringify({ ...first.room, type: kindOf(first) });
  if (!rest.length || first.room.adults !== null || !first.room.type || !rest.every((e) => same(e) && !e.guests.length)) return found;
  const n = total(found);
  return [{ ...first, n, room: { ...first.room, type: `${n} × ${kindOf(first)}` }, inclusions: uniq(found.flatMap((e) => e.inclusions)) }];
}

// ---------------------------------------------------------------- what comes with a room

export const BULLET = /^[•·▪●*]\s*/;
// A rule, the rate or the supplier's website: not something the guest gets.
const NOT_GIVEN = /\b(?:please\s+note|website|rates?|extra\s+person|charges?|tax(?:es)?|terms\s+and\s+conditions|cancel\w*|refund\w*|minimum|pay\s+now|not\s+(?:supported|allowed|permitted|included|available))\b/i;

/** What the guest gets, tidied: '• "Selfparking included"' → "Selfparking included". Rules are left for the hotel's policies. */
export function given(items, isSupplier) {
  return items
    .map((t) => squash(t.replace(BULLET, '').replace(/^["\s+-]+|["\s]+$/g, '').replace(/^rate\s+(?:is\s+)?inclusive\s+of\s+/i, '').replace(/^([^.]*)\.$/, '$1')))
    .filter((t) => t.length > 2 && t.length <= 400 && !NOT_GIVEN.test(t) && !isSupplier(t))
    .map((t) => t[0].toUpperCase() + t.slice(1));
}

/** The items of a list: bulleted, one a line, or running text with commas ("Bed and Breakfast,Free Wi-Fi ,Welcome" / "Drink"). */
export function itemsOf(cells) {
  if (cells?.some((c) => BULLET.test(c.t))) return cells.reduce((out, c) => (BULLET.test(c.t) || !out.length ? [...out, c.t] : [...out.slice(0, -1), `${out.at(-1)} ${c.t}`]), []);
  const lines = linesOf(cells);
  const running = cells?.length > 1 ? cells.some((c) => /,\S|\s,/.test(c.t)) : lines[0]?.split(',').length > 3;
  return running ? cellText(cells).split(/\s*,\s*(?:and\s+)?|\s*\.\s+(?=[A-Z])/) : lines;
}

// ---------------------------------------------------------------- in a table

const COLUMNS = [
  ['type', /^(?:room\s+(?:type|name|category)|type(?:\s+of\s+room)?)$/i],
  ['number', /^(?:room(?:\s*(?:no\.?|#))?|(?:(?:s|sr|sl)\.?\s*)?no\.?|#)$/i],
  ['count', /^(?:(?:no\.?|number)\s*of\s*)?rooms$|^qty$/i],
  ['guests', /^(?:(?:no\.?|number)\s*of\s*)?(?:guests|pax|persons)$|^occupancy$/i],
  ['adults', /^adults?$/i],
  ['children', /^child(?:ren)?(?:\s*\(ages?\))?$/i],
  ['bed', /^bed(?:ding|s)?(?:\s+type)?$/i],
  ['name', /^guests?\s*names?(?:\(s\))?$|^guest$|^(?:primary|lead)\s+guest$/i],
  ['meal', /^(?:meals?(?:\s*(?:plan|type))?|board(?:\s+basis)?)$/i],
  ['conf', /^(?:hotel\s+)?conf(?:irmation)?\.?\s*(?:nos?\.?|numbers?|#|codes?)$/i],
  ['incl', /^(?:inclusions?|included)$/i],
  ['other', /^(?:guest\s+)?contact(?:\s+details)?$|^(?:check[\s-]*(?:in|out)|nights|rate|amount|price|status)$/i],
];
// "Guests | Room": the room's name under a heading that says no more than "Room".
const LOOSE = [['type', /^room$/i], ...COLUMNS.filter(([kind]) => kind !== 'type' && kind !== 'number')];

// More headings than values in the row: "Room category | Floating Cottage | Meal plan | CP" is a form.
const roomTables = (rows, kinds) => tablesIn(rows, kinds, 'type').filter((t) => 2 * t.heads > rows[t.row].cells.length);

function inTable(rows, stated, isSupplier) {
  for (const kinds of [COLUMNS, LOOSE]) {
    const tables = roomTables(rows, kinds);
    let found = [];
    let page = null;
    for (const table of tables) {
      const read = roomsOf(table, kinds === LOOSE, stated, isSupplier);
      if (!found.length) [found, page] = [read, rows[table.row].p];
      // The same headings again on a later page: the table goes on, up to the number of rooms stated.
      else if (rows[table.row].p > page && total(found) + total(read) <= stated) found = [...found, ...read];
    }
    if (found.length) return found;
  }
  return [];
}

const digits = (t) => Number(/^(?:rooms?\s*)?(\d{1,2})$/i.exec(t)?.[1]);

function roomsOf({ records, spans }, loose, stated, isSupplier) {
  const lines = [];
  for (const { cells } of records) {
    const [type, ...more] = linesOf(cells.type, spans.type);
    if (!type || (!loose && NOT_TYPE.test(type)) || (lines.length && Object.keys(cells).length < 2)) continue;
    if (loose && !isType(type)) break;
    lines.push({ cells, type, more });
  }
  // "1 Deluxe Room": the room's number stands close to its name. "1 Bedroom Villa" is a name.
  const near = lines.map((l) => /^(\d{1,2}) ((?!bed|king|queen|twin|double|single|bhk|x )[A-Z].*)$/i.exec(l.type));
  const numbered = lines.every((l, i) => !l.cells.number && !l.cells.count && Number(near[i]?.[1]) === i + 1);
  // A column "Rooms" holds how many there are, or the rooms' numbers: 1, 2, 3.
  const counts = lines.map((l) => digits(cellText(l.cells.count)));
  const runs = counts.length > 1 && counts.every((n, i) => n === i + 1) && counts.reduce((a, b) => a + b) !== stated;
  return lines.map(({ cells, type: line, more }, i) => {
    const { n: times, type } = countedType(numbered ? near[i][2] : line);
    const count = cellText(cells.count);
    const said = Number(/^(\d{1,2})\s+rooms?$/i.exec(count || cellText(cells.number))?.[1] ?? (!runs && /^\d/.test(count) ? counts[i] : 1)) || 1;
    const people = cellText(cells.guests);
    const inclusions = given(itemsOf(cells.incl), isSupplier);
    const told = detailsOf(more);
    const bed = cellText(cells.bed);
    const details = { ...told, ...(/\d/.test(people) ? occupancyOf(people) : {}), ...(mealOf(cellText(cells.meal)) ?? (told.meal_plan ? {} : inclusions.map(mealOf).find(Boolean))) };
    details.bed = bedOf(bed) ?? bedOf(`${bed} bed`) ?? told.bed ?? bedOf(type);
    const n = Math.max(times, said);
    // "2 per room", for 4 rooms alike: 8.
    const each = Number(/^(\d{1,2})\s*(?:adults?\s*)?(?:per|in\s+each)\s+room$/i.exec(cellText(cells.adults))?.[1]);
    if (cells.adults) details.adults = each * n || digits(cellText(cells.adults)) || null;
    if (cells.children) Object.assign(details, childrenOf(cellText(cells.children)));
    const names = [...(cells.name ?? []), ...(/\d/.test(people) ? [] : cells.guests ?? [])];
    return entry(type, n, details, {
      guests: names.flatMap((c) => namesIn(c.t, { bare: true })),
      conf: cellText(cells.conf) || null,
      sure: Math.min(100, ...(cells.conf ?? []).flatMap((c) => c.conf.map(([, , v]) => v))),
      inclusions,
      alone: !cells.number && !cells.count,
    });
  });
}

/** A column "Children": "1 (5 yrs)" · "2" · "-" */
function childrenOf(text) {
  const ages = /\(([^)]*\d[^)]*)\)/.exec(text)?.[1].match(/\d{1,2}/g).map(Number) ?? [];
  const n = Number(/^\d{1,2}/.exec(text)?.[0] ?? 0);
  return { children_ages: ages, ...(n && n !== ages.length ? { children: n } : {}) };
}

// ---------------------------------------------------------------- one under the other

const TYPE_LABEL = /^(?:room(?:\s+(?:type|name|category))?|type\s+of\s+room)(?=$|\s*:)/i;
const LIST_ENDS = /^(?:(?:paid|total|booking)\s+)?(?:amount|price|fare)\b|^total\b|^room\s+type\s+and\s+amenities|^important\s+information|^please\s+note|^hotel\s+amenities/i;

/** The room's name in this cell, with the line it goes on to: { t, next: the row after it }. */
function nameAt(rows, k, cell) {
  const more = rows[k + 1]?.p === rows[k].p && rows[k + 1].cells.find((c) => Math.abs(c.x0 - cell.x0) < 0.3 * cell.h);
  const alike = more && more.y0 - cell.y1 < 0.4 * cell.h && Math.abs(more.h - cell.h) < (rows[k].ocr ? 0.15 : 0.04) * cell.h;
  const about = (t) => BULLET.test(t) || BEDS_ONLY.test(t) || mealOf(t) || isType(t) || /\d\s*(?:adults?|guests?)\b/i.test(t);
  return alike && (unfinished(cell.t) || cell.t.length >= 28) && !about(more.t) ? { t: `${cell.t} ${more.t}`, next: k + 2 } : { t: cell.t, next: k + 1 };
}

/** Rooms listed one after the other, each with its lines: "King Premium Room / Breakfast / 1 King Bed / 3 Adults". */
const ROOM_CODE = /^(?:hotel\s+)?conf(?:irmation)?\.?\s*(?:nos?\b\.?|numbers?|#|codes?|ids?)\s*[:.-]?\s*(\S+)/i;

function inList(rows, stay, hotel, isSupplier) {
  const groups = []; // the names that stand at the same place across the page
  let end = rows.length;
  for (let k = stay + 1; k < rows.length; k += 1) {
    if (groups.length && rows[k].cells.some((c) => LIST_ENDS.test(c.t))) {
      end = k;
      break;
    }
    for (const cell of rows[k].cells) {
      if (!isType(cell.t) || hotel?.includes(cell.t)) continue;
      const group = groups.find((g) => Math.abs(g.x0 - cell.x0) < cell.h && (!rows[k].ocr || g.p === rows[k].p));
      if (group) group.names.push({ k, cell });
      else groups.push({ x0: cell.x0, p: rows[k].p, names: [{ k, cell }] });
    }
  }
  for (const group of groups) {
    group.rooms = group.names.flatMap(({ k, cell }, i) => {
      const { t, next } = nameAt(rows, k, cell);
      const lines = rows[k].cells.filter((c) => c.x0 > cell.x1).map((c) => c.t);
      const items = [];
      let last = rows[k];
      for (let j = next; j < Math.min(group.names[i + 1]?.k ?? end, end); j += 1) {
        if (rows[j].p === last.p && rows[j].y0 - last.y1 > 3 * Math.max(rows[j].h, cell.h)) break;
        last = rows[j];
        for (const c of last.cells.filter((o) => o.x0 >= cell.x0 - cell.h)) {
          if (items.length || BULLET.test(c.t)) items.push(c);
          else if (lines.length < 8) lines.push(c.t);
        }
      }
      const details = detailsOf(lines);
      if (!details.adults && !details.bed && !details.meal_plan) return [];
      const { n, type } = countedType(t);
      details.bed ??= bedOf(type);
      const conf = lines.map((x) => ROOM_CODE.exec(x)?.[1]).find(Boolean);
      return [entry(type, n, details, { conf, inclusions: given(itemsOf(items), isSupplier), alone: rows[k].cells.some((c) => c.x1 < cell.x0 && TYPE_LABEL.test(c.t)), p: rows[k].p })];
    });
  }
  // In screenshots each picture's rooms stand at a place of their own.
  const longest = (list) => list.reduce((best, g) => (g.rooms.length > best.length ? g.rooms : best), []);
  return rows[stay]?.ocr ? uniq(groups.map((g) => g.p)).flatMap((p) => longest(groups.filter((g) => g.p === p))) : longest(groups);
}

// ---------------------------------------------------------------- one a line, numbered

const NUMBERED = /^room\s*(\d{1,2})\s*[:.)-]\s*(?=[A-Z])/i;

/** "Room 1: Deluxe Room - Mr Rohan Sharma - Confirmation No: 880123", with what is under it up to the next room. */
function byNumber(rows) {
  const starts = rows.flatMap((r, k) => (NUMBERED.test(r.cells[0].t) ? [k] : []));
  if (!starts.every((k, i) => Number(NUMBERED.exec(rows[k].cells[0].t)[1]) === i + 1)) return [];
  return starts.map((k, i) => {
    const lines = rows.slice(k, Math.min(starts[i + 1] ?? Infinity, k + 5)).flatMap((r) => r.cells).flatMap((c) => c.t.split(/\s+[-|·;]+(?:\s+|$)|,\s+/)).filter(Boolean);
    const { n, type } = countedType(lines[0]);
    return entry(type, n, { ...detailsOf(lines.slice(1)) }, { guests: lines.slice(1).flatMap((t) => namesIn(t)), conf: lines.map((t) => ROOM_CODE.exec(t)?.[1]).find(Boolean) ?? null });
  });
}

// ---------------------------------------------------------------- by its label

const ROOMS_LABEL = /^(?:(?:no\.?|number)\s*of\s*)?rooms(?=$|\s*:)/i;
const BED_LABEL = /^bed(?:ding|s)?(?:\s+(?:type|listed))?(?=$|\s*:)/i;

function byLabel(rows, stated) {
  const named = findValue(rows, TYPE_LABEL, (t) => {
    const own = countedType(t.split(/\s*[|·]\s*/)[0]);
    return own.type.length <= 70 && /[a-z]{3}/.test(own.type) && !NOT_TYPE.test(own.type) && !BEDS_ONLY.test(own.type) && !unfinished(own.type) ? own : null;
  }) ?? findValue(rows, ROOMS_LABEL, (t) => (isType(t) && countedType(t).n > 1 ? countedType(t) : null));
  if (!named) return stated ? [entry(null, 1, { type: `${stated} room${stated > 1 ? 's' : ''}` }, { n: stated })] : [];
  const { type, n } = named.value;
  const bed = findValue(rows, BED_LABEL, (t) => bedOf(t) ?? bedOf(`${t} bed`))?.value;
  return [entry(type, n, { bed: bed ?? bedOf(type) }, { alone: true })];
}

// ---------------------------------------------------------------- all of them

/** How many rooms the voucher says there are: "5 Rooms" · "1 Room, 2 Adults" · "No. of rooms: 2". */
function statedRooms(rows) {
  const heads = roomTables(rows, COLUMNS).map((t) => t.row);
  for (const place of labelled(rows, ROOMS_LABEL)) {
    const n = !heads.includes(place.row) && place.texts.map((t) => /^(\d{1,2})(?![\d./:-])/.exec(t.text)?.[1]).find(Boolean);
    if (n) return Number(n);
  }
  const parts = rows.flatMap((r) => r.cells.flatMap((c) => c.t.split(/\s*[|·,]\s*/)));
  return Number(parts.map((t) => /^(\d{1,2})\s+(?:rooms?|apartments?|villas?)$/i.exec(t)?.[1]).find(Boolean)) || null;
}

/** "Room 1: Deluxe Room", "Room 2: Family Suite": how many rooms are named so. */
const numbered = (rows) => new Set(rows.flatMap((r) => r.cells).map((c) => /^room\s*(\d{1,2})\s*[:.)-]\s*[A-Z]/i.exec(c.t)?.[1]).filter(Boolean)).size;

/** Overlapping screenshots show a room twice, at the end of one and the start of the next: once is enough. */
function withoutRepeats(found, stated) {
  const out = [];
  let over = total(found) - stated;
  for (const e of found) {
    const last = out.at(-1);
    if (over > 0 && last && e.p !== last.p && JSON.stringify(e.room) === JSON.stringify(last.room)) over -= e.n;
    else out.push(e);
  }
  return out;
}

/** The rooms, and how many the voucher says there are (null when it does not): { found: [entry, …], stated } */
export function readRooms(rows, stay, hotel, isSupplier) {
  const stated = statedRooms(rows);
  let found = inTable(rows, stated, isSupplier);
  if (total(found) < Math.max(1, numbered(rows))) {
    const listed = inList(rows, stay, hotel, isSupplier);
    if (total(listed) > total(found)) found = listed;
    if (total(found) < numbered(rows)) found = byNumber(rows);
  }
  if (!found.length) found = byLabel(rows, stated);
  if (stated) found = withoutRepeats(found, stated);
  // One kind of room is named, and the number of rooms elsewhere: "Rooms: 2", "Room type: Deluxe Room".
  const [only] = found;
  if (found.length === 1 && only.alone && only.n === 1 && stated > 1) Object.assign(only, { n: stated, room: { ...only.room, type: `${stated} × ${only.room.type}` } });
  return { found, stated };
}
