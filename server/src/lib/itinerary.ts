// Reading a travel agency's itinerary (a PDF, or the text of its email) into flights for Rotations: who travels, the
// booking reference, and each flight with its airports, date and times. Then which rotation each part belongs to: the
// flights into the meeting airport are the flight in for the rotation that starts next, the flights out of it are the
// flight home for the rotation that ended just before. Nothing is saved here: the office checks it first.
import type { DB } from '../db/db.js';
import { readText, type DocText } from './doctext.js';
import { addDays, getRotationSettings, loadPeople, loadRotations, nameKey, type Leg } from './rotations.js';

export interface ReadItinerary { passenger: string | null; reference: string | null; legs: Leg[]; text: string }
export interface Proposal { personId: number | null; name: string | null; kind: 'in' | 'home'; day: string | null; rotation: { start: string; end: string; codes: string[] } | null; legs: Leg[]; confirmation: string | null; why: string }

// Airlines the office is likely to see, by IATA code and by name.
const AIRLINES: Record<string, string> = {
  'air canada': 'AC', 'air canada express': 'AC', 'air canada rouge': 'AC', jazz: 'AC', westjet: 'WS', 'westjet encore': 'WS', 'calm air': 'MO',
  perimeter: 'PB', 'perimeter aviation': 'PB', flair: 'F8', 'flair airlines': 'F8', porter: 'PD', 'porter airlines': 'PD', 'air transat': 'TS',
  'pacific coastal': '8P', 'central mountain air': '9M', 'pal airlines': 'PB', 'canadian north': '5T', 'air north': '4N', 'lynx air': 'Y9',
  'united': 'UA', 'delta': 'DL', 'american airlines': 'AA', 'sunwing': 'WG',
};
const CODES = new Set([...Object.values(AIRLINES), 'AC', 'WS', 'MO', 'PB', 'F8', 'PD', 'TS', 'WG', '4N', '5T', '8P', '9M', 'QK', 'RV', 'UA', 'DL', 'AA']);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The words of a PDF as lines, top to bottom, left to right. */
function lines(doc: DocText): string[] {
  const out: string[] = [];
  for (const p of doc.pages) {
    const rows: { y: number; words: { x: number; t: string }[] }[] = [];
    for (const w of [...p.words].sort((a, b) => b.y - a.y)) {
      const row = rows.find((r) => Math.abs(r.y - w.y) <= Math.max(2, w.h * 0.4));
      if (row) row.words.push({ x: w.x, t: w.t }); else rows.push({ y: w.y, words: [{ x: w.x, t: w.t }] });
    }
    for (const r of rows) out.push(r.words.sort((a, b) => a.x - b.x).map((w) => w.t).join(' '));
  }
  return out;
}

/** An email's text: tags, styles and entities taken out. */
export function emailText(raw: string) {
  return raw.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/=\r?\n/g, '')
    .split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

export async function itineraryText(buf: Buffer): Promise<string> {
  if (buf.subarray(0, 5).toString() === '%PDF-') return lines(await readText(buf, 'application/pdf')).join('\n');
  const raw = buf.toString('utf8');
  return /^\s*BEGIN:VCALENDAR/.test(raw) ? raw : emailText(raw);
}

/** A calendar file (.ics), as Melon sends one per trip: an event per flight, its description saying
 *  "Flight: WS539\nDeparture: YWG at Sat Dec 19 2026 05:50:00 GMT-0500\nArrival: YLW at ...\nConfirmation: NWWTMS".
 *  The times are taken as written there (each airport's own clock). Without a description, the summary
 *  ("Flight WS539 to YLW"), the location ("YWG Airport") and the event's own times are used. */
