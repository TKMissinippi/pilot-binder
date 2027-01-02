// Reading a travel agency's itinerary (a PDF, or the text of its email) into flights for Rotations: who travels, the
// booking reference, and each flight with its airports, date and times. Then which rotation each part belongs to: the
// flights into the meeting airport are the flight in for the rotation that starts next, the flights out of it are the
// flight home for the rotation that ended just before. Nothing is saved here: the office checks it first.
import type { DB } from '../db/db.js';
import type { DocText } from './doctext.js';
import { offthread } from './offthread.js';
import { addDays, daysIn, getRotationSettings, loadPeople, loadRotations, nameKey, type Leg } from './rotations.js';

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

/** The most text an itinerary is read from: what the page takes when one is pasted. */
export const MAX_TEXT = 200_000;

/** Styles and scripts, with what is in them. Walked once from start to end: an email made to be slow can't hold the
 *  server up (nor can the patterns below: none looks past the next "<"). */
function withoutCode(raw: string) {
  const open = /<(style|script)\b/gi;
  const ends: Record<string, number> = {};
  let out = ''; let at = 0; let m: RegExpExecArray | null;
  while ((m = open.exec(raw))) {
    const tag = m[1].toLowerCase();
    if (ends[tag] === -1) continue; // never closed: nothing further on closes it either
    const close = new RegExp(`</${tag}>`, 'gi'); close.lastIndex = open.lastIndex;
    const end = close.exec(raw);
    ends[tag] = end ? end.index : -1;
    if (!end) continue;
    out += `${raw.slice(at, m.index)} `;
    at = open.lastIndex = close.lastIndex;
  }
  return out + raw.slice(at);
}

/** An email's text: tags, styles and entities taken out. */
export function emailText(raw: string) {
  return withoutCode(raw).replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^<>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/=\r?\n/g, '')
    .split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

/** The text of an itinerary: a PDF (its text, or OCR when it is a scan), a photo or screenshot (OCR), a calendar file,
 *  or an email. PDFs and pictures are read in the background worker, so nobody else waits for them. */
