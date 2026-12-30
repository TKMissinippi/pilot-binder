// A Skyline training report as a PDF (printed and scanned, not yet OCR'd, or saved straight to PDF), read into the
// same rows as the Excel export (lib/trainingExport.ts) for the "Training to plan" report. Two Skyline reports are
// understood:
//   - the Pilot Training Report: Department | Pilot Name | Test Date | Next Test | Licence Description, a row each;
//   - the Crew License Report by Pilot: one pilot at a time ("Pilot: Salohub, Dmytro" at the top of each page), with
//     Status | Licence Name | Completed On | Next Due | Comments | Category. Its Status (Ok, Pending, ...) is kept.
// The words and where they sit come from lib/doctext.ts (the PDF's own text, or OCR of the scanned page). Rows are
// found by lining words up, and columns by where the report's own column headings are. Nothing is kept.
import type { DocText, Word } from './doctext.js';
import { courseName, personName, type ExportRow } from './trainingExport.js';

type Col = { key: string; x: number };
interface Layout { kind: 'training' | 'crew'; cols: Col[] }

/** The two reports' column headings, each as the words it is printed with. */
const HEADINGS: Record<Layout['kind'], { key: string; words: RegExp[] }[]> = {
  training: [
    { key: 'department', words: [/^department$/i] },
    { key: 'pilot', words: [/^pilot$/i, /^name$/i] },
    { key: 'done', words: [/^test$/i, /^date$/i] },
    { key: 'next', words: [/^next$/i, /^test$/i] },
    { key: 'item', words: [/^licen[cs]e$/i, /^description$/i] },
  ],
  crew: [
    { key: 'status', words: [/^status$/i] },
    { key: 'item', words: [/^licen[cs]e$/i, /^name$/i] },
    { key: 'done', words: [/^completed$/i, /^on$/i] },
    { key: 'next', words: [/^next$/i, /^due$/i] },
    { key: 'comments', words: [/^comments?$/i] },
    { key: 'category', words: [/^category$/i] },
  ],
};

/** The page's words in lines, top to bottom, each line left to right. A word joins the line whose last word sits at
 *  about its height, so a page scanned a little crooked still reads one row as one line. */
export function linesOf(words: Word[]): Word[][] {
  const ws = words.filter((w) => w.t.trim()).sort((a, b) => a.x - b.x);
  const lines: Word[][] = [];
  for (const w of ws) {
    const mid = w.y + w.h / 2;
    let best: Word[] | null = null, gap = Infinity;
    for (const l of lines) {
      const last = l[l.length - 1];
      const d = Math.abs(last.y + last.h / 2 - mid);
      if (d < Math.max(2, 0.55 * Math.min(last.h, w.h)) && d < gap && last.x + last.w <= w.x + w.h) { best = l; gap = d; }
    }
    if (best) best.push(w); else lines.push([w]);
  }
  const midOf = (l: Word[]) => l.reduce((s, w) => s + w.y + w.h / 2, 0) / l.length;
  return lines.sort((a, b) => midOf(b) - midOf(a));
}

/** The report's column headings on this line, or null when it isn't the heading line of a known report. */
function layoutOf(line: Word[]): Layout | null {
  for (const kind of ['crew', 'training'] as const) {
    const cols: Col[] = [];
    for (const h of HEADINGS[kind]) {
      const at = line.findIndex((w, i) => h.words.every((re, k) => re.test(clean(line[i + k]?.t ?? ''))));
      if (at >= 0) cols.push({ key: h.key, x: line[at].x });
    }
    // Enough headings to be sure (OCR may miss one), with the item and the next date among them.
    const keys = new Set(cols.map((c) => c.key));
    if (cols.length >= HEADINGS[kind].length - 1 && keys.has('item') && keys.has('next')) return { kind, cols: cols.sort((a, b) => a.x - b.x) };
  }
  return null;
}

