import * as L from './logic.js';

const API = 'https://api.events.ccc.de/congress/2026/';
const RECHECK_MS = 10 * 60000;
const PX = 2.2; // calendar pixels per minute
const KINDS = { curated: 'Curated', assembly: 'Assembly', self: 'Self-organized' };
const LANGS = { en: 'English', de: 'German' };
const $ = id => document.getElementById(id);

/* ---------- storage ---------- */

// Schedule data is big, so it goes into IndexedDB. Favourites are small and precious: localStorage.
const db = new Promise((ok, no) => {
  const r = indexedDB.open('fahrplan', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const dbGet = async key => {
  const d = await db;
  return new Promise((ok, no) => { const r = d.transaction('kv').objectStore('kv').get(key); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
};
const dbPut = async entries => {
  const d = await db;
  return new Promise((ok, no) => {
    const t = d.transaction('kv', 'readwrite');
    for (const [k, v] of Object.entries(entries)) t.objectStore('kv').put(v, k);
    t.oncomplete = ok; t.onerror = t.onabort = () => no(t.error);
  });
};
const lsGet = (k, fallback) => { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } };
const lsPut = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };

/* ---------- state ---------- */

const NO_FILTER = { kind: '', tracks: [], lang: '', rec: '', fav: false };
const S = {
  main: null, extra: [], events: [], byId: new Map(), hay: new Map(), days: [], dayNo: new Map(),
  changes: [], gone: {}, meta: {}, favs: new Set(lsGet('favs', [])),
  tab: 'schedule', view: lsGet('view', 'calendar'), day: null, q: '', f: { ...NO_FILTER }, chg: 'all',
  seen: lsGet('seen', 0), dotsAfter: 0, busy: false, problem: '', loaded: false,
};

function index() {
  if (!S.main) return;
  S.events = L.merge(S.main.events, S.extra);
  S.byId = new Map(S.events.map(e => [e.id, e]));
  S.hay = new Map(S.events.map(e => [e.id, L.haystack(e)]));
  S.dayNo = new Map(S.main.days.map(d => [d.date, d.n]));
  S.days = [...new Set([...S.main.days.map(d => d.date), ...S.events.map(e => L.dayOf(e.start))])].sort();
  const today = L.dayOf(Date.now());
  if (!S.days.includes(S.day)) S.day = S.days.includes(today) ? today : S.days.find(d => S.dayNo.has(d)) || S.days[0];
}
const dayName = d => (S.dayNo.has(d) ? `Day ${S.dayNo.get(d)}` : L.weekday(d));
const trackColor = e => S.main?.tracks.find(t => t.name === e.track)?.color || '#a9b5a2';
const roomNote = name => S.main?.rooms.find(r => r.name === name)?.note || '';
const roomText = r => r || 'Place not announced';
const favEvents = () => [...S.favs].map(id => S.byId.get(id)).filter(Boolean).sort((a, b) => a.start - b.start);
const goneFavs = () => [...S.favs].filter(id => !S.byId.has(id) && S.gone[id]).map(id => S.gone[id]).sort((a, b) => a.start - b.start);
const unseen = () => S.changes.filter(c => c.at > S.seen).length;

/* ---------- updating ---------- */

async function load(path, read) {
  const r = await fetch(API + path, { cache: 'no-cache', signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return read(await r.text());
}

async function refresh() {
  if (S.busy) return;
  S.busy = true; drawStatus();
  if (!S.main) drawMain(true);
  const [a, b] = await Promise.allSettled([load('schedule.json', t => L.parseSchedule(JSON.parse(t))), load('ical/events/', L.parseIcal)]);
  // Each feed only replaces its own copy, so one failing feed never wipes or "cancels" anything.
  const okA = a.status === 'fulfilled' && L.plausible(a.value.events, S.main?.events);
  const okB = b.status === 'fulfilled' && L.plausible(b.value, S.extra);
  let found = [];
  try {
    if (okA || okB) {
      const before = S.events, first = !S.meta.complete;
      if (okA) S.main = a.value;
      if (okB) S.extra = b.value;
      index();
      const at = Date.now();
      if (S.main) {
        if (!first) found = L.diff(before, S.events, at);
        S.changes = [...found, ...S.changes].slice(0, 600);
        for (const o of before) if (!S.byId.has(o.id) && S.favs.has(o.id)) S.gone[o.id] = o;
        for (const id of Object.keys(S.gone)) if (S.byId.has(id) || !S.favs.has(id)) delete S.gone[id];
      }
      S.meta = { checkedAt: okA && okB ? at : S.meta.checkedAt, complete: S.meta.complete || (okA && okB) };
      await dbPut({ main: S.main, extra: S.extra, changes: S.changes, gone: S.gone, meta: S.meta });
    }
    S.problem = okA && okB ? '' : okA || okB ? 'Partly updated' : navigator.onLine ? 'Update failed' : 'Offline';
  } catch (err) {
    console.error(err);
    S.problem = 'Could not save';
  }
  S.tried = Date.now(); S.busy = false;
  draw(true);
  if (found.length) {
    const mine = found.filter(c => S.favs.has(c.id)).length;
    toast(`${found.length} schedule ${found.length === 1 ? 'change' : 'changes'}${mine ? `, ${mine} in your plan` : ''}`);
  }
  return okA && okB;
}
const refreshIfStale = () => {
  // After a complete failure keep trying (cheap while offline); otherwise wait ten minutes between downloads.
  const last = S.problem === 'Partly updated' ? S.tried : S.problem ? 0 : S.meta.checkedAt || 0;
  if (document.visibilityState === 'visible' && Date.now() - last > RECHECK_MS) refresh();
};

function toggleFav(id) {
  if (S.favs.has(id)) { S.favs.delete(id); } else { S.favs.add(id); navigator.storage?.persist?.().catch(() => {}); }
  if (!lsPut('favs', [...S.favs])) toast('Could not save your plan: storage is full');
}

/* ---------- small DOM helpers ---------- */

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'on') el.addEventListener('click', v);
    else if (k === 'css') for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter(x => x != null && x !== false && x !== ''));
  return el;
}
const PATHS = {
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.9-5.2 2.9 1-5.9L3.500 9.700l5.900-.8z',
  cal: 'M4 5h16v15H4zM4 10h16M9 5v15M8 3v3M16 3v3', list: 'M9 6h11M9 12h11M9 18h11M4.500 6h.01M4.500 12h.01M4.500 18h.01',
  filter: 'M4 6h16M7 12h10M10 18h4', bell: 'M4 12a8 8 0 0 1 14-5.300L20 9M20 4v5h-5M20 12a8 8 0 0 1-14 5.300L4 15M4 20v-5h5',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01', x: 'M6 6l12 12M18 6L6 18',
};
function icon(name, cls) {
  const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); if (cls) s.setAttribute('class', cls);
  p.setAttribute('d', PATHS[name]); s.append(p);
  return s;
}
const span = (toks) => toks.map(k => k.t === 'text' ? k.s : k.t === 'a' ? h('a', { href: k.href, target: '_blank', rel: 'noopener noreferrer' }, k.s) : h({ b: 'strong', i: 'em', code: 'code' }[k.t], null, k.s));
const prose = text => h('div', { class: 'prose' }, L.blocks(text).map(b => b.type === 'h' ? h('h4', null, span(L.inline(b.lines[0])))
  : b.type === 'ul' ? h('ul', null, b.lines.map(l => h('li', null, span(L.inline(l)))))
  : h('p', null, b.lines.map((l, i) => [i ? h('br') : '', span(L.inline(l))]))));
let toastTimer;
function toast(text) { const t = $('toast'); t.textContent = text; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3500); }

