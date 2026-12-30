/**
 * Booking records in Postgres (Supabase), the user's choice on 16 Dec 2026: one row per copy made on
 * the website, with who made it and the booking's main details. The History lists and searches
 * them for HISTORY_DAYS; then the row is deleted. The PDF itself stays in the Blob store and is
 * deleted earlier, after KEEP_PDF_DAYS (pdf_deleted_at is set).
 *
 * DATABASE_URL is the Supabase "Transaction pooler" connection string (port 6543): Vercel cannot
 * reach the direct address, which is IPv6 only. Without DATABASE_URL, or while the database cannot be
 * reached, the website works as before from the Blob store alone.
 *
 * The table lives in its own schema, bookntravel, which Supabase's Data API does not publish, and
 * has row-level security on with no policies: the publishable key cannot read it. Only this
 * server, with the connection string, can. The rows hold passengers' names: never log them.
 */
import postgres from 'postgres';
import { HISTORY_DAYS, KEEP_PDF_DAYS } from '../../app/options.mjs';
import { confirmationsOf } from '../../app/ui/check.js';

export const dbOn = () => Boolean(process.env.DATABASE_URL);

let sql = null;
let ready = null;

function client() {
  sql ??= postgres(process.env.DATABASE_URL, {
    prepare: false, // the transaction pooler does not keep prepared statements
    max: 2,
    idle_timeout: 20,
    connect_timeout: 8,
    ssl: process.env.DATABASE_SSL === 'off' ? false : 'require',
    onnotice: () => {},
  });
  return sql;
}

const SCHEMA = `
create schema if not exists bookntravel;
create table if not exists bookntravel.copies (
  key text primary key,
  made_at timestamptz not null,
  made_by text not null,
  maker text not null,
  account text,
  file_name text not null,
  booking_type text,
  reference text,
  status text,
  lead_name text,
  names text,
  route text,
  hotel text,
  travel_date date,
  customer text,
  price_mode text,
  amount numeric,
  gst numeric,
  logo text,
  pages integer,
  ok boolean,
  sample boolean,
  source_file text,
  reader text,
  pdf_deleted_at timestamptz
);
create index if not exists copies_made_at on bookntravel.copies (made_at desc);
alter table bookntravel.copies enable row level security;
create table if not exists bookntravel.hits (k text, win bigint, n integer not null, primary key (k, win));
alter table bookntravel.hits enable row level security;
`;

/** The connection, with the tables made on first use. */
async function db() {
  const s = client();
  ready ??= s.unsafe(SCHEMA).then(() => true).catch(async (e) => {
    // Two cold starts making the schema at once: the second one fails, and the tables are there.
    if (e?.code === '23505' || e?.code === '42P07') return true;
    ready = null;
    throw e;
  });
  await ready;
  return s;
}

/** A database error, without anything from the booking. */
export function logDbError(where, e) {
  console.error(`[db] ${where}:`, e?.code ?? '', String(e?.message ?? e).slice(0, 160));
}

const list = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
const text = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
const isoDate = (v) => /^\d{4}-\d{2}-\d{2}/.exec(String(v ?? ''))?.[0] ?? null;
const person = (p) => text([p?.last ? String(p.last).toUpperCase() : null, p?.first, p?.title].filter(Boolean).join(' '));
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

