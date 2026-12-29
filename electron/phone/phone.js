/**
 * The queue on a phone. The Mac sends the library and what is on the decks and in the queue;
 * this page draws them and asks for changes. The queue itself lives in the app.
 */

const $ = (id) => document.getElementById(id);

/** How long a change made here is shown before the Mac has confirmed it. */
const CONFIRM_MS = 2000;
/** The Mac says something at least every 10 s. */
const SILENCE_MS = 25_000;
/** How long a passing message stays. */
const FLASH_MS = 4000;
/** The library changes its order only this long after the last touch. */
const REST_MS = 700;
/** Dragging this close to an edge of the queue scrolls it. */
const EDGE_PX = 56;

const NOTES = { played: 'Already played', far: 'Tempo too far for Auto', unready: 'Not analysed yet' };

let library = [];
let byId = new Map();
let live = { auto: false, decks: [], queue: [], played: [], notes: {}, best: null };
/** The queue as changed here, until the Mac answers. */
let wanted = null;
let wantedTimer = 0;
let drag = null;

const queueNow = () => (wanted ?? live.queue).filter((id) => byId.has(id));

/* Drawing ------------------------------------------------------------------------------ */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The parts a track shows everywhere: cover, title over artist (or a note), tempo and key. */
function trackParts(track, note) {
  const art = track.art ? el('img', 'art') : el('span', 'art');
  if (track.art) {
    art.loading = 'lazy';
    art.alt = '';
    art.draggable = false;
    art.src = `art/${encodeURIComponent(track.id)}`;
  }
  const name = el('span', 'name');
  name.append(el('span', 'title', track.title), el('span', note ? 'sub note' : 'sub', note || track.artist));
  const numbers = el('span', 'numbers');
  numbers.append(el('span', 'bpm', track.bpm ?? '…'));
  if (track.key) {
    const key = el('span', 'key', track.key);
    key.style.color = `hsl(${(parseInt(track.key) - 1) * 30}, 65%, 62%)`;
    numbers.append(key);
  }
  return [art, name, numbers];
}

function trackRow(track, note) {
  const row = el('div', 'row');
  row.dataset.id = track.id;
  const act = el('button', 'act');
  act.type = 'button';
  row.append(el('span', 'grip'), ...trackParts(track, note), act);
  return row;
}

function setAct(row, symbol, label) {
  const act = row.querySelector('.act');
  act.textContent = symbol;
  act.setAttribute('aria-label', label);
}

function drawQueue() {
  const queue = queueNow();
  $('decks').replaceChildren(
    ...live.decks.flatMap(({ deck, id, playing }) => {
      const track = byId.get(id);
      if (!track) return [];
      const row = el('div', 'row deck');
      const state = playing ? 'Playing' : live.auto ? 'Next, already on the deck' : 'On the deck';
      row.append(el('span', `badge ${deck.toLowerCase()}`, deck), ...trackParts({ ...track, artist: state }));
      return [row];
    }),
  );
  $('queue-rows').replaceChildren(
    ...queue.map((id) => {
      const track = byId.get(id);
      const note = live.notes[id];
      const row = trackRow(track, NOTES[note]);
      row.classList.toggle('dim', note === 'played');
      setAct(row, '×', `Remove ${track.title} from the queue`);
      return row;
    }),
  );
  $('queue-count').textContent = queue.length || '';
  $('queue-empty').hidden = queue.length > 0;
  $('auto').textContent = live.auto ? 'Auto is on' : 'Auto is off on the Mac';
  $('auto').classList.toggle('on', live.auto);
}

const libraryRows = new Map();
/** What each library row was drawn from. */
const drawn = new Map();

function drawLibrary() {
  for (const id of libraryRows.keys()) if (!byId.has(id)) libraryRows.delete(id);
  for (const track of library) {
    const text = JSON.stringify(track);
    if (libraryRows.has(track.id) && drawn.get(track.id) === text) continue;
    drawn.set(track.id, text);
    libraryRows.set(track.id, trackRow(track));
  }
  orderLibrary();
  markLibrary();
}