const span2 = e => `${L.hhmm(e.start)}–${L.isLong(e) ? L.dateLabel(e.end) + ' ' : ''}${L.hhmm(e.end)}`;
const ago = ts => { const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : L.dateLabel(ts); };

/* ---------- header and tabs ---------- */

function drawStatus() {
  const el = $('status'); if (!el) return;
  const when = S.meta.checkedAt ? `checked ${ago(S.meta.checkedAt)}` : 'not downloaded yet';
  el.className = 'status' + (S.busy ? ' busy' : S.problem ? ' warn' : '');
  el.replaceChildren(h('span', null, S.busy ? 'Checking for changes…' : S.problem ? `${S.problem}, ${when}` : when[0].toUpperCase() + when.slice(1)), icon('bell'));
}

const TITLES = { schedule: 'Schedule', plan: 'My plan', changes: 'Changes', about: 'About' };
function drawHead() {
  const filters = (S.f.kind ? 1 : 0) + S.f.tracks.length + (S.f.lang ? 1 : 0) + (S.f.rec ? 1 : 0) + (S.f.fav ? 1 : 0);
  const kids = [h('div', { class: 'bar' }, h('h1', null, TITLES[S.tab]), h('button', { id: 'status', 'aria-label': 'Check for schedule changes', on: refresh }))];
  if (S.tab === 'schedule' && S.loaded && S.main) {
    const q = h('input', { type: 'search', placeholder: 'Search talks, people, rooms', 'aria-label': 'Search', autocomplete: 'off', autocorrect: 'off', enterkeyhint: 'search' });
    q.value = S.q;
    q.addEventListener('input', () => { const had = !!S.q; S.q = q.value.trim(); $('days').hidden = !!S.q; if (had !== !!S.q) $('days').style.display = S.q ? 'none' : ''; drawMain(); });
    q.addEventListener('keydown', e => { if (e.key === 'Enter') q.blur(); });
    kids.push(h('div', { class: 'tools' }, q,
      h('button', { class: 'icon' + (filters ? ' on' : ''), 'aria-label': filters ? `Filters, ${filters} active` : 'Filters', on: openFilters }, icon('filter'), filters ? h('span', { class: 'count' }, String(filters)) : ''),
      h('button', { class: 'icon', 'aria-label': S.view === 'calendar' ? 'Show as list' : 'Show as calendar', on: () => { S.view = S.view === 'calendar' ? 'list' : 'calendar'; lsPut('view', S.view); draw(); } }, icon(S.view === 'calendar' ? 'list' : 'cal'))));
    kids.push(h('div', { class: 'seg', id: 'days', css: S.q ? { display: 'none' } : {} }, S.days.map(d => h('button', { 'aria-pressed': String(d === S.day), on: () => { S.day = d; draw(); } }, dayName(d), h('small', null, `${L.weekday(d)} ${+d.slice(8)}`)))));
  }
  if (S.tab === 'changes' && S.changes.length)
    kids.push(h('div', { class: 'seg' }, [['all', 'All changes'], ['mine', 'My plan']].map(([k, t]) => h('button', { 'aria-pressed': String(S.chg === k), on: () => { S.chg = k; draw(); } }, t))));
  $('head').replaceChildren(...kids);
  drawStatus();
}
function drawTabs() {
  const n = unseen();
  $('tabs').replaceChildren(...[['schedule', 'cal'], ['plan', 'star'], ['changes', 'bell'], ['about', 'info']].map(([t, i]) =>
    h('button', { 'aria-current': S.tab === t ? 'page' : null, on: () => go(t) }, icon(i), TITLES[t], t === 'changes' && n ? h('span', { class: 'count', 'aria-label': `${n} new` }, n > 99 ? '99+' : String(n)) : '')));
}
function go(tab) {
  if (tab === 'changes') { S.dotsAfter = S.seen; S.seen = Date.now(); lsPut('seen', S.seen); }
  S.tab = tab; draw();
}

