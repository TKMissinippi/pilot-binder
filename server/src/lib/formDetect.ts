// Finding the answer boxes on a blank form that has no fillable fields (form wizard, phase 9).
//
// A form made on a computer and saved flat, or printed and scanned, still shows where the answers go: lines to
// write on ("Name: ________"), boxes and table cells left empty, small squares to tick. This reads those from the
// page and suggests a field for each, named after the words beside it, for the admin to keep, fix or drop.
//
// - Vector pages: the lines and boxes the page draws (pdf.js operator list), and its own words for the labels.
// - Scanned pages: the scan is turned black and white and searched for long straight runs of dark pixels (lines,
//   box edges) and small squares; the labels come from the words read by OCR (lib/doctext.ts).
// - Underscores typed as text ("Date: ________") and tick-box characters (☐) count as well.
//
// Nothing is saved here: the suggestions go back to the editor, and only those the admin keeps become fields
// (drawn boxes, printed into on the original page when the form is filled; see lib/formPdf.ts).
import { eachPdfPage, ocrImages, apply, type Word, type Line, type PageImage } from './doctext.js';
import { guessBind, keyOf, signerOf } from './formPdf.js';
import type { FieldDef } from './forms.js';

export interface Box { x: number; y: number; w: number; h: number }
export interface Found extends Box { kind: 'line' | 'box' | 'tick'; label?: string; why?: string; room?: number }   // room: free height above a line
export interface Suggestion extends FieldDef { place: NonNullable<FieldDef['place']>; why: string }


// ---------- Lines from drawn vector graphics or from a scan ----------
interface HL { y: number; x0: number; x1: number }   // horizontal line
interface VL { x: number; y0: number; y1: number }   // vertical line

/** Straight, level and upright lines only (a slight slant from a scan is allowed), merged where they touch. */
export function levelLines(lines: Line[], tol = 1): { h: HL[]; v: VL[] } {
  const h: HL[] = [], v: VL[] = [];
  for (const l of lines) {
    const dx = Math.abs(l.x1 - l.x0), dy = Math.abs(l.y1 - l.y0);
    if (dx >= 3 && dy <= Math.max(tol, dx * 0.02)) h.push({ y: (l.y0 + l.y1) / 2, x0: Math.min(l.x0, l.x1), x1: Math.max(l.x0, l.x1) });
    else if (dy >= 3 && dx <= Math.max(tol, dy * 0.02)) v.push({ x: (l.x0 + l.x1) / 2, y0: Math.min(l.y0, l.y1), y1: Math.max(l.y0, l.y1) });
  }
  return { h: mergeH(h, tol + 0.5), v: mergeV(v, tol + 0.5) };
}
function mergeH(h: HL[], tol: number): HL[] {
  h.sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const out: HL[] = [];
  for (const l of h) {
    const m = out.find((o) => Math.abs(o.y - l.y) <= tol && l.x0 <= o.x1 + 2 && l.x1 >= o.x0 - 2);
    if (m) { m.x0 = Math.min(m.x0, l.x0); m.x1 = Math.max(m.x1, l.x1); } else out.push({ ...l });
  }
  return out;
}
function mergeV(v: VL[], tol: number): VL[] {
  v.sort((a, b) => a.x - b.x || a.y0 - b.y0);
  const out: VL[] = [];
  for (const l of v) {
    const m = out.find((o) => Math.abs(o.x - l.x) <= tol && l.y0 <= o.y1 + 2 && l.y1 >= o.y0 - 2);
    if (m) { m.y0 = Math.min(m.y0, l.y0); m.y1 = Math.max(m.y1, l.y1); } else out.push({ ...l });
  }
  return out;
}

