// Suggestions read from a document's text (phase 2 of the OCR plan): what kind of document it looks like, and
// the expiry and issue dates printed on it, each with the line of text it came from. Suggestions are shown to
// a person to confirm; nothing here files, approves or changes a record.
import type { DocText } from './doctext.js';
import { wordsOf } from './doctext.js';

export interface DateHit { date: string; line: string }
/** sure: the name is printed on the document as a heading would be (two or more words in a row, or a one-word name
 *  on one of the first lines of the page). A one-word name found anywhere ("Signature" on any form) is only a hint. */
export interface ItemHit { id: number; name: string; matched: string[]; sure: boolean; /** An item the pilot no longer needs (kept on file). */ noLongerRequired?: boolean }
export interface Suggestions { item: ItemHit | null; expiry: DateHit | null; issued: DateHit | null; lines: number }

// English and French, as on Canadian documents.
const EXPIRY = /\b(expir\w*|exp|valid\s+(until|to|till|thru|through)|due\s+(date|by|on)|renewal\s+date|date\s+d.?expiration|valide\s+jusqu|échéance|echeance)\b/i;
const ISSUED = /\b(issued?|date\s+of\s+issue|issue\s+date|examin\w*|exam|completed?|completion|date\s+of\s+(training|check|flight|course|test)|conducted|passed|valid\s+from|effective|délivr\w*|delivr\w*|date\s+d.?examen|date\s+de\s+délivrance)\b/i;
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, janv: 1, janvier: 1, feb: 2, february: 2, fev: 2, fevr: 2, fevrier: 2, mar: 3, march: 3, mars: 3, apr: 4, april: 4, avr: 4, avril: 4,
  may: 5, mai: 5, jun: 6, june: 6, juin: 6, jul: 7, july: 7, juil: 7, juillet: 7, aug: 8, august: 8, aou: 8, aout: 8, sep: 9, sept: 9, september: 9, septembre: 9,
  oct: 10, october: 10, octobre: 10, nov: 11, november: 11, novembre: 11, dec: 12, december: 12, decembre: 12,
};
const MON = '([A-Za-zÀ-ÿ]{3,9})\\.?';
// Canadian passports print the month in both languages: "14 MAR /MARS 2034", "03 AUG /AOÛT 2030".
const MON2 = '(?:\\s*/\\s*[A-Za-zÀ-ÿ]{3,9}\\.?)?';
// "14th March 2026", "March 14th, 2026", "the 14th day of March, 2026", "1er mars 2026".
const ORD = '(?:st|nd|rd|th|er)?';
const PATTERNS: { re: RegExp; parts: (m: RegExpExecArray) => [number, number, number] | null }[] = [
  { re: /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, parts: (m) => [+m[1], +m[2], +m[3]] },
  { re: new RegExp(`\\b(\\d{1,2})${ORD}(?:\\s+day\\s+of)?[\\s\\-/.]*${MON}${MON2}[\\s\\-/.,]*(\\d{4})\\b`, 'gi'), parts: (m) => month(m[2]) ? [+m[3], month(m[2])!, +m[1]] : null },
  { re: new RegExp(`\\b${MON}\\s+(\\d{1,2})${ORD},?\\s+(\\d{4})\\b`, 'gi'), parts: (m) => month(m[1]) ? [+m[3], month(m[1])!, +m[2]] : null },
  // 31/03/2027 or 03/31/2027: only when the day is over 12, so it can't be read the wrong way round.
  { re: /\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/g, parts: (m) => (+m[1] > 12 && +m[2] <= 12 ? [+m[3], +m[2], +m[1]] : +m[2] > 12 && +m[1] <= 12 ? [+m[3], +m[1], +m[2]] : null) },
];
function month(s: string) { return MONTHS[s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()]; }
function iso(y: number, m: number, d: number) {
  if (y < 1950 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
}
/** Every unambiguous calendar date in a line of text. */
export function datesIn(line: string): string[] {
  const out: { at: number; d: string }[] = [];
  const taken: [number, number][] = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    for (let m; (m = p.re.exec(line)); ) {
      if (taken.some(([a, b]) => m!.index < b && m!.index + m![0].length > a)) continue;
      const parts = p.parts(m);
      const d = parts && iso(...parts);
      if (d) { out.push({ at: m.index, d }); taken.push([m.index, m.index + m[0].length]); }
    }
  }
  return out.sort((a, b) => a.at - b.at).map((x) => x.d);
}

/** The document's words put back into lines, top to bottom, page by page. */
export function linesOf(t: DocText): string[] {
  const lines: string[] = [];
  for (const p of t.pages) {
    const ws = [...p.words].sort((a, b) => b.y - a.y || a.x - b.x);
    let cur: typeof ws = [];
    const flush = () => { if (cur.length) lines.push(cur.sort((a, b) => a.x - b.x).map((w) => w.t).join(' ')); cur = []; };
    for (const w of ws) {
      const ref = cur[0];
      if (ref && Math.abs(ref.y - w.y) > Math.max(ref.h, w.h) * 0.6) flush();
      cur.push(w);
    }
    flush();
  }
  return lines;
}