/* ---------- lists ---------- */

function star(e) {
  const b = h('button', { class: 'star', 'aria-pressed': String(S.favs.has(e.id)), 'aria-label': `Favourite: ${e.title}`, on: () => { toggleFav(e.id); b.setAttribute('aria-pressed', String(S.favs.has(e.id))); if (S.tab === 'plan' || S.f.fav) drawMain(true); } }, icon('star'));
  return b;
}
function row(e, extra, withTime) {
  const len = Math.round((e.end - e.start) / 60000);
  const meta = [roomText(e.room), L.isLong(e) ? `until ${L.dateLabel(e.end)} ${L.hhmm(e.end)}` : `${len} min`, e.lang && e.lang.toUpperCase(), e.kind !== 'curated' && KINDS[e.kind]].filter(Boolean).join(' · ');
  return h('div', { class: 'row' + (e.end < Date.now() ? ' past' : '') },
    h('button', { class: 'open', on: () => openDetail(e.id) }, withTime ? h('div', { class: 'when' }, span2(e)) : '', h('b', null, e.title), e.speakers.length ? h('div', { class: 'who' }, e.speakers.join(', ')) : '', h('div', { class: 'meta' }, meta),
      e.track ? h('span', { class: 'trk', css: { '--c': trackColor(e) } }, e.track) : '', extra),
    star(e));
}
function timeGroups(events, extra = () => '') {
  const groups = new Map();
  for (const e of events) { const k = L.hhmm(e.start); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  return [...groups].map(([t, es]) => h('section', { class: 'group', 'data-t': es[0].start }, h('h2', null, t), es.map(e => row(e, extra(e)))));
}
const empty = (title, text, ...more) => h('div', { class: 'empty' }, h('b', null, title), text, more.length ? h('div', null, more) : '');
const visible = () => S.events.filter(e => L.matches(e, S.f, S.favs));
const inDay = (events, d) => events.filter(e => !L.isLong(e) && L.dayOf(e.start) === d);
const ongoing = (events, d) => events.filter(e => L.isLong(e) && L.dayOf(e.start) <= d && L.dayOf(e.end) >= d);

function listView() {
  const all = visible(), es = inDay(all, S.day), long = ongoing(all, S.day);
  if (!es.length && !long.length) return nothing();
  return [long.length ? h('section', { class: 'group' }, h('h2', null, 'Running for several days'), long.map(e => row(e))) : '', timeGroups(es)];
}
const nothing = () => empty('No talks match', 'Try another day or fewer filters.', h('button', { class: 'btn', on: () => { S.f = { ...NO_FILTER }; draw(); } }, 'Clear filters'));
function searchView() {
  const t = L.terms(S.q), hits = visible().filter(e => t.every(x => S.hay.get(e.id).includes(x)));
  if (!hits.length) return empty('Nothing found', `No talk matches “${S.q}”.`);
  return S.days.map(d => { const es = hits.filter(e => L.dayOf(e.start) === d); return es.length ? h('section', null, h('div', { class: 'dayhead' }, `${dayName(d)}, ${L.dateLabel(es[0].start)}`), es.map(e => row(e, '', true))) : ''; });
}

/* ---------- calendar ---------- */

function calendarView() {
  const all = visible(), es = inDay(all, S.day), long = ongoing(all, S.day);
  if (!es.length && !long.length) return nothing();
  const longNote = long.map(e => h('div', { class: 'note' }, h('p', null, h('strong', null, e.title), ` runs until ${L.dateLabel(e.end)}`), h('button', { on: () => openDetail(e.id) }, 'Details')));
  if (!es.length) return longNote;
  const base = L.dayStart(S.day), HOUR = 3600000;
  const from = base + Math.floor((Math.min(...es.map(e => e.start)) - base) / HOUR) * HOUR, to = base + Math.ceil((Math.max(...es.map(e => e.end)) - base) / HOUR) * HOUR;
  const px = ms => ms / 60000 * PX, height = px(to - from), known = new Set(S.main.rooms.map(r => r.name));
  const cols = S.main.rooms.map(r => ({ name: r.name, note: r.note, es: es.filter(e => e.room === r.name) })).filter(c => c.es.length);
  const rest = es.filter(e => !known.has(e.room));
  if (rest.length) cols.push({ name: 'Other places', note: 'Meetups, assemblies', es: rest, loose: true });

  const heads = [h('div', { class: 'corner' })], bodies = [];
  const hours = h('div', { class: 'hours', css: { height: height + 'px' } });
  for (let t = from; t < to; t += HOUR) hours.append(h('i', { css: { top: px(t - from) + 'px' } }, L.hhmm(t)));
  bodies.push(hours);
  const widths = [];
  for (const c of cols) {
    const { count, lane } = L.lanes(c.es), w = c.loose ? 128 : Math.max(136, count * 110), lw = w * (c.loose ? 1 : 1 / count);
    widths.push((c.loose ? count * 128 : w) + 'px');
    heads.push(h('div', { class: 'room' }, h('span', null, c.name, h('small', null, c.note))));
    const col = h('div', { class: 'col', css: { height: height + 'px', '--hour': px(HOUR) + 'px' } });
    for (const e of [...c.es].sort((a, b) => a.start - b.start)) {
      const tall = Math.max(px(e.end - e.start) - 2, 22), lines = Math.max(1, Math.floor((tall - 8 - (tall > 50 ? 14 : 0) - (tall > 70 ? 14 : 0)) / 15)), fav = S.favs.has(e.id);
      col.append(h('button', { class: 'blk' + (fav ? ' fav' : '') + (e.end < Date.now() ? ' past' : ''), 'data-id': e.id, 'aria-label': `${L.hhmm(e.start)} ${e.title}, ${roomText(e.room)}${fav ? ', in your plan' : ''}`, on: () => openDetail(e.id),
        css: { top: px(e.start - from) + 1 + 'px', height: tall + 'px', left: lane.get(e.id) * lw + 2 + 'px', width: lw - 5 + 'px', '--c': trackColor(e), '--n': Math.min(lines, 8) } },
      h('div', null, fav ? h('span', { class: 's' }, icon('star')) : '', tall > 50 ? h('small', null, `${L.hhmm(e.start)}–${L.hhmm(e.end)}`) : '', h('b', null, e.title), tall > 70 ? h('small', null, c.loose ? roomText(e.room) : e.speakers.join(', ')) : '')));
    }
    if (Date.now() > from && Date.now() < to) col.append(h('div', { class: 'now', css: { top: px(Date.now() - from) + 'px' } }));
    bodies.push(col);
  }
  return [longNote, h('div', { class: 'cal', 'data-from': from, css: { 'grid-template-columns': '52px ' + widths.join(' ') } }, heads, bodies)];
}

/* ---------- my plan, changes, about ---------- */

function planView() {
  const es = favEvents(), gone = goneFavs();
  if (!es.length && !gone.length) return empty('Your plan is empty', 'Tap the star next to a talk and it shows up here, with a warning when two talks overlap.', h('button', { class: 'btn main', on: () => go('schedule') }, 'Browse the schedule'));
  const clash = L.overlaps(es);
  const warn = e => (clash.get(e.id) || []).map(c => h('div', { class: 'warnline' }, `Overlaps ${c.min} min with ${c.title}`));
  const changed = e => { const c = S.changes.find(c => c.id === e.id && c.type === 'changed'); return c ? changeLines(c) : ''; };
  return [
    gone.length ? h('section', { class: 'group' }, h('h2', null, 'No longer in the schedule'), gone.map(e => h('div', { class: 'row' }, h('div', { class: 'open' }, h('b', null, e.title), h('div', { class: 'warnline bad' }, `Was ${L.dateLabel(e.start)}, ${span2(e)}, ${roomText(e.room)}`)), star(e)))) : '',
    S.days.map(d => { const day = es.filter(e => L.dayOf(e.start) === d); return day.length ? h('section', null, h('div', { class: 'dayhead' }, `${dayName(d)}, ${L.weekday(d)} ${+d.slice(8)} Dec`), day.map(e => row(e, [warn(e), changed(e)], true))) : ''; }),
  ];
}
function changeLines(c) {
  if (c.type === 'new') return h('div', { class: 'warnline' }, `New: ${L.dateLabel(c.start)}, ${L.hhmm(c.start)}, ${roomText(c.room)}`);
  if (c.type === 'removed') return h('div', { class: 'warnline bad' }, `Removed, was ${L.dateLabel(c.start)}, ${L.hhmm(c.start)}, ${roomText(c.room)}`);
  const t = (v, other) => `${L.dateLabel(v[0]) !== L.dateLabel(other[0]) ? L.dateLabel(v[0]) + ' ' : ''}${L.hhmm(v[0])}–${L.hhmm(v[1])}`;
  return c.changes.map(x => {
    const [a, b] = x.field === 'time' ? [t(x.from, x.to), t(x.to, x.from)] : x.field === 'room' ? [roomText(x.from), roomText(x.to)] : [x.from, x.to];
    return h('div', { class: 'warnline' }, `${x.field[0].toUpperCase() + x.field.slice(1)}: `, h('span', { class: 'old' }, a), ` → ${b}`);
  });
}
function changesView() {
  const cs = S.changes.filter(c => S.chg === 'all' || S.favs.has(c.id));
  if (!cs.length) return S.changes.length ? empty('No changes in your plan', 'Nothing you starred has changed.') : empty('No changes so far', 'The app compares the schedule each time it updates. New, moved, renamed and removed talks will be listed here.');
  const groups = new Map();
  for (const c of cs) groups.set(c.at, [...(groups.get(c.at) || []), c]);
  return [...groups].map(([at, list]) => h('section', null, h('div', { class: 'dayhead' }, `Found ${L.dateLabel(at)}, ${L.hhmm(at)}`), h('div', { css: { height: '8px' } }), list.map(c => {
    const e = S.byId.get(c.id), inner = [h('b', { class: c.at > S.dotsAfter ? 'new-dot' : null }, c.title), changeLines(c)];
    return h('div', { class: 'row' }, e ? h('button', { class: 'open', on: () => openDetail(c.id) }, inner) : h('div', { class: 'open' }, inner), e || S.favs.has(c.id) ? star(e || { id: c.id, title: c.title }) : '');
  })));
}
function aboutView() {
  const offline = !!navigator.serviceWorker?.controller, n = k => S.events.filter(e => e.kind === k).length;
  const ta = h('textarea', { 'aria-label': 'Plan backup text', placeholder: 'Paste a plan from another device here', autocapitalize: 'off', spellcheck: 'false' });
  return h('div', { class: 'page' },
    h('h2', null, 'Ready for offline?'),
    h('dl', { class: 'facts' }, h('dt', null, 'App'), h('dd', null, offline ? 'Saved on this device' : 'Not saved yet. Close and reopen it once while online.'),
      h('dt', null, 'Schedule'), h('dd', null, S.main ? `${S.events.length} events saved (${n('curated')} curated, ${n('assembly')} assembly, ${n('self')} self-organized)` : 'Not downloaded yet'),
      h('dt', null, 'Last check'), h('dd', null, S.meta.checkedAt ? `${L.dateLabel(S.meta.checkedAt)}, ${L.hhmm(S.meta.checkedAt)}` : 'Never'),
      h('dt', null, 'Your plan'), h('dd', null, `${S.favs.size} ${S.favs.size === 1 ? 'talk' : 'talks'}`)),
    h('p', { class: 'sub' }, 'The app looks for changes when you open it and every time you tap the status at the top right. It cannot check while it is closed.'),
    h('h2', null, 'Back up or move your plan'),
    h('p', { class: 'sub' }, 'Your favourites exist only on this device. Copy them to keep a backup, or paste them on another device.'), ta,
    h('div', { class: 'btns' },
      h('button', { class: 'btn', disabled: !S.favs.size, on: async () => { ta.value = '40C3 plan: ' + [...S.favs].join(' '); try { await navigator.clipboard.writeText(ta.value); toast('Plan copied'); } catch { ta.select(); toast('Select and copy the text'); } } }, 'Copy my plan'),
      h('button', { class: 'btn', on: () => {
        const ids = (ta.value.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) || []).map(x => x.toLowerCase()).filter(id => S.byId.has(id) && !S.favs.has(id));
        ids.forEach(id => S.favs.add(id)); lsPut('favs', [...S.favs]); toast(ids.length ? `${ids.length} ${ids.length === 1 ? 'talk' : 'talks'} added to your plan` : 'No new talks found in that text'); if (ids.length) draw(true);
      } }, 'Add pasted plan')),
    h('h2', null, 'Source'),
    h('p', { class: 'sub' }, 'Unofficial, for personal use. All data comes from the public feeds of the ', h('a', { href: 'https://events.ccc.de/congress/2026/hub/en/schedule/', target: '_blank', rel: 'noopener noreferrer' }, '40C3 hub'), '. Times are Hamburg time.'));
}

