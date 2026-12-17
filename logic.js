// Pure schedule logic: no DOM, no storage, so it can be tested with Node.

const MIN = 60000;
export const LONG_MS = 12 * 60 * MIN; // multi-day things (CTFs etc.) are listed separately

// The congress is in late December, so Hamburg is always UTC+1.
const berlin = ts => new Date(ts + 60 * MIN).toISOString();
export const dayOf = ts => berlin(ts - 6 * 60 * MIN).slice(0, 10); // a congress day runs 06:00–06:00
export const dayStart = day => Date.parse(day + 'T06:00:00+01:00');
export const hhmm = ts => berlin(ts).slice(11, 16);
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const weekday = day => WD[new Date(day + 'T12:00:00Z').getUTCDay()];
export const dateLabel = ts => {
  const d = berlin(ts).slice(0, 10);
  return `${weekday(d)} ${+d.slice(8)} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+d.slice(5, 7) - 1]}`;
};

const clean = s => (s == null ? '' : String(s)).trim();

export function parseSchedule(json) {
  const c = json?.schedule?.conference;
  if (!c || !Array.isArray(c.days)) throw new Error('Unexpected schedule format');
  const events = [];
  for (const day of c.days) for (const list of Object.values(day.rooms || {})) for (const e of list) {
    const start = Date.parse(e.date);
    const [h, m] = String(e.duration || '0:0').split(':').slice(-2).map(Number);
    if (!e.guid || !Number.isFinite(start)) continue;
    events.push({
      id: e.guid, title: clean(e.title), subtitle: clean(e.subtitle), start, end: start + (h * 60 + m) * MIN,
      room: clean(e.room), kind: e.code ? 'curated' : 'assembly', track: clean(e.track), type: clean(e.type),
      lang: clean(e.language), speakers: (e.persons || []).map(p => clean(p.public_name || p.name)).filter(Boolean),
      abstract: clean(e.abstract), description: clean(e.description), url: clean(e.url),
      links: [...(e.links || []), ...(e.attachments || [])].filter(l => /^https?:/.test(l.url)).map(l => ({ url: l.url, title: clean(l.title) || l.url })),
      rec: e.do_not_record === true ? false : e.do_not_record === false ? true : null,
    });
  }
  return {
    events,
    rooms: (c.rooms || []).map(r => ({ name: clean(r.name), note: r.type === 'stage' ? clean(r.description_en) : '' })),
    tracks: (c.tracks || []).map(t => ({ name: clean(t.name), color: /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : '#9aa694' })),
    days: c.days.map(d => ({ n: d.index, date: d.date })),
  };
}