/** Picks dates by the words next to them: "Date of expiry 2027-03-31", or a label on the line just above. */
function datesByLabel(lines: string[]) {
  const expiry: DateHit[] = [], issued: DateHit[] = [];
  lines.forEach((line, i) => {
    const ds = datesIn(line);
    if (!ds.length) return;
    const label = EXPIRY.test(line) || ISSUED.test(line) ? line : (i > 0 && !datesIn(lines[i - 1]).length ? lines[i - 1] : '');
    const shown = label === line ? line : `${label} / ${line}`;
    // "Issued 2026-03-14  Expires 2027-03-31" on one line: the date after the expiry word is the expiry.
    if (EXPIRY.test(label) && ISSUED.test(label) && ds.length >= 2) {
      const e = label.search(EXPIRY), s = label.search(ISSUED);
      (e > s ? issued : expiry).push({ date: ds[0], line: shown });
      (e > s ? expiry : issued).push({ date: ds[ds.length - 1], line: shown });
    } else if (EXPIRY.test(label)) ds.forEach((d) => expiry.push({ date: d, line: shown }));
    else if (ISSUED.test(label)) ds.forEach((d) => issued.push({ date: d, line: shown }));
  });
  return { expiry, issued };
}

/** A one-word name counts as the document's title only on one of the first lines of its first page. */
const TOP_LINES = 3;
const STOP = new Set(['and', 'the', 'of', 'for', 'or', 'to', 'in', 'on', 'a', 'an', 'de', 'du', 'des', 'la', 'le', 'et']);
/** Whether the words appear one after another in the text (stop words between them allowed). */
function asPhrase(seq: string[], words: string[]) {
  if (words.length < 2) return false;
  outer: for (let i = 0; i < seq.length; i++) {
    let j = i;
    for (const w of words) {
      while (j < seq.length && STOP.has(seq[j]) && seq[j] !== w) j++;
      if (seq[j] !== w) continue outer;
      j++;
    }
    return true;
  }
  return false;
}

/** The training item whose name the document matches best: every word of a short name, or most of a long one.
 *  A name printed as a phrase ("MEDICAL CERTIFICATE") beats the same words scattered over the page ("pilot" in
 *  one sentence and "licence" in another). */
export function bestItem(t: DocText, items: { id: number; name: string }[]): ItemHit | null {
  const seq = wordsOf(t.pages.map((p) => p.words.map((w) => w.t).join(' ')).join(' '));
  const have = new Set(seq);
  const top = new Set(wordsOf(linesOf({ pages: t.pages.slice(0, 1), confidence: null }).slice(0, TOP_LINES).join(' ')));
  let best: ItemHit | null = null, bestScore = 0, tie = false;
  for (const it of items) {
    const need = [...new Set(wordsOf(it.name).filter((w) => !STOP.has(w)))];
    if (!need.length) continue;
    const matched = need.filter((w) => have.has(w));
    const share = matched.length / need.length;
    if (share < (need.length <= 2 ? 1 : 0.75)) continue;
    const score = share * 10 + matched.length + (share === 1 && asPhrase(seq, need) ? 5 : 0);
    const phrase = share === 1 && asPhrase(seq, need);
    const sure = phrase || (need.length === 1 && top.has(need[0]));
    if (score > bestScore) { best = { id: it.id, name: it.name, matched, sure }; bestScore = score; tie = false; }
    else if (score === bestScore) tie = true;
  }
  return tie ? null : best;
}

/** The pilot whose full name is printed on the document, when exactly one does: every part of the name (at least two,
 *  so a first name alone never counts), in any order ("NAKAMURA, Casey" on a licence matches Casey Nakamura). */
export function bestPilot(t: DocText, pilots: { id: number; name: string }[]): { id: number; name: string } | null {
  const have = new Set(wordsOf(t.pages.map((p) => p.words.map((w) => w.t).join(' ')).join(' ')));
  let best: { id: number; name: string } | null = null, bestN = 0, tie = false;
  for (const p of pilots) {
    const need = [...new Set(wordsOf(p.name))];
    if (need.length < 2 || !need.every((w) => have.has(w))) continue;
    if (need.length > bestN) { best = { id: p.id, name: p.name }; bestN = need.length; tie = false; }
    else if (need.length === bestN) tie = true;
  }
  return tie ? null : best;
}

/** Everything suggested for one document. */
export function suggest(t: DocText, items: { id: number; name: string }[], today: string): Suggestions {
  const lines = linesOf(t);
  const { expiry, issued } = datesByLabel(lines);
  // The latest expiry printed (a renewal stamp beats the old one); the latest issue date that isn't in the future.
  const ex = expiry.sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
  const is = issued.filter((d) => d.date <= today).sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
  return { item: bestItem(t, items), expiry: ex, issued: is, lines: lines.length };
}