/** Closed boxes: table cells and framed boxes, from the lines that bound them on all four sides. */
export function cellsOf(h: HL[], v: VL[], tol = 2.5): Box[] {
  const out: Box[] = [];
  for (const top of h) {
    const sides = v.filter((l) => l.x >= top.x0 - tol && l.x <= top.x1 + tol && l.y1 >= top.y - tol && l.y0 < top.y - 4).sort((a, b) => a.x - b.x);
    for (let i = 0; i + 1 < sides.length; i++) {
      const l = sides[i];
      // The nearest right-hand side that spans the same height (cells in a row share their sides).
      for (let j = i + 1; j < sides.length; j++) {
        const r = sides[j];
        if (r.x - l.x < 5) continue;
        const bottom = h.filter((b) => b.y < top.y - 4 && b.y >= Math.max(l.y0, r.y0) - tol && b.x0 <= l.x + tol && b.x1 >= r.x - tol).sort((a, b) => b.y - a.y)[0];
        if (bottom) out.push({ x: l.x, y: bottom.y, w: r.x - l.x, h: top.y - bottom.y });
        break;
      }
    }
  }
  return dedupe(out);
}

// ---------- Scans: lines and squares in the picture ----------
/** Long runs of dark pixels, across and down, as lines in pixel space (origin top-left). minRun in pixels. */
export type PxLine = Line & { t: number };   // t: the line's thickness in pixels
export function rasterLines(gray: Uint8Array, w: number, h: number, minRun: number): PxLine[] {
  const t = threshold(gray);
  const dark = (x: number, y: number) => gray[y * w + x] < t;
  const out: PxLine[] = [];
  // A run may skip a pixel or two (a broken line on a scan). Runs on neighbouring rows that touch become one line,
  // which also follows a slightly slanted scan; a line thicker than maxThick is a filled area or a letter, not a line.
  const maxThick = Math.max(4, Math.round(minRun / 4));
  type Seg = { a: number; b: number; first: number; last: number; ink: number };
  const sweep = (len: number, across: number, at: (i: number, j: number) => boolean, emit: (s: Seg) => void) => {
    let open: Seg[] = [];
    for (let j = 0; j < across; j++) {
      const runs: [number, number][] = [];
      let start = -1, gap = 0;
      for (let i = 0; i <= len; i++) {
        const d = i < len && at(i, j);
        if (d) { if (start < 0) start = i; gap = 0; }
        else if (start >= 0) {
          if (++gap > 2 || i === len) { const end = i - gap; if (end - start + 1 >= minRun) runs.push([start, end]); start = -1; gap = 0; }
        }
      }
      const next: Seg[] = [];
      for (const [a, b] of runs) {
        const s = open.find((o) => o.last >= j - 2 && a <= o.b + 3 && b >= o.a - 3);
        if (s) { s.a = Math.min(s.a, a); s.b = Math.max(s.b, b); s.last = j; s.ink += b - a + 1; if (!next.includes(s)) next.push(s); }
        else next.push({ a, b, first: j, last: j, ink: b - a + 1 });
      }
      for (const o of open) if (!next.includes(o)) { if (o.last < j - 2) emit(o); else next.push(o); }
      open = next;
    }
    for (const o of open) emit(o);
  };
  const thickOk = (s: Seg) => s.ink / (s.b - s.a + 1) <= maxThick;
  const thick = (s: Seg) => s.ink / (s.b - s.a + 1);
  sweep(w, h, (x, y) => dark(x, y), (s) => { if (thickOk(s)) { const y = (s.first + s.last) / 2; out.push({ x0: s.a, y0: y, x1: s.b, y1: y, t: thick(s) + (s.last - s.first) }); } });
  sweep(h, w, (y, x) => dark(x, y), (s) => { if (thickOk(s)) { const x = (s.first + s.last) / 2; out.push({ x0: x, y0: s.a, x1: x, y1: s.b, t: thick(s) + (s.last - s.first) }); } });
  return out;
}
/** Otsu's threshold: the grey level that best splits ink from paper. */
function threshold(gray: Uint8Array): number {
  const hist = new Array(256).fill(0);
  const step = gray.length > 4_000_000 ? 4 : 1;
  let n = 0;
  for (let i = 0; i < gray.length; i += step) { hist[gray[i]]++; n++; }
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; t = i; }
  }
  return Math.min(200, Math.max(60, t + 1));
}

/** A scan's lines mapped onto the page through the image's transform, and a copy of the scan with its long lines
 *  taken out, which OCR reads far better: table borders and writing lines are otherwise read as letters, and
 *  the words inside a table are often missed altogether. */