export function parseCalendar(raw: string): ReadItinerary {
  const unfolded = raw.replace(/\r?\n[ \t]/g, '');
  const legs: Leg[] = []; let reference: string | null = null;
  for (const ev of unfolded.split('BEGIN:VEVENT').slice(1)) {
    const field = (k: string) => ev.match(new RegExp(`^${k}(?:;[^:\\r\\n]*)?:(.*)$`, 'm'))?.[1]?.trim() ?? '';
    const desc = field('DESCRIPTION').replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';');
    const summary = field('SUMMARY');
    const flightRaw = desc.match(/Flight:\s*([A-Z0-9]{2})\s?(\d{1,4})/i) ?? summary.match(/\b([A-Z0-9]{2})\s?(\d{1,4})\b/);
    if (!flightRaw) continue;
    const when = (label: string) => {
      const m = desc.match(new RegExp(`${label}:\\s*([A-Z]{3})\\s+at\\s+\\w{3}\\s+(\\w{3})\\s+(\\d{1,2})\\s+(\\d{4})\\s+(\\d{2}):(\\d{2})`, 'i'));
      return m ? { ap: m[1].toUpperCase(), date: `${m[4]}-${pad(MONTHS.indexOf(m[2].toLowerCase()) + 1)}-${pad(Number(m[3]))}`, time: `${m[5]}:${m[6]}` } : null;
    };
    const dep = when('Departure'); const arr = when('Arrival');
    const ics = (v: string) => { const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/); return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, time: m[4] ? `${m[4]}:${m[5]}` : null } : null; };
    const start = ics(field('DTSTART')); const end = ics(field('DTEND'));
    const from = dep?.ap ?? field('LOCATION').match(/\b([A-Z]{3})\b/)?.[1] ?? '';
    const to = arr?.ap ?? summary.match(/\bto\s+([A-Z]{3})\b/i)?.[1]?.toUpperCase() ?? '';
    const date = dep?.date ?? start?.date;
    if (!date || !from || !to) continue;
    legs.push({ flight: `${flightRaw[1].toUpperCase()} ${Number(flightRaw[2])}`, from, to, date, departs: dep?.time ?? start?.time ?? null, arrives: arr?.time ?? end?.time ?? null });
    reference ??= desc.match(/Confirmation:\s*([A-Z0-9]{5,8})/i)?.[1]?.toUpperCase() ?? null;
  }
  legs.sort((a, b) => (a.date + (a.departs ?? '')).localeCompare(b.date + (b.departs ?? '')));
  return { passenger: null, reference, legs, text: unfolded };
}

/** A name in a file name ("itinerary hunter.ics" → "hunter"). */
export const nameFromFile = (file: string) => file.replace(/\.[a-z0-9]+$/i, '').replace(/[_\-.]+/g, ' ').replace(/\b(itinerary|itin|melon|trip|flights?|booking|copy of|e ?ticket|receipt|confirmation)\b/gi, ' ').replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim() || null;