/** The best next tracks as listed now: `{ after, ids }`, or null for A to Z. */
let listed = null;
const divider = el('p', 'divider', 'Other tracks');
/** A finger on the library, and when it was last there. */
const touch = { down: false, at: 0, timer: 0 };

/** The best next tracks first, then the others by title. */
function orderLibrary() {
  const list = $('library-list');
  const top = list.scrollTop;
  const best = (listed?.ids ?? []).filter((id) => byId.has(id));
  const ranked = new Set(best);
  const others = library.filter((track) => !ranked.has(track.id)).map((track) => track.id);
  const rows = (ids) => ids.map((id) => libraryRows.get(id));
  $('library-rows').replaceChildren(...rows(best), ...(best.length ? [divider] : []), ...rows(others));
  const after = byId.get(listed?.after)?.title;
  $('best').textContent = after === undefined ? '' : best.length ? `Best after ${after}` : `No close match after ${after}`;
  search();
  list.scrollTop = top;
}

/** Takes over the Mac's latest ranking, unless that would move rows someone is looking at or touching. */
function rankLibrary() {
  clearTimeout(touch.timer);
  const { best } = live;
  const stale = JSON.stringify(best) !== JSON.stringify(listed);
  const atTop = $('library-list').scrollTop < 8;
  const rest = touch.at + REST_MS - Date.now();
  if (stale && atTop && !touch.down && !drag) {
    if (rest > 0) touch.timer = setTimeout(rankLibrary, rest);
    else {
      listed = best;
      orderLibrary();
    }
  }
  // Further down the list the new order is only offered, and only when it is for another track.
  const after = atTop || best?.after === listed?.after ? undefined : byId.get(best?.after)?.title;
  $('best-new').hidden = after === undefined;
  $('best-new').textContent = `Show the best after ${after} ↑`;
  $('best').hidden = after !== undefined || !$('best').textContent;
}

$('best-new').addEventListener('click', () => {
  $('library-list').scrollTop = 0;
  touch.at = 0;
  rankLibrary();
});
$('library-list').addEventListener('pointerdown', () => {
  touch.down = true;
  touch.at = Date.now();
});
for (const event of ['pointerup', 'pointercancel']) {
  document.addEventListener(event, () => {
    if (!touch.down) return;
    touch.down = false;
    touch.at = Date.now();
    rankLibrary();
  });
}
$('library-list').addEventListener('scroll', () => {
  touch.at = Date.now();
  rankLibrary();
});

/** What the library rows say about the queue: in it, played already. */
function markLibrary() {
  const queue = new Set(queueNow());
  const played = new Set(live.played);
  for (const [id, row] of libraryRows) {
    const queued = queue.has(id);
    row.classList.toggle('queued', queued);
    row.classList.toggle('dim', played.has(id));
    const { title } = byId.get(id);
    setAct(row, queued ? '✓' : '+', queued ? `Remove ${title} from the queue` : `Add ${title} to the queue`);
  }
}

const plain = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function search() {
  const words = plain($('search').value).split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const track of library) {
    const text = plain(`${track.title} ${track.artist} ${track.key ?? ''} ${track.bpm ?? ''}`);
    const hit = words.every((word) => text.includes(word));
    libraryRows.get(track.id).hidden = !hit;
    if (hit) shown++;
  }
  const rows = [...$('library-rows').children];
  divider.hidden = !rows.slice(rows.indexOf(divider) + 1).some((row) => !row.hidden);
  $('library-count').textContent = shown;
  $('library-empty').hidden = shown > 0;
  $('library-empty').textContent = library.length ? 'No track matches.' : 'The library is empty.';
}

function draw() {
  // Rows must not move under a finger that is dragging one; the drop draws them.
  if (drag) return;
  drawQueue();
  markLibrary();
  rankLibrary();
}

/* Asking the Mac ----------------------------------------------------------------------- */