function scanLines(im: PageImage, pageW: number): { lines: Line[]; clean: PageImage } {
  const pxPerPt = im.w / Math.max(1, Math.hypot(im.ctm[0], im.ctm[1]));
  const minRun = Math.max(8, Math.round(7 * pxPerPt)); // 7 pt: the side of a small tick box
  const px = rasterLines(im.gray, im.w, im.h, minRun);
  const gray = Buffer.from(im.gray);
  for (const l of px) {
    if (Math.hypot(l.x1 - l.x0, l.y1 - l.y0) < 20 * pxPerPt) continue; // letters' strokes stay
    const r = Math.ceil(l.t / 2) + 2;
    const [xa, xb] = [Math.max(0, Math.floor(Math.min(l.x0, l.x1) - r)), Math.min(im.w - 1, Math.ceil(Math.max(l.x0, l.x1) + r))];
    const [ya, yb] = [Math.max(0, Math.floor(Math.min(l.y0, l.y1) - r)), Math.min(im.h - 1, Math.ceil(Math.max(l.y0, l.y1) + r))];
    for (let y = ya; y <= yb; y++) gray.fill(255, y * im.w + xa, y * im.w + xb + 1);
  }
  // Small squares standing clear of anything else are tick boxes: taken out too, or OCR reads them as letters
  // ("[J Day" for "☐ Day"). A letter's straight strokes can form a square as well, but a letter has its
  // neighbours close by, so only a square with a clear margin all round is taken out.
  const { h, v } = levelLines(px, Math.max(1, pxPerPt));
  const dark = threshold(im.gray);
  const ink = (xa: number, ya: number, xb: number, yb: number) => {
    let n = 0, d = 0;
    for (let y = Math.max(0, ya); y <= Math.min(im.h - 1, yb); y++) for (let x = Math.max(0, xa); x <= Math.min(im.w - 1, xb); x++) { n++; if (im.gray[y * im.w + x] < dark) d++; }
    return n ? d / n : 0;
  };
  for (const c of cellsOf(h, v, 2.5 * pxPerPt)) {
    if (c.w < 5 * pxPerPt || c.w > 22 * pxPerPt || Math.abs(c.w - c.h) > Math.max(2 * pxPerPt, c.w * 0.25)) continue;
    const m = Math.round(2 * pxPerPt), e = Math.round(1 * pxPerPt) + 2;
    const [x0, y0, x1, y1] = [Math.round(c.x), Math.round(c.y), Math.round(c.x + c.w), Math.round(c.y + c.h)];
    const ring = [ink(x0 - e - m, y0 - e - m, x0 - e, y1 + e + m), ink(x1 + e, y0 - e - m, x1 + e + m, y1 + e + m), ink(x0 - e, y0 - e - m, x1 + e, y0 - e), ink(x0 - e, y1 + e, x1 + e, y1 + e + m)];
    if (Math.max(...ring) > 0.02) continue;
    for (let y = Math.max(0, y0 - e); y <= Math.min(im.h - 1, y1 + e); y++) gray.fill(255, y * im.w + Math.max(0, x0 - e), y * im.w + Math.min(im.w - 1, x1 + e) + 1);
  }
  const lines = px.map((l) => {
    const [x0, y0] = apply(im.ctm, l.x0 / im.w, 1 - l.y0 / im.h);
    const [x1, y1] = apply(im.ctm, l.x1 / im.w, 1 - l.y1 / im.h);
    return { x0, y0, x1, y1 };
  }).filter((l) => Math.hypot(l.x1 - l.x0, l.y1 - l.y0) <= pageW * 1.5);
  return { lines, clean: { ...im, gray, pgm: Buffer.concat([Buffer.from(`P5\n${im.w} ${im.h}\n255\n`, 'latin1'), gray]) } };
}