/* ---------- sheets ---------- */

function sheet(dlg, title, body, foot) {
  dlg.replaceChildren(h('div', { class: 'sheethead' }, title, h('button', { 'aria-label': 'Close', on: () => dlg.close() }, icon('x'))), h('div', { class: 'sheet' }, body), h('div', { class: 'sheetfoot' }, foot));
  if (!dlg.open) dlg.showModal();
}
for (const id of ['detail', 'filters']) $(id).addEventListener('click', e => { if (e.target === $(id)) $(id).close(); });

function openDetail(id) {
  const e = S.byId.get(id); if (!e) return;
  const note = roomNote(e.room), changes = S.changes.filter(c => c.id === id);
  const near = L.overlaps([...favEvents().filter(x => x.id !== id), e]).get(id) || [];
  const fav = h('button', { class: 'btn main' });
  const paint = () => { const on = S.favs.has(id); fav.className = 'btn main' + (on ? ' saved' : ''); fav.setAttribute('aria-pressed', String(on)); fav.replaceChildren(icon('star', on ? 'fill' : ''), on ? 'In my plan' : 'Add to my plan'); };
  fav.addEventListener('click', () => { toggleFav(id); paint(); drawMain(true); }); paint();
  const fact = (k, v) => v ? [h('dt', null, k), h('dd', null, v)] : '';
  sheet($('detail'), `${dayName(L.dayOf(e.start))}, ${L.dateLabel(e.start)}`, [
    h('h2', null, e.title), e.subtitle ? h('p', { class: 'sub' }, e.subtitle) : '',
    h('dl', { class: 'facts' }, fact('Time', span2(e)), fact('Where', roomText(e.room) + (note ? ` (${note})` : '')), fact('Who', e.speakers.join(', ')),
      fact('Track', e.track && h('span', { css: { color: trackColor(e) } }, e.track)), fact('Language', e.lang && e.lang.split(/,\s*/).map(l => LANGS[l] || l).join(', ')), fact('Kind', KINDS[e.kind] + (e.type && e.type !== 'other' ? `, ${e.type}` : '')),
      fact('Recording', e.rec === true ? 'Will be recorded' : e.rec === false ? 'Not recorded' : '')),
    near.length ? h('div', { class: 'box amber' }, near.map(c => h('p', null, `Overlaps ${c.min} min with ${c.title} in your plan`))) : '',
    changes.length ? h('div', { class: 'box' }, changes.map(c => [h('div', { class: 'meta' }, `Changed, found ${L.dateLabel(c.at)} ${L.hhmm(c.at)}`), changeLines(c)])) : '',
    e.abstract ? prose(e.abstract) : '', /[\p{L}\p{N}]/u.test(e.description) && e.description !== e.abstract ? [e.abstract ? h('h3', null, 'Description') : '', prose(e.description)] : '',
    h('h3', null, 'Links (need internet)'), h('ul', { class: 'prose', css: { 'padding-left': '20px' } }, [{ url: e.url, title: 'This talk on the 40C3 hub' }, ...e.links].filter(l => /^https?:/.test(l.url)).map(l => h('li', null, h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.title)))),
  ], [fav]);
  $('detail').querySelector('.sheet').scrollTop = 0;
}