const pad = (n: number) => String(n).padStart(2, '0');
/** Every date in a piece of text, in order: 05 Dec 2026, Dec 5, 2026, Friday, December 5, 2026, 2026-12-05, 05DEC26, 12/05/2026 (month first). */
function dates(t: string, on: string): { at: number; d: string }[] {
  const year = Number(on.slice(0, 4));
  const out: { at: number; d: string }[] = [];
  const mon = (s: string) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
  const y4 = (s?: string) => (!s ? null : s.length === 2 ? 2000 + Number(s) : Number(s));
  // No year written: the one that puts the date nearest ahead (a January trip on an itinerary read in December).
  const guess = (m: number, d: number) => (`${year}-${pad(m)}-${pad(d)}` < addDays(on, -60) ? year + 1 : year);
  const push = (at: number, y0: number | null, m: number, d: number) => { const y = y0 ?? guess(m, d); if (m >= 1 && m <= 12 && d >= 1 && d <= 31) out.push({ at, d: `${y}-${pad(m)}-${pad(d)}` }); };
  let m: RegExpExecArray | null;
  const re = [
    [/\b(\d{4})-(\d{2})-(\d{2})\b/g, (x: RegExpExecArray) => push(x.index, Number(x[1]), Number(x[2]), Number(x[3]))],
    [/\b(\d{1,2})\s?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s?(\d{4}|\d{2})?\b/gi, (x: RegExpExecArray) => push(x.index, y4(x[3]), mon(x[2]), Number(x[1]))],
    [/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s(\d{1,2})(?:st|nd|rd|th)?,?\s?(\d{4})?\b/gi, (x: RegExpExecArray) => push(x.index, y4(x[3]), mon(x[1]), Number(x[2]))],
    [/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g, (x: RegExpExecArray) => push(x.index, Number(x[3]), Number(x[1]), Number(x[2]))],
  ] as const;
  for (const [r, f] of re) { r.lastIndex = 0; while ((m = r.exec(t))) f(m); }
  return out.sort((a, b) => a.at - b.at).filter((x, i, a) => i === 0 || x.at !== a[i - 1].at);
}
/** Every time of day, in order: 10:15, 1:05 PM, 13h05. */
function times(t: string): { at: number; t: string }[] {
  const out: { at: number; t: string }[] = [];
  const re = /\b(\d{1,2})[:h](\d{2})\s?([ap]\.?m\.?)?(?![\d/])/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    let h = Number(m[1]); const mi = Number(m[2]);
    const ap = m[3]?.toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h < 24 && mi < 60) out.push({ at: m.index, t: `${pad(h)}:${pad(mi)}` });
  }
  return out;
}

const WEEKDAY_DATE = /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*,?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\.?\s+(\d{1,2}),?\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*([ap])\.?m\.?/gi;

/** Melon's itinerary (the PDF, or its email): "Flight 1 / Vancouver to Winnipeg / ... / Air Canada - Flights Number
 *  292 / Vancouver (YVR - ... / Sat, Dec 5, 2026 9:20am ... 2:07pm". In the PDF the two columns of each flight
 *  (leaving, arriving) come out interleaved, so the airports are found by city name and the times by order. */