// ---------- From lines and words to answer boxes ----------
const TICK_CHARS = /[☐□❑❒⬜◻▢]/u;
const TICK_WORDS = /^(pass(ed)?|fail(ed)?|sat|unsat|s|u|yes|no|y|n|n\/?a|ok|done|c|nc|✓|✔|x|completed?)$/i;
const area = (b: Box) => b.w * b.h;
function overlap(a: Box, b: Box) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}
const iou = (a: Box, b: Box) => { const o = overlap(a, b); return o / (area(a) + area(b) - o || 1); };
function dedupe<T extends Box>(boxes: T[]): T[] {
  const out: T[] = [];
  for (const b of boxes) if (!out.some((o) => iou(o, b) > 0.8)) out.push(b);
  return out;
}
/** A word's box on the page (its y is the baseline; letters go down a little below it). */
const wordBox = (w: Word): Box => ({ x: w.x, y: w.y - w.h * 0.2, w: w.w, h: w.h });
const inside = (w: Word, b: Box, pad = 1) => { const c = { x: w.x + w.w / 2, y: w.y + w.h * 0.3 }; return c.x > b.x + pad && c.x < b.x + b.w - pad && c.y > b.y + pad && c.y < b.y + b.h - pad; };

/** Answer boxes on one page, from its level lines, the words on it and the page size. */
export function findBoxes(lines: Line[], words: Word[], page: { w: number; h: number }, tol = 1): Found[] {
  const { h, v } = levelLines(lines, tol);
  const cells = cellsOf(h, v, tol + 1.5);
  const found: Found[] = [];
  // 1. Small empty squares: tick boxes.
  const boxLike = (w: Word, c: Box) => w.w <= c.w * 1.8 && [...w.t].length <= 3 && !/[a-z]{2}/i.test(w.t);
  const squares = cells.filter((c) => c.w >= 5 && c.w <= 22 && Math.abs(c.w - c.h) <= Math.max(2, c.w * 0.25)
    && !words.some((w) => (inside(w, c, 0.5) || overlap(wordBox(w), c) > area(c) * 0.3) && !boxLike(w, c)));
  for (const c of squares) found.push({ ...c, kind: 'tick', why: 'a small square' });
  // 2. Cells and framed boxes with room to write in. A cell with a small label in its top band (a "Name" box)
  //    keeps the space under the label; a cell with words through it is a label or a heading, not an answer.
  // A cell in a table is named after its row (the words in the row's first cells) and its column heading; a
  // narrow column headed Pass, Fail, Yes, No, S or U is ticked rather than written in.
  const near = (a: number, b: number) => Math.abs(a - b) <= 2.5;
  const sameRow = (a: Box, b: Box) => near(a.y, b.y) && near(a.h, b.h);
  const sameCol = (a: Box, b: Box) => near(a.x, b.x) && near(a.w, b.w);
  const textOf = (c: Box) => reading(words.filter((w) => inside(w, c)));
  const inTable = (c: Box) => cells.some((o) => o !== c && ((sameRow(o, c) && (near(o.x + o.w, c.x) || near(c.x + c.w, o.x))) || (sameCol(o, c) && (near(o.y + o.h, c.y) || near(c.y + c.h, o.y)))));
  for (const c of cells) {
    if (squares.includes(c) || c.w < 14 || c.h < 9) continue;
    if (c.w > page.w * 0.97 && c.h > page.h * 0.6) continue; // the page's own frame
    if (cells.some((o) => o !== c && o.w < c.w && o.h < c.h && overlap(o, c) >= area(o) * 0.9 && !squares.includes(o))) continue; // has cells inside it: a table's outline
    const ws = words.filter((w) => inside(w, c));
    const table = inTable(c);
    if (!ws.length && table) {
      const row = cells.filter((o) => sameRow(o, c) && o.x < c.x && textOf(o)).sort((a, b) => a.x - b.x).map(textOf)[0] ?? '';
      const head = cells.filter((o) => sameCol(o, c) && o.y > c.y && textOf(o)).sort((a, b) => a.y - b.y).map(textOf)[0] ?? '';
      const tick = c.w <= 60 && TICK_WORDS.test(head);
      found.push({ ...c, kind: tick ? 'tick' : 'box', label: [row, head].filter(Boolean).join(' – '), why: 'a table cell' });
      continue;
    }
    if (c.w < 24) continue;
    if (!ws.length) { found.push({ ...c, kind: 'box' }); continue; }
    const lowest = Math.min(...ws.map((w) => wordBox(w).y));
    if (c.h >= 20 && lowest - c.y >= 12 && c.y + c.h - lowest <= 16) { found.push({ x: c.x, y: c.y, w: c.w, h: lowest - c.y - 1, kind: 'box' }); continue; }
    const right = Math.max(...ws.map((w) => w.x + w.w));
    if (!table && c.x + c.w - right >= 60 && c.h <= 40) found.push({ x: right + 4, y: c.y, w: c.x + c.w - right - 4, h: c.h, kind: 'box' });
  }
  // 3. Lines to write on, that are not the edge of a cell or box.
  const edge = (l: HL) => cells.some((c) => (Math.abs(c.y - l.y) <= 2 || Math.abs(c.y + c.h - l.y) <= 2) && Math.min(c.x + c.w, l.x1) - Math.max(c.x, l.x0) >= (l.x1 - l.x0) * 0.5);
  for (const l of h) {
    const len = l.x1 - l.x0;
    if (len < 30 || edge(l)) continue;
    // Words sitting on it: an underlined heading, not a blank.
    if (words.some((w) => w.y >= l.y - 1 && w.y <= l.y + 8 && Math.min(w.x + w.w, l.x1) - Math.max(w.x, l.x0) > Math.min(w.w, len) * 0.3)) continue;
    // A rule across the page with nothing beside it separates sections.
    if (len > page.w * 0.6 && !words.some((w) => Math.abs(w.y - l.y) <= 8 && w.x + w.w <= l.x0 + 2 && w.x + w.w >= l.x0 - 150)) continue;
    const room = Math.min(48, ...h.filter((o) => o !== l && o.y > l.y + 2 && o.x0 < l.x1 && o.x1 > l.x0).map((o) => o.y - l.y - 2),
      ...words.filter((w) => w.y > l.y + 6 && w.x < l.x1 && w.x + w.w > l.x0).map((w) => wordBox(w).y - l.y - 1));
    if (room < 8) continue;
    found.push({ x: l.x0, y: l.y + 0.5, w: len, h: Math.min(18, room), kind: 'line', room });
  }
  // 4. Typed underscores ("Date: ________") and tick-box characters.
  for (const w of words) {
    const per = w.w / Math.max(1, [...w.t].length);
    for (const m of w.t.matchAll(/_{4,}/g)) found.push({ x: w.x + per * m.index!, y: w.y - 1, w: per * m[0].length, h: Math.max(12, w.h * 1.2), kind: 'line', why: 'a typed blank' });
    const chars = [...w.t];
    chars.forEach((ch, i) => { if (TICK_CHARS.test(ch)) { const s = Math.max(7, Math.min(w.h, 16)); found.push({ x: w.x + per * i, y: w.y - s * 0.1, w: s, h: s, kind: 'tick', why: 'a tick-box character' }); } });
  }
  // Where two finds overlap, the first (tick boxes, then boxes, then lines) stays.
  const out: Found[] = [];
  for (const f of found) if (!out.some((o) => overlap(o, f) > Math.min(area(o), area(f)) * 0.5)) out.push(f);
  return out;
}