function openFilters() {
  const top = $('filters').querySelector('.sheet')?.scrollTop || 0;
  const set = patch => { S.f = { ...S.f, ...patch }; drawHead(); drawMain(); openFilters(); };
  const pick = (key, opts) => h('div', { class: 'chips' }, opts.map(([v, t]) => h('button', { 'aria-pressed': String(S.f[key] === v), on: () => set({ [key]: v }) }, t)));
  const n = visible().filter(e => S.q || L.dayOf(e.start) === S.day).length;
  sheet($('filters'), 'Filters', [
    h('h3', null, 'Kind'), pick('kind', [['', 'All'], ...Object.entries(KINDS)]),
    h('h3', null, 'Tracks'), h('div', { class: 'chips' }, S.main.tracks.map(t => { const on = S.f.tracks.includes(t.name); return h('button', { 'aria-pressed': String(on), css: { '--c': t.color }, on: () => set({ tracks: on ? S.f.tracks.filter(x => x !== t.name) : [...S.f.tracks, t.name] }) }, t.name); })),
    h('h3', null, 'Language'), pick('lang', [['', 'Any'], ['en', 'English'], ['de', 'German']]),
    h('h3', null, 'Recording'), pick('rec', [['', 'Any'], ['yes', 'Recorded'], ['no', 'Not recorded']]),
    h('h3', null, 'My plan'), pick('fav', [[false, 'All talks'], [true, 'Only favourites']]),
    S.f.lang || S.f.rec ? h('p', { class: 'sub' }, 'Self-organized sessions without this information are hidden.') : '',
  ], [h('button', { class: 'btn', on: () => set({ ...NO_FILTER }) }, 'Clear'), h('button', { class: 'btn main', on: () => $('filters').close() }, S.q ? 'Show results' : `Show ${n} on ${dayName(S.day)}`)]);
  $('filters').querySelector('.sheet').scrollTop = top;
}