/** The row for a copy, from what api/render.mjs keeps with it. */
function rowOf(info, record) {
  const job = record.job ?? {};
  const req = record.request ?? {};
  const air = job.air ?? null;
  const hotels = list(job.hotels);
  const guests = hotels.flatMap((h) => list(h.rooms)).flatMap((r) => list(r.guests));
  const lead = list(air?.passengers)[0] ?? guests.find((g) => g?.lead) ?? guests[0];
  const segs = list(air?.journeys).flatMap((j) => list(j.segments));
  const route = list(air?.journeys)
    .map((j) => list(j.segments))
    .filter((s) => s.length)
    .map((s) => [s[0].from?.code, ...s.map((x) => x.to?.code)].map((c) => c ?? '—').join(' → '))
    .join(' · ');
  return {
    key: info.key,
    made_at: record.made ?? info.at,
    made_by: text(record.byName) ?? info.by,
    maker: info.by,
    account: text(record.account),
    file_name: info.file,
    booking_type: text(job.type),
    // Every number the copy prints, so that a search finds it by any of them.
    reference: text([...new Set([air?.pnr, ...list(air?.journeys).map((j) => j?.pnr), ...hotels.flatMap(confirmationsOf)].map(text).filter(Boolean))].join(', ')),
    status: text(air?.status) ?? text(hotels[0]?.status),
    lead_name: person(lead),
    names: text([...new Set([...list(air?.passengers), ...guests].map(person).filter(Boolean))].join('; ')),
    route: text(route),
    hotel: text(hotels.map((h) => h?.name).filter(Boolean).join(', ')),
    travel_date: isoDate(segs[0]?.dep) ?? isoDate(hotels[0]?.checkin?.date),
    customer: text(req.customer),
    price_mode: text(req.price),
    amount: req.price === 'CUSTOM' ? num(req.custom?.amount) : req.price === 'SOURCE' ? num(job.source_price?.total) : null,
    gst: req.price === 'CUSTOM' ? num(req.custom?.gst) : null,
    logo: text(req.logo),
    pages: num(record.report?.pages),
    ok: typeof record.ok === 'boolean' ? record.ok : null,
    sample: typeof record.sample === 'boolean' ? record.sample : null,
    source_file: text(record.source?.file),
    reader: text(record.source?.reader),
    pdf_deleted_at: null,
  };
}

export async function recordCopy(info, record) {
  const s = await db();
  const row = rowOf(info, record);
  await s`insert into bookntravel.copies ${s(row)} on conflict (key) do nothing`;
}

export async function forgetCopy(key) {
  const s = await db();
  await s`delete from bookntravel.copies where key = ${key}`;
}

/** Copies whose PDF is past its days and still in the Blob store. */
export async function expiredKeys(limit = 200) {
  const s = await db();
  const rows = await s`select key from bookntravel.copies where pdf_deleted_at is null and made_at < now() - make_interval(days => ${KEEP_PDF_DAYS}) order by made_at limit ${limit}`;
  return rows.map((r) => r.key);
}

/** Deletes the records past their days (their PDFs are gone by then), and yesterday's request counts. */
export async function deleteOld() {
  const s = await db();
  await s`delete from bookntravel.copies where pdf_deleted_at is not null and made_at < now() - make_interval(days => ${HISTORY_DAYS})`;
  await s`delete from bookntravel.hits where win < ${Math.floor(Date.now() / 1000) - 86_400}`;
}

/** Counts one request under k in the time window that starts at win (seconds), and gives the count so far. */
export async function countHit(k, win) {
  const s = await db();
  const [row] = await s`insert into bookntravel.hits as h (k, win, n) values (${k}, ${win}, 1) on conflict (k, win) do update set n = h.n + 1 returning n`;
  return row.n;
}

export async function markPdfDeleted(keys) {
  if (!keys.length) return;
  const s = await db();
  await s`update bookntravel.copies set pdf_deleted_at = now() where key in ${s(keys)} and pdf_deleted_at is null`;
}

const LIKE = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * The History, newest first: 60 rows after the cursor (a key; keys sort newest first). q searches
 * names, PNR or confirmation number, route, hotel, customer, file name and who made it.
 */
export async function listRecords({ cursor = null, limit = 60, q = '' } = {}) {
  const s = await db();
  const like = q ? LIKE(q) : null;
  const rows = await s`
    select key, made_at, made_by, maker, file_name, booking_type, reference, lead_name, names, route, hotel,
           travel_date::text as travel_date, customer, pdf_deleted_at
    from bookntravel.copies
    where made_at > now() - make_interval(days => ${HISTORY_DAYS})
      and (${cursor}::text is null or key > ${cursor})
      and (${like}::text is null or names ilike ${like} or reference ilike ${like} or route ilike ${like}
           or hotel ilike ${like} or customer ilike ${like} or file_name ilike ${like} or made_by ilike ${like})
    order by key
    limit ${limit + 1}`;
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => ({
      key: r.key,
      at: new Date(r.made_at).toISOString(),
      by: r.maker,
      byName: r.made_by,
      file: r.file_name,
      type: r.booking_type,
      ref: r.reference,
      lead: r.lead_name,
      names: r.names,
      route: r.route,
      hotel: r.hotel,
      travel: r.travel_date,
      customer: r.customer,
      pdf: !r.pdf_deleted_at,
    })),
    cursor: more ? page[page.length - 1].key : null,
  };
}