// ---------- Names from the words beside each box ----------
/** Words in reading order: lines from the top (a word within half its height of a line is on it), each left to right. */
function reading(ws: Word[]): string {
  const lines: Word[][] = [];
  for (const w of [...ws].sort((a, b) => b.y - a.y)) {
    const l = lines.find((x) => Math.abs(x[0].y - w.y) <= Math.max(2, Math.min(x[0].h, w.h) * 0.5));
    if (l) l.push(w); else lines.push([w]);
  }
  return clean(lines.map((l) => l.sort((a, b) => a.x - b.x).map((w) => w.t).join(' ')).join(' '));
}
const clean = (s: string) => s.replace(/_{2,}/g, ' ').replace(/[☐□❑❒⬜◻▢]/gu, ' ').replace(/\s+/g, ' ').replace(/^[\s:.\-–]+|[\s:.\-–]+$/g, '').trim();
/** The words of one line of text that run up to (or start from) x, stopping at a wide gap. */
function phrase(ws: Word[], from: number, dir: -1 | 1, maxGap: number): string {
  const sorted = ws.filter((w) => (dir < 0 ? w.x + w.w <= from + 2 : w.x >= from - 2)).sort((a, b) => dir * (a.x - b.x));
  const out: Word[] = [];
  let edge = from;
  for (const w of sorted) {
    const gap = dir < 0 ? edge - (w.x + w.w) : w.x - edge;
    if (gap > maxGap) break;
    out.push(w); edge = dir < 0 ? w.x : w.x + w.w;
    if (out.length >= 10) break;
  }
  if (dir < 0) out.reverse();
  return clean(out.map((w) => w.t).join(' '));
}
export function labelFor(b: Found, words: Word[], others: Found[]): string {
  if (b.label) return b.label;
  const sameLine = words.filter((w) => !inside(w, b, -0.5) && w.y + w.h * 0.4 >= b.y - 3 && w.y <= b.y + Math.max(b.h, 10) + 2)
    .filter((w) => !others.some((o) => o !== b && inside(w, o)));
  if (b.kind === 'tick') {
    const right = phrase(sameLine, b.x + b.w, 1, 30);
    if (right) return right;
    return phrase(sameLine, b.x, -1, 30);
  }
  // In the same word as the underscores ("Date:______")?
  const own = words.find((w) => /_{4,}/.test(w.t) && w.x <= b.x + 1 && w.x + w.w >= b.x + b.w - 1 && Math.abs(w.y - b.y) <= 3);
  const ownLabel = own ? clean(own.t.split(/_{4,}/)[0]) : '';
  const left = phrase(sameLine.filter((w) => w !== own), b.x, -1, 40);
  if (ownLabel || left) return clean(`${left} ${ownLabel}`);
  // A label inside the top of the box ("Name" in the corner of a box), above it, or under a signature line.
  const top = words.filter((w) => w.x >= b.x - 4 && w.x < b.x + b.w && w.y >= b.y + b.h - 2 && w.y <= b.y + b.h + 16);
  if (top.length) return phrase(top, Math.min(...top.map((w) => w.x)), 1, 24);
  const under = words.filter((w) => w.x >= b.x - 4 && w.x < b.x + b.w && w.y + w.h <= b.y + 2 && w.y + w.h >= b.y - 16);
  if (under.length) return phrase(under, Math.min(...under.map((w) => w.x)), 1, 24);
  // A box: the heading above it.
  if (b.kind !== 'box') return '';
  const head = words.filter((w) => w.x + w.w / 2 > b.x && w.x + w.w / 2 < b.x + b.w && w.y > b.y + b.h && w.y < b.y + b.h + 40).sort((a, c) => a.y - c.y);
  if (head.length) return clean(head.filter((w) => Math.abs(w.y - head[0].y) <= 2).sort((a, c) => a.x - c.x).map((w) => w.t).join(' '));
  return '';
}