/* ---------- drawing ---------- */

const keyNow = () => [S.tab, S.q ? 'q' : S.view, S.day].join();
let shown = '';
function drawMain(keep) {
  const old = $('main').querySelector('.scroll'), pos = old && (keep || keyNow() === shown) ? [old.scrollTop, old.scrollLeft] : null;
  const box = h('div', { class: 'scroll' });
  if (!S.loaded) box.append(empty('Opening…', ''));
  else if (S.tab === 'about') box.append(aboutView());
  else if (!S.main) box.append(S.busy ? empty('Downloading the schedule…', 'About 2 MB, only needed once.') : empty('No schedule yet', 'Connect to the internet once to download it. After that it works offline.', h('button', { class: 'btn main', on: refresh }, 'Try again')));
  else {
    if (S.tab === 'schedule' && navigator.standalone === false && !lsGet('hint', false))
      box.append(h('div', { class: 'note' }, h('p', null, 'For offline use: tap Share, then “Add to Home Screen”, and open the app from there once while online. Star talks there, not here in Safari.'), h('button', { on: () => { lsPut('hint', true); drawMain(); } }, 'OK')));
    box.append(...[S.tab === 'plan' ? planView() : S.tab === 'changes' ? changesView() : S.q ? searchView() : S.view === 'calendar' ? calendarView() : listView()].flat(9).filter(x => x !== ''));
  }
  const live = S.main && S.tab === 'schedule' && !S.q && S.day === L.dayOf(Date.now());
  $('main').replaceChildren(box, live ? h('button', { class: 'jump', on: () => toNow(box) }, 'Now') : '');
  if (pos) box.scrollTo(pos[1], pos[0]); else if (live) toNow(box);
  shown = keyNow();
}
function toNow(box) {
  const cal = box.querySelector('.cal');
  if (cal) { box.scrollTop = Math.max(0, cal.offsetTop + (Date.now() - cal.dataset.from) / 60000 * PX - 120); return; }
  const groups = [...box.querySelectorAll('.group[data-t]')], g = groups.filter(x => +x.dataset.t <= Date.now()).pop() || groups[0];
  if (g) box.scrollTop = g.offsetTop;
}
function draw(keep) {
  // Rebuilding the header would close the keyboard, so leave it alone while someone is typing.
  if (document.activeElement?.type === 'search' && keep) drawStatus(); else drawHead();
  if (!(keep && S.tab === 'about' && document.activeElement?.tagName === 'TEXTAREA')) drawMain(keep);
  drawTabs();
}

/* ---------- start ---------- */

draw();
try {
  const [main, extra, changes, gone, meta] = await Promise.all(['main', 'extra', 'changes', 'gone', 'meta'].map(dbGet));
  Object.assign(S, { main: main || null, extra: extra || [], changes: changes || [], gone: gone || {}, meta: meta || {} });
  index();
} catch (err) { console.error(err); S.problem = 'Storage unavailable'; }
S.loaded = true;
draw();
refreshIfStale();
document.addEventListener('visibilitychange', () => { drawStatus(); refreshIfStale(); });
window.addEventListener('online', refreshIfStale);
setInterval(() => { drawStatus(); refreshIfStale(); }, 60000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(err => console.error('Offline support failed', err));
