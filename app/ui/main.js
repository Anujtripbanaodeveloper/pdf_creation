/*
 * The Customer Copy page, for the PC window and the website: 1 paste the ticket, 2 check the
 * booking it was read into, 3 choose the logo and price and make the copy.
 */
import { after, drawMenu, openPassword, openSignIn } from './account.js';
import { api, keepAwake, on, VERSION, warmUp, WEB } from './api.js';
import { isDocument, listOf } from './check.js';
import { $, $$, ask, button, choose, closePanel, dateText, el, fill, note, openPanel, toast } from './dom.js';
import { drawForm, goToFirst, jobToPrint, missing, openForm, setKind, wireForm } from './form.js';
import { openHistory, wireHistory } from './history.js';
import { askName, drawChoices, drawCopy, drawLogos, drawWaiting, fingerprint, go, makeCopy, setOptions, showName } from './make.js';
import { itemsFrom, readItems, release, takeFrom } from './source.js';
import { normalJob, state } from './state.js';

let view = 1; // 1, 2, 3 or 'history'
let reading = false;
let ready = null; // the server's first answer: a ticket pasted before it waits for it

// ---------------------------------------------------------------- moving between the steps

function show(step) {
  view = step;
  for (const n of [1, 2, 3]) $(`#step${n}`).hidden = view !== n;
  $('#history').hidden = view !== 'history';
  for (const b of $$('#steps button')) {
    const n = Number(b.dataset.step);
    b.classList.toggle('done', n < view);
    b.disabled = n > 1 && !state.job;
    if (n === view) b.setAttribute('aria-current', 'step');
    else b.removeAttribute('aria-current');
  }
  drawWaiting();
  scrollTo(0, 0);
}

const unsaved = () => Boolean(state.job) && fingerprint() !== state.saved;
const okToLeave = async () => !unsaved() || ask('This booking is not in a copy yet. Leave it?', 'Leave it');

const waitingItems = () => state.waiting.flatMap((b) => b.items);

/** Closes the booking on the screen. Others that came in with it still wait for their copy. */
function close() {
  release(state.items, waitingItems());
  Object.assign(state, { items: [], asRead: null, job: null, marks: {}, text: null, saved: '', result: null });
}

async function newCopy() {
  if (reading || !(await okToLeave())) return;
  close();
  fill($('#readProblem'));
  show(1);
}

/** The next of several bookings that came in together. */
async function nextBooking() {
  if (reading || !state.waiting.length || !(await okToLeave())) return;
  const [booking, ...others] = state.waiting;
  close();
  state.waiting = others;
  open(booking, 'look');
}

/** To step 3, unless something is still needed: then to the first such field. */
function next() {
  if (missing().length) {
    show(2);
    goToFirst();
    return;
  }
  drawChoices();
  drawCopy();
  show(3);
}

// ---------------------------------------------------------------- 1: the ticket comes in

function drawReading(items, text) {
  const picture = items.find((i) => i.kind === 'image');
  $('#dropIdle').hidden = Boolean(items.length);
  $('#dropBusy').hidden = !items.length;
  $('#seen').hidden = !picture;
  if (picture) $('#seen').src = picture.url;
  $('#busyText').textContent = text;
}

/** "Rohan Sharma · DEL → BOM · 15 Dec 2026" */
function titleOf({ air, hotels }) {
  const journeys = listOf(air?.journeys).filter((j) => listOf(j.segments).length);
  const flights = journeys.flatMap((j) => j.segments);
  const [hotel] = listOf(hotels);
  const lead = listOf(air?.passengers)[0] ?? listOf(hotel?.rooms).flatMap((r) => listOf(r.guests))[0];
  const route = [flights[0]?.from?.code, ...journeys.map((j) => j.segments.at(-1).to?.code)].filter(Boolean).join(' → ');
  const day = flights[0]?.dep ?? hotel?.checkin?.date;
  return [[lead?.first, lead?.last].filter(Boolean).join(' '), route, hotel?.name, day && dateText(day)].filter(Boolean).join(' · ');
}