async function ask(command, queue) {
  wanted = queue;
  clearTimeout(wantedTimer);
  wantedTimer = setTimeout(forget, CONFIRM_MS);
  draw();
  try {
    const answer = await fetch('queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    if (!answer.ok) throw new Error(await answer.text());
  } catch {
    forget();
    flash('The Mac did not get that. Try again.');
  }
}

/** Back to what the Mac last said. */
function forget() {
  clearTimeout(wantedTimer);
  wanted = null;
  draw();
}

function place(id, before, after) {
  const queue = queueNow();
  const rest = queue.filter((other) => other !== id);
  const at = before === null ? rest.length : rest.indexOf(before);
  const next = [...rest.slice(0, at), id, ...rest.slice(at)];
  if (next.length === queue.length && next.every((other, i) => other === queue[i])) return draw();
  ask({ op: 'place', id, before, after }, next);
}

function remove(id) {
  ask({ op: 'remove', id }, queueNow().filter((other) => other !== id));
}

for (const list of [$('queue-rows'), $('library-rows')]) {
  list.addEventListener('click', (e) => {
    const id = e.target.closest('.act')?.closest('.row').dataset.id;
    if (!id) return;
    const queue = queueNow();
    if (queue.includes(id)) remove(id);
    else place(id, null, queue[queue.length - 1] ?? null);
  });
}

// A tap on + leaves the keyboard open: closing it would move the row away under the finger.
document.addEventListener('mousedown', (e) => {
  if (e.target.closest('.act')) e.preventDefault();
});

/* Dragging ----------------------------------------------------------------------------- */

document.addEventListener('pointerdown', (e) => {
  const grip = e.target.closest('.grip');
  if (!grip || drag || e.button !== 0) return;
  e.preventDefault();
  const row = grip.closest('.row');
  const box = row.getBoundingClientRect();
  // Brings the queue back into view, which moves the row; the copy stays under the finger.
  $('search').blur();
  const ghost = row.cloneNode(true);
  ghost.classList.add('ghost');
  ghost.style.width = `${box.width}px`;
  document.body.append(ghost);
  row.classList.add('lifted');
  drag = { pointer: e.pointerId, id: row.dataset.id, fromQueue: !!row.closest('#queue'), row, ghost, grabX: e.clientX - box.left, grabY: e.clientY - box.top, x: e.clientX, y: e.clientY, spot: null };
  grip.setPointerCapture(e.pointerId);
  moveDrag();
  drag.frame = requestAnimationFrame(scrollWhileDragging);
});

document.addEventListener('pointermove', (e) => {
  if (e.pointerId !== drag?.pointer) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  moveDrag();
});

function moveDrag() {
  const { ghost, x, y, grabX, grabY } = drag;
  ghost.style.transform = `translate(${x - grabX}px, ${y - grabY}px)`;
  drag.spot = spotAt(x, y);
  for (const marked of document.querySelectorAll('.drop-before, .drop-after')) marked.classList.remove('drop-before', 'drop-after');
  $('queue').classList.toggle('target', !!drag.spot);
  if (!drag.spot) return;
  const rows = otherRows();
  const { at } = drag.spot;
  if (rows[at]) rows[at].classList.add('drop-before');
  else rows[at - 1]?.classList.add('drop-after');
}

/** The queue's rows but the one being dragged. */
const otherRows = () => [...$('queue-rows').children].filter((row) => row.dataset.id !== drag.id);

/** Where in the queue a drop would land: how many rows stay above it. Null outside the queue. */
function spotAt(x, y) {
  const area = $('queue').getBoundingClientRect();
  if (x < area.left || x > area.right || y < area.top || y > area.bottom) return null;
  const rows = otherRows();
  const below = rows.findIndex((row) => {
    const box = row.getBoundingClientRect();
    return y < box.top + box.height / 2;
  });
  return { at: below < 0 ? rows.length : below };
}

function scrollWhileDragging() {
  if (!drag) return;
  const list = $('queue-list');
  const box = list.getBoundingClientRect();
  const { x, y } = drag;
  if (drag.spot && x >= box.left && x <= box.right) {
    const up = box.top + EDGE_PX - y;
    const down = y - (box.bottom - EDGE_PX);
    const step = up > 0 ? -up : down > 0 ? down : 0;
    if (step) {
      list.scrollTop += Math.max(-12, Math.min(12, step / 4));
      moveDrag();
    }
  }
  drag.frame = requestAnimationFrame(scrollWhileDragging);
}

function endDrag(dropped) {
  const { id, fromQueue, row, ghost, frame, spot } = drag;
  const rows = otherRows().map((other) => other.dataset.id);
  cancelAnimationFrame(frame);
  ghost.remove();
  row.classList.remove('lifted');
  $('queue').classList.remove('target');
  drag = null;
  if (late.library) takeLibrary(late.library);
  late.library = null;
  // Nothing to move when Auto has taken the track out of the queue meanwhile.
  if (!dropped || !spot || (fromQueue && !queueNow().includes(id))) return draw();
  // Between the rows it was dropped between, whatever the queue has become since. Those rows may
  // have left it: the Mac sorts that out, and here it goes by the queue as it is now.
  const [before, after] = [rows[spot.at] ?? null, rows[spot.at - 1] ?? null];
  if (before === null || queueNow().includes(before)) return place(id, before, after);
  const rest = queueNow().filter((other) => other !== id);
  const at = after === null ? 0 : rest.indexOf(after) + 1;
  ask({ op: 'place', id, before, after }, [...rest.slice(0, at), id, ...rest.slice(at)]);
}

document.addEventListener('pointerup', (e) => {
  if (e.pointerId === drag?.pointer) endDrag(true);
});
document.addEventListener('pointercancel', (e) => {
  if (e.pointerId === drag?.pointer) endDrag(false);
});
document.addEventListener('contextmenu', (e) => {
  if (e.target.closest('.grip')) e.preventDefault();
});

/* Searching ---------------------------------------------------------------------------- */

$('search').addEventListener('input', search);
$('search').addEventListener('focus', () => document.body.classList.add('searching'));
$('search').addEventListener('blur', () => document.body.classList.remove('searching'));
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('search').blur();
});