/** A suggested field for a found box: its kind from the box and its name. */
export function toField(b: Found, label: string, used: Set<string>, page: number): Suggestion {
  const name = (label || (b.kind === 'tick' ? 'Tick box' : 'Answer')).slice(0, 120);
  const l = name.toLowerCase();
  const place = { page, x: r1(b.x), y: r1(b.y), w: r1(b.w), h: r1(b.h) };
  const why = b.why ?? (b.kind === 'line' ? 'a line to write on' : 'an empty box');
  const base = { key: keyOf(name, used), label: name[0].toUpperCase() + name.slice(1), required: false, place, why };
  if (b.kind === 'tick') return { ...base, type: 'checkbox' };
  // A signature on a line gets the room above the line (up to 40 points), not one line of text.
  if (/signature|\bsigned\b|\bsign\b|initials/.test(l)) return { ...base, type: 'signature', signer: signerOf(name), required: true, ...(b.room ? { place: { ...place, h: r1(Math.min(40, b.room)) } } : {}) };
  if (/\bdate\b|\bd\.?o\.?b\b/.test(l)) return { ...base, type: 'date', ...(/birth|expir|issue|valid/.test(l) ? {} : { bind: 'today' as const }) };
  if (b.h >= 34 || /comment|remark|\bnotes?\b|debrief|details|explain/.test(l)) return { ...base, type: 'textarea' };
  const bind = guessBind(name);
  return { ...base, type: 'text', ...(bind ? { bind } : {}) };
}
const r1 = (n: number) => Math.round(n * 10) / 10;