export async function itineraryText(buf: Buffer): Promise<string> {
  if (buf.subarray(0, 5).toString() === '%PDF-') return lines(await offthread('readText', buf, 'application/pdf')).join('\n');
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG') return lines(await offthread('readText', buf, 'image/png')).join('\n');
  if (buf[0] === 0xff && buf[1] === 0xd8) return lines(await offthread('readText', buf, 'image/jpeg')).join('\n');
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
  // No year written: the first one that puts the date no more than 60 days back. So a January trip read in December is
  // next year's, and a December flight read in January is last month's.
  const guess = (m: number, d: number) => [year - 1, year].find((y) => `${y}-${pad(m)}-${pad(d)}` >= addDays(on, -60)) ?? year + 1;
  const push = (at: number, y0: number | null, m: number, d: number) => { const y = y0 ?? guess(m, d); if (m >= 1 && m <= 12 && d >= 1 && d <= daysIn(`${y}-${pad(m)}`)) out.push({ at, d: `${y}-${pad(m)}-${pad(d)}` }); };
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

// ---------- one reader for any itinerary ----------
// Agencies, airlines and Melon each lay an itinerary out their own way, and a PDF's columns often come out
// interleaved. So nothing here depends on one layout: each flight number is found, the text around it is its
// "block", and the airports, day and times are picked out of that block wherever they are. The office checks the
// result before anything is saved.

/** Airports the office is likely to see, with the city names written for them. A bare three-letter word only counts
 *  as an airport when it is one of these (so SEAT or JET aren't); one in brackets, "(YVR)" or "(YVR -", always does. */
const AIRPORTS: Record<string, string[]> = {
  YWG: ['winnipeg'], YVR: ['vancouver'], YYC: ['calgary'], YEG: ['edmonton'], YYZ: ['toronto', 'toronto pearson'], YTZ: ['billy bishop', 'toronto island'],
  YUL: ['montreal', 'montréal'], YOW: ['ottawa'], YHZ: ['halifax'], YQR: ['regina'], YXE: ['saskatoon'], YQT: ['thunder bay'], YLW: ['kelowna'],
  YYJ: ['victoria'], YXS: ['prince george'], YXX: ['abbotsford'], YQQ: ['comox'], YKA: ['kamloops'], YQM: ['moncton'], YSJ: ['saint john'],
  YFC: ['fredericton'], YYT: ["st. john's", 'st johns', "st john's"], YQB: ['quebec', 'québec'], YXU: ['london'], YHM: ['hamilton'], YKF: ['kitchener', 'waterloo'],
  YQG: ['windsor'], YAM: ['sault ste. marie', 'sault ste marie'], YSB: ['sudbury'], YTS: ['timmins'], YQX: ['gander'], YDF: ['deer lake'],
  YYG: ['charlottetown'], YZF: ['yellowknife'], YXY: ['whitehorse'], YFB: ['iqaluit'], YTH: ['thompson'], YNE: ['norway house'], YYQ: ['churchill'],
  YPA: ['prince albert'], YMM: ['fort mcmurray'], YQU: ['grande prairie'], YQL: ['lethbridge'], YXH: ['medicine hat'], YXC: ['cranbrook'],
  YCD: ['nanaimo'], YPR: ['prince rupert'], YXJ: ['fort st. john', 'fort st john'], YBR: ['brandon'], YQD: ['the pas'], YDN: ['dauphin'],
  YFO: ['flin flon'], YGX: ['gillam'], YRL: ['red lake'], YQK: ['kenora'], YXL: ['sioux lookout'], YAG: ['fort frances'], YBL: ['campbell river'],
  YPW: ['powell river'], YWL: ['williams lake'], YQZ: ['quesnel'], YYF: ['penticton'], YCG: ['castlegar'], YRT: ['rankin inlet'], YYE: ['fort nelson'],
  YVP: ['kuujjuaq'], YXT: ['terrace'], YZT: ['port hardy'], YLL: ['lloydminster'], YXD: ['edmonton city centre'], YKQ: ['waskaganish'],
  SEA: ['seattle'], MSP: ['minneapolis'], DEN: ['denver'], ORD: ["chicago o'hare", 'chicago'], LAX: ['los angeles'], PHX: ['phoenix'], LAS: ['las vegas'],
  MCO: ['orlando'], JFK: ['new york'], EWR: ['newark'], SFO: ['san francisco'], DFW: ['dallas'], ATL: ['atlanta'], HNL: ['honolulu'], CUN: ['cancun', 'cancún'],
  PVR: ['puerto vallarta'], FLL: ['fort lauderdale'], MIA: ['miami'], BOS: ['boston'], LHR: ['london heathrow', 'heathrow'],
};
const CITY = new Map<string, string>(Object.entries(AIRPORTS).flatMap(([code, names]) => names.map((n) => [n, code] as [string, string])));
const CITY_RE = new RegExp(`\\b(${[...CITY.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.'()]/g, (c) => `\\${c}`).replace(/ /g, '\\s+')).join('|')})\\b`, 'gi');

/** "Vancouver", "YVR", "Vancouver (YVR)", "Winnipeg MB" → the airport, or null. */
function airportOf(s: string): string | null {
  const t = s.trim();
  const paren = t.match(/\(([A-Z]{3})\b/);
  if (paren) return paren[1];
  if (/^[A-Z]{3}$/.test(t) && AIRPORTS[t]) return t;
  CITY_RE.lastIndex = 0;
  const c = CITY_RE.exec(t);
  return c ? CITY.get(c[1].toLowerCase().replace(/\s+/g, ' ')) ?? null : null;
}

/** The airports a block names, in order: codes in brackets or known codes ("(YVR)", "YWG YVR", "YWG-YVR"); only when
 *  there are fewer than two of those, city names. A route written out ("Vancouver to Winnipeg", "From: X To: Y")
 *  wins over the order, because a PDF's columns can come out in either order. */
function airportsIn(block: string): string[] {
  for (const line of block.split('\n')) {
    const r = line.match(/^\s*(?:from:?\s*)?(.{3,40}?)\s+(?:to:?|→|->|–|—)\s+(.{3,40}?)\s*$/i);
    if (r) { const a = airportOf(r[1]); const b = airportOf(r[2]); if (a && b && a !== b) return [a, b]; }
  }
  const from = block.match(/\b(?:From|Depart(?:ure|s|ing)?)\s*:?\s*([^\n]{3,40}?)\s*(?:\n|\bTo\b)/i); const to = block.match(/\b(?:To|Arriv(?:al|es|ing))\s*:?\s*([^\n]{3,40}?)\s*(?:\n|$)/i);
  if (from && to) { const a = airportOf(from[1]); const b = airportOf(to[1]); if (a && b && a !== b) return [a, b]; }
  const codes: { at: number; c: string }[] = [];
  for (const m of block.matchAll(/\(([A-Z]{3})\b|\b([A-Z]{3})\b/g)) { const c = m[1] ?? m[2]; if (m[1] || AIRPORTS[c]) codes.push({ at: m.index!, c }); }
  const distinct = (l: { c: string }[]) => l.map((x) => x.c).filter((c, i, all) => i === 0 || c !== all[i - 1]).filter((c, i, all) => all.indexOf(c) === i);
  const byCode = distinct(codes);
  if (byCode.length >= 2) return byCode.slice(0, 2);
  const cities: { at: number; c: string }[] = [];
  CITY_RE.lastIndex = 0;
  for (const m of block.matchAll(CITY_RE)) cities.push({ at: m.index!, c: CITY.get(m[1].toLowerCase().replace(/\s+/g, ' '))! });
  return distinct([...codes, ...cities].sort((a, b) => a.at - b.at)).slice(0, 2);
}

/** "3h 15m", "3hr(s) 20min(s)", "2 hours 47 minutes": the flight's length in minutes. */
function durationIn(block: string): number | null {
  const m = block.match(/\b(\d{1,2})\s*h(?:ou)?r?s?(?:\(s\))?\.?\s*(\d{1,2})\s*m(?:in)?/i);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/** A flight number: "AC 293", "AC293", "WS-539", "Air Canada 8571", "Air Canada - Flights Number 292", "WestJet flight #102". */
function flightsIn(text: string): { at: number; end: number; flight: string }[] {
  const names = Object.keys(AIRLINES).sort((a, b) => b.length - a.length).map((n) => n.replace(/ /g, '\\s+')).join('|');
  const re = new RegExp(`\\b(?:([A-Z0-9]{2})\\s?-?\\s?(\\d{1,4})|(${names})\\s*-?\\s*(?:(?:flights?\\s*)?(?:number|no\\.?)\\s*|flights?\\s*)?#?\\s*(\\d{1,4}))\\b`, 'gi');
  const found: { at: number; end: number; flight: string }[] = [];
  for (const m of text.matchAll(re)) {
    const code = m[1] ? m[1].toUpperCase() : AIRLINES[m[3].toLowerCase().replace(/\s+/g, ' ')];
    if (m[1] && (!CODES.has(code) || m[1] !== m[1].toUpperCase())) continue;
    const flight = `${code} ${Number(m[2] ?? m[4])}`;
    const last = found[found.length - 1];
    if (last && last.flight === flight && m.index! - last.at < 400) continue;   // named twice in one block
    found.push({ at: m.index!, end: m.index! + m[0].length, flight });
  }
  return found;
}

/** Who travels: "Name: Sam Okafor", "Passenger: OKAFOR/SAM MR", "Sam Okafor's Itinerary", or a line "OKAFOR/SAM". */
function passengerIn(text: string): string | null {
  const tidy = (raw: string) => {
    let p = raw.replace(/\s+(?:MR|MRS|MS|MISS|DR|MSTR)\.?$/i, '').replace(/\s+/g, ' ').trim();
    const slash = p.match(/^([A-Za-z'\-]+)\s*\/\s*([A-Za-z'\- ]+)$/);
    if (slash) p = `${slash[2]} ${slash[1]}`;
    else if (/,/.test(p)) { const [last, first] = p.split(/\s*,\s*/); p = `${first} ${last}`; }
    return p === p.toUpperCase() ? p.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : p;
  };
  const tries = [
    /^\s*(?:Passenger|Travell?er)(?:\s+Name)?\s*[:\-]\s*([A-Za-z][A-Za-z'\-\/ ,]{2,60}?)\s*$/im,
    /^\s*Name\s*:\s*([A-Za-z][A-Za-z'\-\/ ,]{2,60}?)\s*$/im,
    /^\s*([A-Z][\w'\- ]{2,60}?)['’]s\s+Itinerary\s*$/m,
    /Here['’]s\s+([A-Z][\w'\- ]{2,60}?)['’]s\s+(?:travel\s+)?itinerary/i,
    /(?:Passenger|Travell?er)(?:\s+Name)?\s*[:\-]\s*([A-Z][A-Za-z'\-]+(?:\s*\/\s*[A-Z][A-Za-z'\-]+|(?:[ ,]+[A-Z][A-Za-z'\-]+){1,3}))/,
    /^\s*(?:»\s*)?([A-Z][A-Z'\-]+\/[A-Z][A-Z'\- ]*?)\s*$/m,
  ];
  for (const r of tries) { const m = text.match(r); if (m) return tidy(m[1]); }
  return null;
}

/** The booking's reference: the agency's first (Melon's, the reservation code), then the airline's. */
function referenceIn(text: string): string | null {
  const tries = [
    /Melon\s+Confirmation\s*[:#]?\s*([A-Z0-9]{5,8})\b/i,
    /(?<!AIRLINE\s)RESERVATION\s+(?:CODE|NUMBER)\s*[:#]?\s*([A-Z0-9]{5,8})\b/i,
    /(?:booking\s*(?:reference|ref|code|number)|record\s*locator|trip\s*locator|\bPNR)\s*(?:no\.?|#)?\s*[:\-]?\s*([A-Z0-9]{6})\b/i,
    /(?:confirmation\s*(?:code|number|#)?|airline\s*(?:reference|locator|confirmation))\s*(?:no\.?|#)?\s*[:\-]?\s*([A-Z0-9]{6})\b/i,
  ];
  for (const r of tries) { const m = text.match(r); if (m && /[A-Z]/i.test(m[1])) return m[1].toUpperCase(); }
  return null;
}

/** A line that starts a flight's part of the page: "Flight 2", "DEPARTURE: SATURDAY 19 DEC", "Segment 3", "OTHER:". */
const MARK = /^[ \t]*(?:Flight\s+\d+\b|DEPARTURE:|OTHER:|Segment\s+\d+\b|Leg\s+\d+\b).*$/gim;

export function parseItinerary(raw: string, on: string): ReadItinerary {
  if (/^\s*BEGIN:VCALENDAR/.test(raw)) return parseCalendar(raw.slice(0, MAX_TEXT));
  // Never more than one empty line in a row: the patterns that look for a line's start would try each of them.
  const text = raw.slice(0, MAX_TEXT).replace(/\r\n?/g, '\n').replace(/^[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n');
  const passenger = passengerIn(text);
  const reference = referenceIn(text);
  const found = flightsIn(text);
  const marks = [...text.matchAll(MARK)].map((m) => m.index!);
  const legs: Leg[] = [];
  let lastDate: string | null = null;
  for (let i = 0; i < found.length; i++) {
    const prevEnd = i ? found[i - 1].end : 0;
    const nextAt = i + 1 < found.length ? found[i + 1].at : text.length;
    // Before the number: from the line that starts this flight's part when there is one, else the line above it
    // (a date heading). After it: up to the next flight's part, or the next flight number.
    const mark = marks.filter((x) => x >= prevEnd && x < found[i].at).pop();
    const lineStart = text.lastIndexOf('\n', found[i].at - 1) + 1;
    const above = text.lastIndexOf('\n', Math.max(0, lineStart - 2)) + 1;
    const start = mark ?? (prevEnd > above ? Math.max(lineStart, prevEnd) : above);
    const nextMark = marks.find((x) => x > found[i].end && x < nextAt);
    const block = text.slice(start, Math.min(nextMark ?? nextAt, found[i].end + 1500));
    const ap = airportsIn(block);
    // The day: in the flight's own part, else the last one written above it (a heading, or a day OCR misread below).
    const day: string | null = dates(block, on)[0]?.d ?? dates(text.slice(0, start), on).pop()?.d ?? lastDate;
    if (!day || ap.length < 2) continue;
    lastDate = day;
    // Times: each one once, in order. Two of them are when it leaves and lands; when the page gives the flight's
    // length, the order that fits it best (time zones allowed for) says which is which.
    let ts = times(block).map((x) => x.t).filter((t, j, all) => all.indexOf(t) === j);
    // Only one time read (OCR can garble one): the line just above may have the other ("Sat, Dec 5 9:20am" heading).
    if (ts.length === 1) { const up = text.slice(text.lastIndexOf('\n', Math.max(0, start - 2)) + 1, start); ts = [...times(up).map((x) => x.t).filter((t) => t !== ts[0]), ...ts]; }
    let [dep, arr] = [ts[0] ?? null, ts[1] ?? null];
    const dur = durationIn(block);
    if (dep && arr && dur != null) {
      const off = (a: string, b: string) => Math.abs(((minutes(b) - minutes(a) + 1440) % 1440) - dur);
      if (off(arr, dep) < off(dep, arr)) [dep, arr] = [arr, dep];
    }
    legs.push({ flight: found[i].flight, from: ap[0], to: ap[1], date: day, departs: dep, arrives: arr });
  }
  legs.sort((a, b) => (a.date + (a.departs ?? '')).localeCompare(b.date + (b.departs ?? '')));
  return { passenger, reference, legs, text };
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