/* The line to the Mac ------------------------------------------------------------------ */

/** News that came during a drag. */
const late = { library: null };
let source = null;
let silence = 0;

/** What is wrong with the line, and a passing message that goes over it. */
const notice = { line: 'Connecting to the Mac…', flash: null, timer: 0 };

function showNotice() {
  const text = notice.flash ?? notice.line;
  $('notice').textContent = text ?? '';
  $('notice').hidden = !text;
}

function notify(text) {
  notice.line = text;
  showNotice();
}

function flash(text) {
  notice.flash = text;
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => {
    notice.flash = null;
    showNotice();
  }, FLASH_MS);
  showNotice();
}

function takeLibrary(tracks) {
  library = tracks;
  byId = new Map(tracks.map((track) => [track.id, track]));
  drawLibrary();
}

function connect() {
  source?.close();
  const line = new EventSource('events');
  source = line;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(connect, SILENCE_MS);
  };
  const on = (event, handler) =>
    line.addEventListener(event, (e) => {
      if (source !== line) return;
      heard();
      handler(JSON.parse(e.data));
    });
  heard();
  line.onopen = () => source === line && notify(null);
  line.onerror = () => {
    if (source !== line) return;
    if (line.readyState !== EventSource.CLOSED) return notify('No connection to the Mac. Trying again…');
    clearTimeout(silence);
    notify('This link has ended. Scan the new code on the Mac (PHONE button).');
  };
  on('ping', () => {});
  on('library', (tracks) => {
    if (drag) late.library = tracks;
    else {
      takeLibrary(tracks);
      draw();
    }
  });
  on('live', (news) => {
    live = news;
    clearTimeout(wantedTimer);
    wanted = null;
    draw();
  });
  on('off', () => {
    line.close();
    clearTimeout(silence);
    notify('Turned off on the Mac. Turn it on there and scan the new code.');
  });
}

// A phone that slept may believe in a line that is long dead.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) connect();
});
connect();