/** What was found on one page of a blank form. */
export interface PageFound {
  /** Every answer box the page's drawing or scan shows (none left out, none cut off). */
  boxes: Suggestion[];
  /** The page is a picture (a scan, or a form exported as an image), and how sharp: its dots per inch. */
  scanned: boolean; dpi: number | null;
  /** How much the page has on it: words, and straight lines drawn or seen. A page with neither is blank. */
  words: number; lines: number;
  /** Set when the page could not be read at all (damaged, or a picture format that cannot be decoded). */
  error?: string;
}

/** Looks at every page of a blank form for its answer boxes. Every page is read, whether or not the PDF has
 *  fillable fields: drawn lines and boxes always, and any large picture on the page (a scan) as well. A page that
 *  fails is reported with its error, never skipped. Pages without their own text are read with OCR for the labels. */
export async function detectPages(pdf: Buffer, o: { used?: Set<string>; ocr?: boolean } = {}): Promise<PageFound[]> {
  const used = new Set(o.used ?? []);
  const out: PageFound[] = [];
  const total = await eachPdfPage(pdf, async (p) => {
    try {
      const lines = [...(await p.shapes()).lines];
      let words = p.textWords;
      let tol = 1;
      let dpi: number | null = null;
      // The page as drawn, only when it has a scan (a page drawn on a computer is read from its lines alone), and
      // without its fillable fields: the boxes looked for are the form's own, not those already set up over them.
      const images = await p.images({ scansOnly: true, annotations: false });
      // A scan that could not be decoded leaves a gap in the picture: the page is reported as not read (to be checked
      // by eye), never taken as read with nothing missing. What could be read of it is still suggested.
      const undecoded = images.undecoded ? 'a picture on this page could not be decoded' : undefined;
      if (images.length) {
        tol = 2.5;
        dpi = images.sourceDpi;
        const cleaned: PageImage[] = [];
        for (const im of images) { const r = scanLines(im, p.w); lines.push(...r.lines); cleaned.push(r.clean); }
        if (!p.pdfWords && o.ocr !== false) {
          // Read with the lines taken out, then as scanned: a word only the second reading found is added, so a
          // label next to a line is not lost when taking the line out changed how the page was read.
          const a = (await ocrImages(cleaned)).words, b = (await ocrImages(images)).words;
          words = [...words, ...a, ...b.filter((w) => /[a-z]{2}/i.test(w.t) && !a.some((x) => overlap(wordBox(x), wordBox(w)) > Math.min(area(wordBox(x)), area(wordBox(w))) * 0.3))];
        }
      }
      const boxes = findBoxes(lines, words, p, tol);
      const order = boxes.map((b) => ({ b, label: labelFor(b, words, boxes) }))
        .sort((a, c) => Math.round(c.b.y + c.b.h) - Math.round(a.b.y + a.b.h) || a.b.x - c.b.x);
      out[p.n - 1] = { boxes: order.map(({ b, label }) => toField(b, label, used, p.n - 1)), scanned: images.scans > 0, dpi: dpi == null ? null : Math.round(dpi), words: words.length, lines: lines.length, ...(undecoded ? { error: undecoded } : {}) };
    } catch (e) {
      out[p.n - 1] = { boxes: [], scanned: false, dpi: null, words: 0, lines: 0, error: String((e as Error).message ?? e).slice(0, 200) };
    }
  });
  for (let i = 0; i < total; i++) out[i] ??= { boxes: [], scanned: false, dpi: null, words: 0, lines: 0, error: 'this page was not read' };
  return out;
}

/** Suggests the answer boxes of a blank form that are not already fields (`skip`: the places taken, per page). */
export async function detectFields(pdf: Buffer, o: { used?: Set<string>; skip?: Box[][]; ocr?: boolean } = {}): Promise<{ fields: Suggestion[]; pages: number; scanned: number }> {
  const pages = await detectPages(pdf, o);
  const fields = pages.flatMap((pg, i) => pg.boxes.filter((b) => !(o.skip?.[i] ?? []).some((s) => overlap(s, b.place) > area(b.place) * 0.3)));
  return { fields, pages: pages.length, scanned: pages.filter((x) => x.scanned).length };
}