/** The bookings that came in → the copies to make of them, one after the other. Null: not now. */
async function copiesOf(found, add) {
  const trips = found.filter((b) => !isDocument(b.job));
  const each = [...trips, ...found.filter((b) => isDocument(b.job))];
  const { fits, joined, related } = await import('./reader/several.js');
  if (trips.length < 2 || !fits(trips)) {
    if (each.length > 1) toast(`${each.length} separate bookings: each gets its own copy.`);
    return each;
  }
  const rest = each.slice(trips.length);
  if (add) return [joined(trips), ...rest];
  const answers = [['each', 'A copy for each'], ['one', `One copy for ${trips.length === 2 ? 'both' : 'all'}`]];
  if (!related(trips)) answers.reverse(); // the likely one comes last, as the main button
  answers[1].push('primary');
  const answer = await choose(`${trips.length} bookings were found:\n${trips.map((b) => `•  ${titleOf(b.job)}`).join('\n')}`, answers);
  return answer && (answer === 'one' ? [joined(trips), ...rest] : each);
}

/** Reads the items and opens the booking in them. add: they go with the booking on the screen. */
async function read(items, add) {
  const before = state.items;
  reading = true;
  show(1);
  fill($('#readProblem'));
  drawReading(items, 'Reading…');
  try {
    await ready;
    const current = add ? { job: jobToPrint(), marks: state.marks, text: state.text, by: null, items: before } : null;
    const found = await readItems(items, { suppliers: state.status.suppliers, onProgress: (text) => drawReading(items, text), current });
    const copies = await copiesOf(found, add);
    if (!copies) return;
    const [booking, ...others] = copies;
    if (add && !others.length && JSON.stringify(booking.job) === JSON.stringify(current.job)) toast('Nothing new was found in it.');
    state.waiting = [...others, ...state.waiting];
    if (booking.job.type) open(booking, add ? 'all' : null);
    else {
      Object.assign(state, { items, asRead: booking.job });
      fill($('#readProblem'), note('warn', 'Hardly any text was found in it. Try a larger or clearer screenshot, or type the booking in while you look at it. ', button('Type it in', byHand, 'link')));
    }
  } catch (e) {
    if (!e.handled) fill($('#readProblem'), note('bad', e.message || 'It could not be read.', state.job ? [' ', button('Back to the booking', () => show(2), 'link')] : null));
  } finally {
    reading = false;
    drawReading([], '');
    release([...before, ...items], [...state.items, ...waitingItems()]);
  }
}

/**
 * A booking into the form: just read, typed in, or from the History. keep: the choices of step 3 that stay
 * (setOptions). When something was added to the booking on the screen that is all of them, and its copy.
 */
function open({ job, marks = {}, text = null, items = [], request = null, result = null }, keep = null) {
  const added = keep === 'all';
  const notPrinted = added && (unsaved() || Boolean(state.result));
  Object.assign(state, { items, asRead: normalJob(job), job: normalJob(job), marks: { ...marks }, text, result: added ? state.result : result });
  openForm();
  setOptions(request, keep);
  state.saved = notPrinted ? '' : fingerprint();
  drawSource();
  drawChoices();
  drawCopy();
  // A ticket that was read completely needs nothing more: straight to the logo and price.
  show(result || (items.length && !missing().length) ? 3 : 2);
}

/** Starts an empty booking; a file that could not be read stays beside it. */
async function byHand() {
  if (reading) return;
  await ready;
  const report = { detected_type: 'Typed in by hand', removed: [], ocr_doubts: [], notes: [] };
  open({ job: { type: null, booking_date: null, issued: null, _report: report, _firewall: state.asRead?._firewall ?? [] }, items: state.items });
  setKind('AIR');
  state.asRead = structuredClone(state.job);
  state.saved = fingerprint();
  drawForm();
}