const unesc = s => s.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
const icalTime = s => {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)$/.exec(s || '');
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ? 'Z' : '+01:00'}`) : NaN;
};

export function parseIcal(text) {
  if (!/BEGIN:VCALENDAR/.test(text)) throw new Error('Unexpected calendar format');
  const events = [];
  for (const block of text.replace(/\r?\n[ \t]/g, '').split('BEGIN:VEVENT').slice(1)) {
    const p = {};
    for (const line of block.split('END:VEVENT')[0].split(/\r?\n/)) {
      const m = /^([A-Z][A-Z0-9-]*)(?:;[^:]*)?:(.*)$/s.exec(line);
      if (m) p[m[1]] = m[2];
    }
    const start = icalTime(p.DTSTART), end = icalTime(p.DTEND);
    if (!p.UID || !Number.isFinite(start)) continue;
    const cats = (p.CATEGORIES || '').split(/(?<!\\),/).map(c => unesc(c).trim()).filter(Boolean);
    const track = cats.find(c => c !== 'official' && c !== 'not recorded') || '';
    events.push({
      id: p.UID, title: clean(unesc(p.SUMMARY || '')), subtitle: '', start, end: Number.isFinite(end) ? end : start,
      room: clean(unesc(p.LOCATION || '')), kind: cats.includes('official') ? 'self' : 'assembly', track, type: '',
      lang: '', speakers: [], abstract: '',
      description: clean(unesc(p.DESCRIPTION || '').replace(/^Full details:[^\n]*\n+/, '').replace(/^Description:\n/, '')),
      url: clean(p.URL), links: [], rec: cats.includes('not recorded') ? false : null,
    });
  }
  return events;
}

// schedule.json has the richer records; the calendar feed adds everything without an official room.
export function merge(main, extra) {
  const ids = new Set(main.map(e => e.id));
  return [...main, ...extra.filter(e => !ids.has(e.id))]
    .sort((a, b) => a.start - b.start || a.room.localeCompare(b.room) || a.title.localeCompare(b.title));
}

// A feed that suddenly loses most of its events is broken, not a mass cancellation.
export const plausible = (next, prev) => next.length > 0 && (!prev?.length || next.length >= prev.length / 2);

export function diff(prev, next, at) {
  const before = new Map(prev.map(e => [e.id, e])), after = new Map(next.map(e => [e.id, e])), out = [];
  for (const e of next) {
    const o = before.get(e.id);
    if (!o) { out.push({ id: e.id, at, type: 'new', title: e.title, start: e.start, end: e.end, room: e.room }); continue; }
    const changes = [];
    if (o.start !== e.start || o.end !== e.end) changes.push({ field: 'time', from: [o.start, o.end], to: [e.start, e.end] });
    if (o.room !== e.room) changes.push({ field: 'room', from: o.room, to: e.room });
    if (o.title !== e.title) changes.push({ field: 'title', from: o.title, to: e.title });
    // A session moving between the two feeds gains or loses its speaker list; that is not news.
    if (o.speakers.length && e.speakers.length && o.speakers.join() !== e.speakers.join())
      changes.push({ field: 'speakers', from: o.speakers.join(', '), to: e.speakers.join(', ') });
    if (o.rec !== null && e.rec !== null && o.rec !== e.rec)
      changes.push({ field: 'recording', from: o.rec ? 'recorded' : 'not recorded', to: e.rec ? 'recorded' : 'not recorded' });
    if (changes.length) out.push({ id: e.id, at, type: 'changed', title: e.title, start: e.start, end: e.end, room: e.room, changes });
  }
  for (const o of prev) if (!after.has(o.id)) out.push({ id: o.id, at, type: 'removed', title: o.title, start: o.start, end: o.end, room: o.room });
  return out.sort((a, b) => a.start - b.start);
}

export const isLong = e => e.end - e.start >= LONG_MS;

export function overlaps(events) {
  const list = events.filter(e => !isLong(e)).sort((a, b) => a.start - b.start), out = new Map();
  const add = (a, b, min) => out.set(a.id, [...(out.get(a.id) || []), { id: b.id, title: b.title, min }]);
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length && list[j].start < list[i].end; j++) {
    const min = Math.round((Math.min(list[i].end, list[j].end) - list[j].start) / MIN);
    if (min > 0) { add(list[i], list[j], min); add(list[j], list[i], min); }
  }
  return out;
}

// Side-by-side lanes for events that share a calendar column.
export function lanes(events) {
  const ends = [], lane = new Map();
  for (const e of [...events].sort((a, b) => a.start - b.start || b.end - a.end)) {
    let i = ends.findIndex(t => t <= e.start);
    if (i < 0) i = ends.length;
    ends[i] = Math.max(e.end, e.start + 10 * MIN);
    lane.set(e.id, i);
  }
  return { count: ends.length, lane };
}

const fold = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export const haystack = e => fold([e.title, e.subtitle, e.speakers.join(' '), e.room, e.track, e.type, e.abstract, e.description].join('\n'));
export const terms = q => fold(q).split(/\s+/).filter(Boolean);

export function matches(e, f, favs) {
  if (f.kind && e.kind !== f.kind) return false;
  if (f.tracks?.length && !f.tracks.includes(e.track)) return false;
  if (f.lang && !e.lang.split(/,\s*/).includes(f.lang)) return false;
  if (f.rec === 'yes' && e.rec !== true) return false;
  if (f.rec === 'no' && e.rec !== false) return false;
  if (f.fav && !favs.has(e.id)) return false;
  return true;
}

// Small, safe subset of Markdown → plain tokens. The UI turns these into text nodes, never HTML.
const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|\*\*([^*\n]+)\*\*|(?<![\p{L}\p{N}*\\])\*([^*\s\\][^*\n\\]*)\*(?![\p{L}\p{N}*])|(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*])/gu;
const plain = s => s.replace(/\\([\\*_`[\]()#.!>-])/g, '$1');
export function inline(text) {
  const out = []; let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) out.push({ t: 'text', s: plain(text.slice(at, m.index)) });
    if (m[1]) out.push({ t: 'code', s: m[1] });
    else if (m[2]) out.push({ t: 'a', s: plain(m[2]), href: m[3] });
    else if (m[4]) out.push({ t: 'b', s: plain(m[4]) });
    else if (m[5] || m[6]) out.push({ t: 'i', s: plain(m[5] || m[6]) });
    else out.push({ t: 'a', s: m[7], href: m[7] });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ t: 'text', s: plain(text.slice(at)) });
  return out;
}
export function blocks(text) {
  const out = []; let cur = null;
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const h = /^#{1,6}\s+(.*)$/.exec(line), li = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (!line.trim()) cur = null;
    else if (h) { out.push({ type: 'h', lines: [h[1]] }); cur = null; }
    else if (li) { if (cur?.type !== 'ul') out.push(cur = { type: 'ul', lines: [] }); cur.lines.push(li[1]); }
    else if (cur?.type === 'ul' && /^\s+/.test(line)) cur.lines[cur.lines.length - 1] += ' ' + line.trim();
    else { if (cur?.type !== 'p') out.push(cur = { type: 'p', lines: [] }); cur.lines.push(line); }
  }
  return out;
}