export function parseMelon(text: string): ReadItinerary | null {
  if (!/Flights?\s+Number\s+\d+/i.test(text) || !/^\s*Flight\s+\d+\s*$/im.test(text)) return null;
  const passenger = text.match(/^\s*Name:\s*([A-Z][^\n]{2,60}?)\s*$/m)?.[1]
    ?? text.match(/^\s*([A-Z][\w'\- ]{2,60}?)['’]s\s+Itinerary\s*$/m)?.[1]
    ?? text.match(/Here['’]s\s+([A-Z][\w'\- ]{2,60}?)['’]s\s+travel itinerary/i)?.[1] ?? null;
  const reference = text.match(/Melon\s+Confirmation:\s*([A-Z0-9]{5,8})\b/i)?.[1] ?? text.match(/Airline\s+Confirmation:\s*([A-Z0-9]{5,8})\b/i)?.[1] ?? null;
  const blocks = text.split(/^\s*Flight\s+\d+\s*$/im).slice(1);
  const legs: Leg[] = [];
  for (const b of blocks) {
    const route = b.match(/^\s*(.+?)\s+to\s+(.+?)\s*$/m);
    const num = b.match(/([A-Za-z][A-Za-z .&'\-]+?)\s*-\s*Flights?\s+Number\s+(\d{1,4})/i);
    // "Vancouver (YVR -": the city each airport code belongs to.
    const city = new Map<string, string>();
    for (const m of b.matchAll(/([A-Za-z][A-Za-z .'\-]*?)\s*\(([A-Z]{3})\s*-/g)) city.set(m[1].trim().toLowerCase(), m[2]);
    const code = (name: string | undefined) => {
      if (!name) return '';
      const n = name.trim().toLowerCase();
      return city.get(n) ?? [...city].find(([c]) => c.startsWith(n) || n.startsWith(c))?.[1] ?? (/^[A-Z]{3}$/.test(name.trim()) ? name.trim() : '');
    };
    const at = [...new Set([...b.matchAll(WEEKDAY_DATE)].map((m) => {
      const h = (Number(m[4]) % 12) + (m[6].toLowerCase() === 'p' ? 12 : 0);
      return `${m[3]}-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}T${String(h).padStart(2, '0')}:${m[5]}`;
    }))].sort();
    if (!num || !at.length) continue;
    const airline = AIRLINES[num[1].trim().toLowerCase()] ?? num[1].trim().toUpperCase().slice(0, 2);
    legs.push({ flight: `${airline} ${num[2]}`, from: code(route?.[1]), to: code(route?.[2]), date: at[0].slice(0, 10), departs: at[0].slice(11), arrives: at.length > 1 ? at.at(-1)!.slice(11) : null });
  }
  return legs.length ? { passenger, reference, legs, text } : null;
}

/** The travel agency's own itinerary (Corporate Traveller's "Trip to ..." PDF): "GORLA/RAKESH", "RESERVATION CODE
 *  ABC123", then each flight as "DEPARTURE: SATURDAY 19 DEC / AIR CANADA YWG YVR Aircraft: / AC 293 ... / Departing At:
 *  Arriving At: ... 6:40am 8:00am". The year is the one in the heading ("19 DEC 2026"). "OTHER:" parts aren't flights. */
export function parseTrip(text: string, on: string): ReadItinerary | null {
  if (!/^\s*DEPARTURE:\s*[A-Z]+DAY\s+\d{1,2}\s+[A-Z]{3}\b/m.test(text) || !/Departing\s+At:/i.test(text)) return null;
  const head = text.match(/\b(\d{1,2})\s+([A-Z]{3})\s+(\d{4})\b/);
  const year0 = head ? Number(head[3]) : Number(on.slice(0, 4));
  const month0 = head ? MONTHS.indexOf(head[2].toLowerCase()) : Number(on.slice(5, 7)) - 1;
  const who = text.match(/^\s*([A-Z][A-Z'\-]+)\/([A-Z][A-Z'\- ]*?)(?:\s+(?:MR|MRS|MS|MISS|DR))?\s*$/m);
  const passenger = who ? `${who[2].trim()} ${who[1]}`.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : null;
  const reference = text.match(/RESERVATION\s+CODE\s+([A-Z0-9]{5,8})\b/)?.[1] ?? text.match(/CONFIRMATION\s+NUMBER\s+([A-Z0-9]{5,8})\b/)?.[1] ?? null;
  const legs: Leg[] = [];
  for (const part of text.split(/^\s*(?=DEPARTURE:|OTHER:)/m)) {
    const d = part.match(/^DEPARTURE:\s*[A-Z]+DAY\s+(\d{1,2})\s+([A-Z]{3})\b/);
    if (!d) continue;
    const month = MONTHS.indexOf(d[2].toLowerCase());
    if (month < 0) continue;
    const year = month < month0 ? year0 + 1 : year0;          // a trip that runs into January
    const route = part.match(/\b([A-Z]{3})\s+([A-Z]{3})\s+Aircraft:/) ?? part.match(/^[A-Z][A-Z .&'\-]+?\s+([A-Z]{3})\s+([A-Z]{3})\s*$/m);
    const num = part.match(/^\s*([A-Z0-9]{2})\s?(\d{1,4})\b/m);
    const at = part.match(/(\d{1,2}:\d{2}\s?[ap]\.?m\.?)\s+(\d{1,2}:\d{2}\s?[ap]\.?m\.?)/i);
    if (!num || !CODES.has(num[1])) continue;
    const t = at ? times(at[0]) : [];
    legs.push({ flight: `${num[1]} ${Number(num[2])}`, from: route?.[1] ?? '', to: route?.[2] ?? '', date: `${year}-${pad(month + 1)}-${pad(Number(d[1]))}`, departs: t[0]?.t ?? null, arrives: t[1]?.t ?? null });
  }
  return legs.length ? { passenger, reference, legs, text } : null;
}

export function parseItinerary(text: string, on: string): ReadItinerary {
  if (/^\s*BEGIN:VCALENDAR/.test(text)) return parseCalendar(text);
  const melon = parseMelon(text) ?? parseTrip(text, on);
  if (melon) return melon;
  const ref = text.match(/(?:booking\s*(?:reference|ref|code|number)|record\s*locator|reservation\s*(?:code|number)|confirmation\s*(?:code|number|#)?|airline\s*(?:reference|locator)|\bPNR)\s*(?:no\.?|#)?\s*[:\-]?\s*([A-Z0-9]{6})\b/i);
  // "OKAFOR/SAM MR" or "Passenger: Sam Okafor" or "Traveller Name: Sam Okafor".
  let passenger: string | null = null;
  const slash = text.match(/\b([A-Z][A-Z'\-]+)\/([A-Z][A-Z'\- ]*?)(?:\s+(?:MR|MRS|MS|MISS|DR|MSTR))?\b(?=\s|$)/);
  const named = text.match(/(?:[Pp]assenger|PASSENGER|[Tt]ravell?er|TRAVELL?ER|[Nn]ame|NAME)\s*(?:[Nn]ame|NAME)?\s*[:\-]\s*([A-Z][A-Za-z'\-]+(?:[ ,]+[A-Z][A-Za-z'\-]+){1,3})/);
  if (named) passenger = named[1].replace(/\s+/g, ' ').trim();
  else if (slash) passenger = `${slash[2].trim()} ${slash[1]}`.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  if (passenger && /,/.test(passenger)) { const [last, first] = passenger.split(/\s*,\s*/); passenger = `${first} ${last}`; }

  // Each flight: an airline code or name and a number. Its details are the text up to the next flight.
  const names = Object.keys(AIRLINES).sort((a, b) => b.length - a.length).map((n) => n.replace(/ /g, '\\s+')).join('|');
  const flightRe = new RegExp(`\\b(?:([A-Z0-9]{2})\\s?-?\\s?(\\d{1,4})|(${names})\\s*(?:flight\\s*)?#?\\s*(\\d{1,4}))\\b`, 'gi');
  const found: { at: number; end: number; flight: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = flightRe.exec(text))) {
    const code = m[1] ? m[1].toUpperCase() : AIRLINES[m[3].toLowerCase().replace(/\s+/g, ' ')];
    if (m[1] && (!CODES.has(code) || m[1] !== m[1].toUpperCase())) continue;
    const flight = `${code} ${Number(m[2] ?? m[4])}`;
    if (found.length && found[found.length - 1].flight === flight && m.index - found[found.length - 1].at < 200) continue; // named twice in one block
    found.push({ at: m.index, end: m.index + m[0].length, flight });
  }
  const legs: Leg[] = [];
  let lastDate: string | null = null;
  for (let i = 0; i < found.length; i++) {
    // The details sit after the flight number, and on some itineraries just before it (the date heading the block).
    const before = text.slice(Math.max(i ? found[i - 1].end : 0, found[i].at - 120), found[i].at);
    const after = text.slice(found[i].end, i + 1 < found.length ? found[i + 1].at : found[i].end + 600);
    const block = `${before}\n${after}`;
    // Airports: in brackets after the flight number ("Toronto (YYZ)"), else bare codes.
    const parenAfter = [...after.matchAll(/\(([A-Z]{3})\)/g)].map((x) => x[1]);
    const paren = parenAfter.length >= 2 ? parenAfter : [...block.matchAll(/\(([A-Z]{3})\)/g)].map((x) => x[1]).slice(-2);
    const bare = [...after.matchAll(/\b(Y[A-Z]{2}|[A-Z]{3})\b/g)].map((x) => x[1]).filter((c) => /^(Y[A-Z]{2})$/.test(c) || ['SEA', 'MSP', 'DEN', 'ORD', 'LAX', 'PHX', 'LAS', 'MCO', 'JFK'].includes(c));
    const ap = paren.length >= 2 ? paren : bare;
    // The date: one written after the flight number but before its times, else the last one before it (a heading
    // over the flight), else the first after it, else the flight before's.
    const ts = times(after);
    const da = dates(after, on); const db = dates(before, on);
    const firstTime = ts[0]?.at ?? Infinity;
    const date: string | null = da.find((x) => x.at < firstTime)?.d ?? db[db.length - 1]?.d ?? da[0]?.d ?? lastDate;
    if (!date || ap.length < 2) continue;
    lastDate = date;
    legs.push({ flight: found[i].flight, from: ap[0], to: ap[1], date, departs: ts[0]?.t ?? null, arrives: ts[1]?.t ?? null });
  }
  legs.sort((a, b) => (a.date + (a.departs ?? '')).localeCompare(b.date + (b.departs ?? '')));
  return { passenger, reference: ref ? ref[1].toUpperCase() : null, legs, text };
}

/** Which person and which rotations the flights are for. */
export function proposeBookings(db: DB, it: ReadItinerary, personId?: number | null): Proposal[] {
  const s = getRotationSettings(db);
  const people = loadPeople(db);
  let person = personId ? people.find((p) => p.id === personId) ?? null : null;
  if (!person && it.passenger) {
    const k = nameKey(it.passenger);
    const words = k.split(' ');
    // The office's own travellers first, so "Hunter" finds the medevac captain before anyone else called Hunter.
    const only = (f: (w: string[]) => boolean) => {
      for (const pool of [people.filter((p) => p.booksFlights), people]) {
        const hits = pool.filter((p) => f(nameKey(p.name).split(' ')));
        if (hits.length === 1) return hits[0];
        if (hits.length > 1) return null;
      }
      return null;
    };
    person = people.find((p) => nameKey(p.name) === k)
      ?? (words.length === 1
        ? only((w) => w[0] === words[0] || w[w.length - 1] === words[0])
        : only((w) => w[0] === words[0] && w[w.length - 1] === words[words.length - 1]) ?? only((w) => w[w.length - 1] === words[words.length - 1] && w[0][0] === words[0][0]));
  }
  // Split the trip into journeys: one ends when it reaches the meeting airport (a flight in), and one starts when it
  // leaves from there (a flight home). A round trip from home, or one from Winnipeg, both come out right.
  const journeys: Leg[][] = [];
  for (const l of it.legs) {
    const cur = journeys[journeys.length - 1];
    const prev = cur?.[cur.length - 1];
    // A connection is the same or the next day; a later flight starts a new journey.
    if (!prev || l.from === s.airport || prev.to === s.airport || l.date > addDays(prev.date, 1)) journeys.push([l]); else cur.push(l);
  }
  const rots = person ? loadRotations(db, s).rotations.filter((r) => r.personId === person!.id) : [];
  const out: Proposal[] = [];
  for (const legs of journeys) {
    const kind: 'in' | 'home' = legs[legs.length - 1].to === s.airport ? 'in' : 'home';
    let r;
    if (kind === 'in') {
      const lands = legs[legs.length - 1].date;
      r = rots.filter((x) => x.start > lands && x.start <= addDays(lands, 4)).sort((a, b) => a.start.localeCompare(b.start))[0];
    } else {
      const leaves = legs[0].date;
      r = rots.filter((x) => x.end < leaves && x.end >= addDays(leaves, -4)).sort((a, b) => b.end.localeCompare(a.end))[0];
    }
    out.push({ personId: person?.id ?? null, name: person?.name ?? it.passenger, kind, day: r ? (kind === 'in' ? r.start : r.end) : null,
      rotation: r ? { start: r.start, end: r.end, codes: r.codes } : null, legs, confirmation: it.reference,
      why: !person ? 'Pick who this is for.' : r ? '' : kind === 'in' ? `No rotation of ${person.name}'s starts in the 4 days after this lands.` : `No rotation of ${person.name}'s ends in the 4 days before this leaves.` });
  }
  return out;
}