/** Something pasted, dropped or chosen, on any screen. add: chosen to go with the booking on the screen. */
async function take({ files = [], text = '', refused = null }, add = false) {
  if (refused) toast(`“${refused}” cannot be read. Use a screenshot, a photo, a PDF or a Word file (.docx).`);
  if (reading || (!files.length && !text)) return;
  const changed = Boolean(state.job) && JSON.stringify(state.job) !== JSON.stringify(state.asRead);
  if (state.items.length && (view === 2 || (view === 3 && !state.result))) {
    if (!add || changed) {
      const lost = changed ? ' What you changed may be lost.' : '';
      const answer = await choose(`Add this to the booking on the screen, or start a new one?${lost}`, [['new', 'New booking'], ['add', 'Add it', 'primary']]);
      if (!answer) return;
      add = answer === 'add';
    }
  } else if (!(await okToLeave())) return;
  try {
    const items = itemsFrom({ files, text });
    if (!add) close();
    await read(items, add);
  } catch (e) {
    toast(e.message);
  }
}

async function pasteFromClipboard() {
  try {
    const files = [];
    let text = '';
    for (const item of await navigator.clipboard.read()) {
      const picture = item.types.find((t) => t.startsWith('image/'));
      if (picture) files.push(new File([await item.getType(picture)], 'Screenshot', { type: picture }));
      else if (item.types.includes('text/plain')) text = (await (await item.getType('text/plain')).text()).trim();
    }
    if (files.length || text) await take(files.length ? { files } : { text });
    else toast('Nothing to paste. Copy the screenshot first.');
  } catch {
    toast('Press Ctrl + V to paste.'); // the browser did not allow reading the clipboard
  }
}

// ---------------------------------------------------------------- 2: the ticket beside the form

function drawSource() {
  // A PDF of several bookings can be there once for each.
  const files = state.items.filter((i, n, all) => !i.url || all.findIndex((o) => o.url === i.url) === n);
  const shown = files.map((i) => {
    if (i.kind === 'pdf') return el('iframe', { src: `${i.url}#page=${i.at ?? 1}&view=FitH`, title: i.name });
    if (i.kind === 'image') return el('img', { src: i.url, alt: i.name, title: 'Click to enlarge', onclick: (e) => e.target.classList.toggle('large') });
    return el('pre', {}, i.text);
  });
  $('#step2').classList.toggle('alone', !shown.length);
  $('#sourceName').textContent = files.length > 1 ? `${files.length} files` : files[0]?.name ?? '';
  fill($('#source'), shown);
}

function rawData() {
  const text = el('textarea', { class: 'raw', 'aria-label': 'Booking data', spellcheck: 'false', value: JSON.stringify(state.job, null, 2) });
  const problem = el('div');
  const apply = () => {
    try {
      const job = JSON.parse(text.value);
      if (!job || typeof job !== 'object' || Array.isArray(job)) throw new Error('it must be one { … } object');
      state.job = normalJob(job);
    } catch (e) {
      fill(problem, note('bad', `This cannot be used: ${e.message}`));
      return;
    }
    drawForm();
    closePanel();
  };
  openPanel('Raw data', [el('p', { class: 'hint' }, 'All of the booking’s data, for what the form does not show.'), text, problem, el('div', { class: 'dialog-foot' }, button('Apply', apply, 'primary'))], { wide: true });
}

async function undoAll() {
  if (!(await ask('Put everything back as it was read from the ticket?', 'Undo all'))) return;
  state.job = structuredClone(state.asRead);
  openForm();
}

// ---------------------------------------------------------------- the newest version

/** The website: a page left open for days loads the newest version by itself, when nothing is lost by it. */
async function checkVersion() {
  if (document.hidden || !VERSION) return;
  const latest = await fetch('/version.json', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
  if (!latest || latest.version === VERSION) return;
  if (view === 1 && !reading && !state.waiting.length && !$('dialog[open]')) location.reload();
  else $('#newVersion').hidden = false;
}

// ---------------------------------------------------------------- wiring

const inField = (node) => Boolean(node?.closest?.('input, textarea, select'));

function wireIntake() {
  document.addEventListener('paste', (e) => {
    if ($('dialog[open]')) return;
    const got = takeFrom(e.clipboardData);
    if (got.text !== undefined && (view !== 1 || inField(e.target))) return; // ordinary typing
    e.preventDefault();
    take(got);
  });
  // A file dropped anywhere on the page counts, and never opens in the browser instead.
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    $('#drop').classList.add('over');
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) $('#drop').classList.remove('over');
  });
  document.addEventListener('drop', (e) => {
    $('#drop').classList.remove('over');
    if (inField(e.target) && !e.dataTransfer.files.length) return;
    e.preventDefault();
    if (!$('dialog[open]')) take(takeFrom(e.dataTransfer));
  });
  const file = $('#file');
  let adding = false;
  const chooseFile = (add) => () => {
    adding = add;
    warmUp();
    file.click();
  };
  $('#chooseFile').addEventListener('click', chooseFile(false));
  $('#addMore').addEventListener('click', chooseFile(true));
  file.addEventListener('change', () => {
    const files = [...file.files];
    file.value = '';
    take({ files }, adding);
  });
  $('#pasteButton').addEventListener('click', pasteFromClipboard);
  $('#byHand').addEventListener('click', byHand);
}