const clean = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** A date as printed by Skyline (month/day/year), read forgivingly (OCR's O for 0, l or I for 1), to YYYY-MM-DD. */
export function dateOfWord(t: string): string | null {
  const s = t.trim().replace(/[.,;:]+$/, '');
  if (!/^[\dOoIl|]{1,2}[/\-.][\dOoIl|]{1,2}[/\-.][\dOoIl|]{2,4}$/.test(s)) return null;
  const [m, d, y] = s.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1').split(/[/\-.]/).map(Number);
  const year = y < 100 ? 2000 + y : y;
  if (m < 1 || m > 12 || d < 1 || d > 31 || year < 1950 || year > 2100) return null;
  const iso = `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) === iso ? iso : null;
}

/** Where one column ends and the next begins: halfway between their headings (the headings sit at the left of each
 *  column, the dates under them a little to the right, and a page can lie a little to one side of the last one). */
function edges(cols: Col[]) {
  const x = (k: string) => cols.find((c) => c.key === k)?.x;
  const mid = (a: string, b: string, or: number) => { const p = x(a), q = x(b); return p != null && q != null ? (p + q) / 2 : or; };
  return { mid, x };
}

/** "Pilot: Salohub, Dmytro" at the top of a Crew License Report page: the name, or null. */
function pilotLine(line: Word[]): string | null {
  const at = line.findIndex((w) => /^pilot[:;.]?$/i.test(w.t) || /^pilot[:;.]\S/i.test(w.t));
  if (at < 0 || (at > 0 && line.slice(0, at).some((w) => /\p{L}/u.test(w.t)))) return null;
  const first = line[at].t.replace(/^pilot[:;.]?/i, '');
  if (!/[:;.]/.test(line[at].t) && !/^[:;.]/.test(line[at + 1]?.t ?? '')) return null; // "Pilot Name" is a heading, not a pilot
  const name = [first, ...line.slice(at + 1).map((w) => w.t)].join(' ').replace(/^[:;.]\s*/, '').replace(/[^\p{L}\s,.'-]/gu, ' ');
  return personName(name) || null;
}

/** The Crew License Report prints the pilot again at the top of their next page, and OCR may read it a little
 *  differently ("Van Chen" for "Ivan Chen", "Biel Garriga" for "Biel Moline Garriga"). The same surname with one first
 *  name inside the other is the same pilot. */
export function samePilot(a: string, b: string): boolean {
  const parts = (n: string) => n.toLowerCase().split(' ');
  const x = parts(a), y = parts(b);
  if (!a || !b || x[x.length - 1] !== y[y.length - 1]) return false;
  const fa = x.slice(0, -1).join(' '), fb = y.slice(0, -1).join(' ');
  return fa.includes(fb) || fb.includes(fa);
}

/** A status as Skyline prints it: a word or two (Ok, Pending, Remind, Urgent, Expired...). */
const STATUS = /^\p{L}{2,12}( \p{L}{2,12})?$/u;
/** The statuses a row may have without any date (a Pending course); without a date, any other words are a heading. */
const UNDATED = /^(ok|pending|expired|overdue|due|missing|urgent|critical|remind|incomplete)$/i;

/** The rows of a Skyline report read from a PDF's text; throws a plain sentence when it isn't one. */
export function rowsFromText(t: DocText): ExportRow[] {
  const out: ExportRow[] = [];
  let layout: Layout | null = null;
  let pilot = '';
  let last: { row: ExportRow; y: number } | null = null;
  let anyText = false;
  for (const page of t.pages) {
    last = null;
    if (page.words.length) anyText = true;
    // Past the column headings (and, on the Crew License Report, the pilot's name). A later page may not print the
    // headings again (the Crew License Report doesn't): its rows are read with the last page's columns.
    let below = !!layout && layout.kind === 'training';
    for (const line of linesOf(page.words)) {
      const head = layoutOf(line);
      if (head) { layout = head; below = true; last = null; continue; }
      const p = pilotLine(line);
      if (p) {
        // The same pilot read again: the fuller reading of the name is kept, for their rows so far too.
        if (samePilot(pilot, p)) { if (p.length > pilot.length) { for (const r of out) if (r.pilot === pilot) r.pilot = p; pilot = p; } } else pilot = p;
        below = !!layout; last = null; continue;
      }
      if (!layout || !below || /^(date\s*)?print(ed)?/i.test(line[0].t)) continue;
      const { mid } = edges(layout.cols);
      const y = line[0].y, h = Math.max(...line.map((w) => w.h));
      const dated = line.map((w) => ({ w, d: dateOfWord(w.t) }));
      const dates = dated.filter((x) => x.d);
      // Dates go by where they sit: under Test Date / Completed On, or under Next Test / Next Due.
      const split = mid('done', 'next', Infinity), stop = mid('next', layout.kind === 'crew' ? 'comments' : 'item', Infinity);
      const done = dates.find((x) => x.w.x < split)?.d ?? null;
      const next = dates.find((x) => x.w.x >= split && x.w.x < stop)?.d ?? null;
      const firstDate = dates.length ? dates[0].w.x : Infinity;
      const text = (from: number, to: number) => dated.filter((x) => !x.d && x.w.x >= from && x.w.x < to).map((x) => x.w.t).join(' ').replace(/[|_~]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (layout.kind === 'training') {
        const who = personName(text(mid('department', 'pilot', -Infinity), Math.min(firstDate, mid('pilot', 'done', Infinity))).replace(/[^\p{L}\s,.'-]/gu, ' '));
        if (who && /\p{L}{2}/u.test(who)) pilot = who;
        const item = courseName(text(Math.max(stop === Infinity ? -Infinity : stop, dates.length ? dates[dates.length - 1].w.x + 1 : -Infinity), Infinity).replace(/\s+-\s*$/, ''));
        // A line with nothing but more of the description, just under a row: the description ran onto two lines.
        if (!dates.length && !who && item && last && last.y - y < 2.2 * h) { last.row.item = courseName(`${last.row.item} ${item}`); last.y = y; continue; }
        if (!item || !pilot || (!next && !done)) continue;
        const row: ExportRow = { pilot, item, next };
        out.push(row); last = { row, y };
      } else {
        if (!pilot) continue;
        const cut = mid('status', 'item', -Infinity);
        const status = clean(text(-Infinity, cut));
        const isStatus = STATUS.test(status);
        const item = courseName(text(cut, Math.min(firstDate, stop)).replace(/\s+-\s*$/, ''));
        if (!dates.length && !UNDATED.test(status)) {
          // More of the licence name, just under its row: the name ran onto two lines.
          if (item && last && last.y - y < 2.2 * h && !status) { last.row.item = courseName(`${last.row.item} ${item}`); last.y = y; }
          continue;
        }
        if (!item || !/\p{L}{2}/u.test(item)) continue;
        const row: ExportRow = { pilot, item, next, status: isStatus ? status.charAt(0).toUpperCase() + status.slice(1).toLowerCase() : undefined };
        out.push(row); last = { row, y };
      }
    }
  }
  if (!layout) {
    throw new Error(anyText
      ? "This PDF isn't a supported training report. Only Skyline's Pilot Training Report and Crew License Report by Pilot can be used."
      : 'No writing could be read in this PDF. Scan it again, straight and at 300 dpi, and try once more.');
  }
  if (!out.length) throw new Error('No training could be read from this report. Scan it again, straight and at 300 dpi, and try once more.');
  return out;
}