function wire() {
  $('#steps').addEventListener('click', (e) => {
    const step = Number(e.target.closest('button')?.dataset.step);
    if (!step || step === view || reading) return;
    if (step === 1) newCopy();
    else if (step === 2) show(2);
    else next();
  });
  wireIntake();
  wireForm();
  $('#next').addEventListener('click', next);
  $('#undoAll').addEventListener('click', undoAll);
  $('#rawData').addEventListener('click', rawData);

  $('#options').addEventListener('input', drawChoices);
  $('#options').addEventListener('submit', (e) => {
    e.preventDefault();
    makeCopy();
  });
  $('#back').addEventListener('click', () => show(2));
  $('#madeBy').addEventListener('click', askName);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.ctrlKey || $('dialog[open]')) return;
    if (view === 2) next();
    else if (view === 3) makeCopy();
  });

  $('#openHistory').addEventListener('click', async () => {
    if (view !== 'history' && !reading && (await okToLeave())) go.history();
  });
  wireHistory((copy) => {
    close();
    open({ job: copy.job, request: copy.request, result: { ...copy, name: copy.file, fromHistory: true } });
  });

  $('#panelClose').addEventListener('click', closePanel);
  $('#refresh').addEventListener('click', () => location.reload());
  // An open menu closes when something else is clicked, or one of its choices.
  document.addEventListener('click', (e) => {
    for (const menu of $$('.menu[open]')) if (!menu.contains(e.target) || e.target.closest('.menu > div button')) menu.open = false;
  });
  addEventListener('beforeunload', (e) => {
    if (unsaved() || state.waiting.length) e.preventDefault();
  });
  if (WEB) document.addEventListener('visibilitychange', checkVersion);
}

function connect() {
  Object.assign(go, {
    newCopy,
    next: nextBooking,
    forget: () => {
      release(waitingItems(), state.items);
      state.waiting = [];
      drawWaiting();
    },
    check: () => {
      show(2);
      goToFirst();
    },
    history: () => {
      close();
      show('history');
      openHistory();
    },
  });
  after.statusChanged = () => {
    drawMenu();
    drawLogos();
    showName();
    if (state.job) drawChoices();
    if (view === 'history' && !state.status.user) show(1);
  };
  on.signedOut = () => {
    state.status.user = null;
    after.statusChanged();
    openSignIn('Sign in again to see the History and the settings.');
  };
  on.mustChange = () => openPassword(true);
}

async function start() {
  connect();
  wire();
  show(1);
  ready = api('/api/status').then((status) => {
    state.status = status;
  });
  try {
    await ready;
  } catch (e) {
    fill($('#readProblem'), note('bad', e.message, ' ', button('Try again', () => location.reload(), 'link')));
    return;
  }
  after.statusChanged();
  if (sessionStorage.getItem('cleared')) {
    sessionStorage.removeItem('cleared');
    toast('Cache cleared. This is the newest version.');
  }
  if (state.status.user?.mustChange) openPassword(true);
  if (WEB) warmUp();
  else keepAwake();
  // The readers load while the person looks for their screenshot.
  (window.requestIdleCallback ?? setTimeout)(() => {
    for (const reader of ['index', 'several']) import(`./reader/${reader}.js`).catch(() => {});
    import('./ocr.js').then((m) => m.startOcr()).catch(() => {});
  });
}

start();
