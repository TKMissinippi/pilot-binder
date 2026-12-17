// Finding the answer boxes on a blank form that has no fillable fields (form wizard, phase 9).
//
// A form made on a computer and saved flat, or printed and scanned, still shows where the answers go: lines to
// write on ("Name: ________"), boxes and table cells left empty, small squares to tick. This reads those from the
// page and suggests a field for each, named after the words beside it, for the admin to keep, fix or drop.
//
// - Vector pages: the lines and boxes the page draws (pdf.js operator list), and its own words for the labels.
// - Scanned pages: the picture is searched for its printed lines (thin dark ridges, lib/formGrid.ts), whatever
//   the lighting, and whatever pale artwork lies behind the form (a licence booklet's watermark); the labels come
//   from the words read by OCR (lib/doctext.ts). A crooked scan is straightened first.
// - Tables are read cell by cell from their ruling lines: every row and every column (lib/formGrid.ts).
// - Underscores typed as text ("Date: ________") and tick-box characters (☐) count as well.
//
// Nothing is saved here: the suggestions go back to the editor, and only those the admin keeps become fields
// (drawn boxes, printed into on the original page when the form is filled; see lib/formPdf.ts).
import { eachPdfPage, ocrImages, apply, glyphOffsets, type Word, type Line, type PageImage } from './doctext.js';
import { guessBind, keyOf, signerOf } from './formPdf.js';
import type { FieldDef } from './forms.js';
import { ridgeLines, gridCells, combsOf, squaresOf, skewOf, turn, levels, type Box, type HL, type VL, type PxLine } from './formGrid.js';

export type { Box, PxLine };
export interface Found extends Box { kind: 'line' | 'box' | 'tick'; label?: string; why?: string; room?: number }   // room: free height above a line
export interface Suggestion extends FieldDef { place: NonNullable<FieldDef['place']>; why: string }


// ---------- Lines from drawn vector graphics or from a scan ----------

/** Straight, level and upright lines only (a slight slant from a scan is allowed: `slant`, the most one end may
 *  sit off the other), merged where they touch. */
export function levelLines(lines: Line[], tol = 1, slant = tol): { h: HL[]; v: VL[] } {
  const h: HL[] = [], v: VL[] = [];
  for (const l of lines as (Line & { q?: number; pale?: boolean })[]) {
    const dx = Math.abs(l.x1 - l.x0), dy = Math.abs(l.y1 - l.y0);
    if (dx >= 3 && dy <= Math.max(slant, dx * 0.02)) h.push({ y: (l.y0 + l.y1) / 2, x0: Math.min(l.x0, l.x1), x1: Math.max(l.x0, l.x1), q: l.q, pale: l.pale });
    else if (dy >= 3 && dx <= Math.max(slant, dy * 0.02) && !l.pale) v.push({ x: (l.x0 + l.x1) / 2, y0: Math.min(l.y0, l.y1), y1: Math.max(l.y0, l.y1) });
  }
  return { h: mergeH(h, tol + 0.5), v: mergeV(v, tol + 0.5) };
}
function mergeH(h: HL[], tol: number): HL[] {
  h.sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const out: HL[] = [];
  for (const l of h) {
    const m = out.find((o) => Math.abs(o.y - l.y) <= tol && l.x0 <= o.x1 + 2 && l.x1 >= o.x0 - 2);
    if (m) { m.x0 = Math.min(m.x0, l.x0); m.x1 = Math.max(m.x1, l.x1); if (l.q != null) m.q = Math.min(m.q ?? 1, l.q); m.pale = m.pale && l.pale; } else out.push({ ...l });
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

/** Closed boxes: table cells (every row and column), framed boxes and small squares, from the lines around them. */
export const cellsOf = (h: HL[], v: VL[], tol = 2.5): Box[] => gridCells(h, v, tol);

// ---------- Scans: lines and squares in the picture ----------
/** The straight printed lines of a picture, in pixels (origin top-left). minRun: the shortest worth keeping. */
export const rasterLines = (gray: Uint8Array, w: number, h: number, minRun: number): PxLine[] => ridgeLines(gray, w, h, minRun);

/** What the picture itself says about a place on the page (page points): is it shaded (a grey heading band, not a
 *  blank to fill in), and is there real ink there (a printed word, not pale artwork that OCR took for one)? */
interface Look { shaded(b: Box): boolean; inked(b: Box): boolean; /** The share of a place that is printed on, well inside its edges. */ ink(b: Box, inset?: number, depth?: number, own?: boolean): number; /** How much of the least drawn of a box's four sides is drawn (0 to 1). */ sides(b: Box, depth?: number): number; /** Paints out what is paler than print (artwork behind the form). */ flatten(gray: Buffer): void }
function lookAt(im: PageImage): Look {
  const { w, h, gray } = im;
  const { paper } = levels(gray);
  // The paper's own grey and the ink's, place by place (a phone photo is darker on one side, and its print paler):
  // the light end and the dark end of each small block, then of the blocks around it.
  const B = 16, bw = Math.ceil(w / B), bh = Math.ceil(h / B);
  const light = new Uint8Array(bw * bh), darkEnd = new Uint8Array(bw * bh);
  const hist = new Uint16Array(256);
  const fromTop = (n: number, share: number) => { let acc = 0, g = 255; for (; g > 0; g--) { acc += hist[g]; if (acc >= n * share) break; } return g; };
  const fromBottom = (n: number, share: number) => { let acc = 0, g = 0; for (; g < 255; g++) { acc += hist[g]; if (acc >= n * share) break; } return g; };
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    hist.fill(0); let n = 0;
    for (let y = by * B; y < Math.min(h, by * B + B); y += 2) for (let x = bx * B; x < Math.min(w, bx * B + B); x += 2) { hist[gray[y * w + x]]++; n++; }
    light[by * bw + bx] = fromTop(n, 0.2); darkEnd[by * bw + bx] = fromBottom(n, 0.03);
  }
  const around = (map: Uint8Array, x0: number, y0: number, x1: number, y1: number, pick: (n: number) => number): number => {
    hist.fill(0); let n = 0;
    for (let by = Math.max(0, Math.floor(y0 / B)); by <= Math.min(bh - 1, Math.floor(y1 / B)); by++) for (let bx = Math.max(0, Math.floor(x0 / B)); bx <= Math.min(bw - 1, Math.floor(x1 / B)); bx++) { hist[map[by * bw + bx]]++; n++; }
    return n ? pick(n) : paper;
  };
  const paperIn = (x0: number, y0: number, x1: number, y1: number) => around(light, x0, y0, x1, y1, (n) => fromTop(n, 0.2));
  const inkIn = (x0: number, y0: number, x1: number, y1: number) => around(darkEnd, x0, y0, x1, y1, (n) => fromBottom(n, 0.1));
  // Page points to pixels: the picture's placement, turned round.
  const [a, b, c, d, e, f] = im.ctm, det = a * d - b * c || 1;
  const px = (x: number, y: number): [number, number] => { const u = (d * (x - e) - c * (y - f)) / det, v = (a * (y - f) - b * (x - e)) / det; return [u * w, (1 - v) * h]; };
  const rect = (bx: Box, inset: number) => {
    const p = px(bx.x + bx.w * inset, bx.y + bx.h * inset), q = px(bx.x + bx.w * (1 - inset), bx.y + bx.h * (1 - inset));
    return [Math.max(0, Math.floor(Math.min(p[0], q[0]))), Math.max(0, Math.floor(Math.min(p[1], q[1]))), Math.min(w - 1, Math.ceil(Math.max(p[0], q[0]))), Math.min(h - 1, Math.ceil(Math.max(p[1], q[1])))];
  };
  const pxPerPt = w / Math.max(1, Math.hypot(a, b));
  const far = Math.round(60 * pxPerPt);
  return {
    shaded(bx) {
      const [x0, y0, x1, y1] = rect(bx, 0.25);
      if (x1 <= x0 || y1 <= y0) return false;
      hist.fill(0); let n = 0;
      const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 4000)));
      for (let y = y0; y <= y1; y += step) for (let x = x0; x <= x1; x += step) { hist[gray[y * w + x]]++; n++; }
      const mid = fromBottom(n, 0.5), lightest = fromTop(n, 0.1), p = paperIn(x0 - far, y0 - far, x1 + far, y1 + far);
      // Grey all over (nine tenths of it), not a patch of artwork lying across part of the cell.
      if (mid >= p * 0.92 || lightest >= p * 0.95) return false;
      // And the grey is the cell's own: it stops at two of the cell's sides at least. A watermark runs on under
      // the borders into the cells around.
      const [X0, Y0, X1, Y1] = rect(bx, 0), g1 = Math.round(2.5 * pxPerPt), g2 = Math.round(5 * pxPerPt);
      const strip = (xa: number, ya: number, xb: number, yb: number) => {
        hist.fill(0); let m = 0;
        for (let y = Math.max(0, ya); y <= Math.min(h - 1, yb); y++) for (let x = Math.max(0, xa); x <= Math.min(w - 1, xb); x++) { hist[gray[y * w + x]]++; m++; }
        return m ? fromBottom(m, 0.5) : 0;
      };
      const out = [strip(x0, Y0 - g2, x1, Y0 - g1), strip(x0, Y1 + g1, x1, Y1 + g2), strip(X0 - g2, y0, X0 - g1, y1), strip(X1 + g1, y0, X1 + g2, y1)];
      return out.filter((o) => o >= mid + p * 0.05).length >= 2;
    },
    inked(bx) {
      const [x0, y0, x1, y1] = rect(bx, 0);
      if (x1 <= x0 || y1 <= y0) return true;
      const p = paperIn(x0 - B, y0 - B, x1 + B, y1 + B), dark = p - (p - inkIn(x0 - far, y0 - far, x1 + far, y1 + far)) * 0.5;
      let n = 0, d2 = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { n++; if (gray[y * w + x] < dark) d2++; }
      return d2 >= n * 0.03;
    },
    // depth: how far from the paper's grey towards the ink's a pixel must be to count (grey print counts at 0.35).
    ink(bx, inset = 0.12, depth = 0.6, own = false) {
      const [x0, y0, x1, y1] = rect(bx, inset);
      if (x1 < x0 || y1 < y0) return 0;
      let p = paperIn(x0 - B, y0 - B, x1 + B, y1 + B);
      // own: against the place's own ground (a tick box on a grey band is as empty as one on white).
      if (own) { hist.fill(0); let m = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { hist[gray[y * w + x]]++; m++; } p = Math.min(p, fromTop(m, 0.3)); }
      const dark = p - (p - inkIn(x0 - far, y0 - far, x1 + far, y1 + far)) * depth;
      let n = 0, d2 = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { n++; if (gray[y * w + x] < dark) d2++; }
      return n ? d2 / n : 0;
    },
    sides(bx, depth = 0.35) {
      const [x0, y0, x1, y1] = rect(bx, 0), r = Math.max(1, Math.round(1.2 * pxPerPt));
      const p = paperIn(x0 - B, y0 - B, x1 + B, y1 + B), dark = p - (p - inkIn(x0 - far, y0 - far, x1 + far, y1 + far)) * depth;
      const at = (x: number, y: number) => x >= 0 && x < w && y >= 0 && y < h && gray[y * w + x] < dark;
      const along = (n: number, hit: (i: number, k: number) => boolean) => { let yes = 0; for (let i = 0; i < n; i++) { for (let k = -r; k <= r; k++) if (hit(i, k)) { yes++; break; } } return n > 0 ? yes / n : 0; };
      const m = Math.round((x1 - x0) * 0.1), n = Math.round((y1 - y0) * 0.1);
      return Math.min(along(x1 - x0 - 2 * m, (i, k) => at(x0 + m + i, y0 + k)), along(x1 - x0 - 2 * m, (i, k) => at(x0 + m + i, y1 + k)), along(y1 - y0 - 2 * n, (i, k) => at(x0 + k, y0 + n + i)), along(y1 - y0 - 2 * n, (i, k) => at(x1 + k, y0 + n + i)));
    },
    flatten(out) {
      const R = 6 * B;
      for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
        const x0 = bx * B, y0 = by * B;
        const p = paperIn(x0 - R, y0 - R, x0 + R, y0 + R), cut = p - (p - inkIn(x0 - R, y0 - R, x0 + R, y0 + R)) * 0.35;
        for (let y = y0; y < Math.min(h, y0 + B); y++) for (let x = x0; x < Math.min(w, x0 + B); x++) if (out[y * w + x] > cut) out[y * w + x] = 255;
      }
    },
  };
}

/** A scan's lines mapped onto the page through the image's transform, and a copy of the scan with its long lines
 *  taken out, which OCR reads far better: table borders and writing lines are otherwise read as letters, and
 *  the words inside a table are often missed altogether. */
function scanLines(im: PageImage, pageW: number, look: Look): { lines: Line[]; clean: PageImage; grain: number; ticks: Box[]; combs: Box[] } {
  const pxPerPt = im.w / Math.max(1, Math.hypot(im.ctm[0], im.ctm[1]));
  const unit = Math.max(8, Math.round(7 * pxPerPt)); // 7 pt: the side of a small tick box
  const all = ridgeLines(im.gray, im.w, im.h, unit, Math.max(6, Math.round(4.5 * pxPerPt)));
  const lengthOf = (l: Line) => Math.hypot(l.x1 - l.x0, l.y1 - l.y0);
  let px: Line[] = all.filter((l) => lengthOf(l) >= unit);
  // Tick boxes: small squares standing on their own (down to 4.5 points a side), each closed by four short lines of
  // its own. They are handed on as boxes, and their sides are kept out of the page's lines: a tick box that fills
  // the height of a table's row would otherwise cut the row into cells. Three or more in a row, side by side, are
  // the spaces of a comb (a year: [ | | | ]): one answer. The other short lines are letters' strokes.
  const short = levelLines(all.filter((l) => lengthOf(l) < 16 * pxPerPt), Math.max(1, pxPerPt));
  const every = levelLines(all, Math.max(1, pxPerPt));
  const fits = (c: Box) => Math.min(c.w, c.h) >= 4 * pxPerPt && Math.max(c.w, c.h) <= 14 * pxPerPt && Math.abs(c.w - c.h) <= Math.max(1.5 * pxPerPt, Math.max(c.w, c.h) * 0.35);
  // Each by its own four sides (one may sit on a row line, or be level with another nearby), then those that share
  // sides with their neighbours (the spaces of a comb).
  const shortToo = levelLines(ridgeLines(im.gray, im.w, im.h, unit, Math.max(6, Math.round(4.5 * pxPerPt)), true).filter((l) => lengthOf(l) < 16 * pxPerPt), Math.max(1, pxPerPt));
  const small = squaresOf([...every.h, ...shortToo.h], [...every.v, ...shortToo.v], 4 * pxPerPt, 14 * pxPerPt, 1.2 * pxPerPt);
  for (const c of gridCells(short.h, short.v, 1.2 * pxPerPt, 1.5 * pxPerPt).filter(fits)) if (!small.some((o) => overlap(o, c) > Math.min(area(o), area(c)) * 0.5)) small.push(c);
  small.sort((a, b) => a.x - b.x);
  const e = 1.5 * pxPerPt;
  const along = (l: Line, c: Box) => {
    const level = Math.abs(l.y1 - l.y0) < Math.abs(l.x1 - l.x0);
    if (level) return (Math.abs(l.y0 - c.y) <= e || Math.abs(l.y0 - c.y - c.h) <= e) && Math.min(l.x0, l.x1) >= c.x - e && Math.max(l.x0, l.x1) <= c.x + c.w + e;
    return (Math.abs(l.x0 - c.x) <= e || Math.abs(l.x0 - c.x - c.w) <= e) && Math.min(l.y0, l.y1) >= c.y - e && Math.max(l.y0, l.y1) <= c.y + c.h + e;
  };
  px = px.filter((l) => !small.some((c) => along(l, c)));
  const squaresPx: Box[] = [], combsPx: Box[] = [];
  for (const used = new Set<Box>(), i = { n: 0 }; i.n < small.length; i.n++) {
    const c = small[i.n];
    if (used.has(c)) continue;
    const run = [c];
    for (let next: Box | undefined; (next = small.find((o) => !used.has(o) && !run.includes(o) && Math.abs(o.x - (run[run.length - 1].x + run[run.length - 1].w)) <= e && Math.abs(o.y - c.y) <= e && Math.abs(o.h - c.h) <= e));) run.push(next);
    for (const r of run) used.add(r);
    if (run.length >= 3 && c.h < 5.5 * pxPerPt) continue; // too small to write a letter in: print
    if (run.length >= 3) combsPx.push({ x: c.x, y: c.y, w: run[run.length - 1].x + run[run.length - 1].w - c.x, h: c.h }); else squaresPx.push(...run);
  }
  // And the short strokes of a comb (a row of spaces for letters), which stand on a line.
  {
    for (const t of combsOf(every.h, short.v, pxPerPt, -1).ticks) if (t.y1 - t.y0 < unit) px.push({ x0: t.x, y0: t.y0, x1: t.x, y1: t.y1 });
  }
  const onPage = (c: Box): Box => {
    const [ax, ay] = apply(im.ctm, c.x / im.w, 1 - c.y / im.h), [bx, by] = apply(im.ctm, (c.x + c.w) / im.w, 1 - (c.y + c.h) / im.h);
    return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
  };
  const gray = Buffer.from(im.gray);
  look.flatten(gray);
  const white = (x: number, y: number) => { if (x >= 0 && x < im.w && y >= 0 && y < im.h) gray[y * im.w + x] = 255; };
  for (const l of all) {
    const dx = l.x1 - l.x0, dy = l.y1 - l.y0, len = Math.hypot(dx, dy);
    if (len < 20 * pxPerPt || (len < 60 * pxPerPt && l.q < 0.88)) continue; // letters' strokes stay, and the feet of a word run together
    const r = Math.ceil(l.t / 2) + 2;
    // Along the line (it may slant), a band as wide as the line and a little more.
    if (Math.abs(dx) >= Math.abs(dy)) for (let x = Math.floor(l.x0) - 1; x <= Math.ceil(l.x1) + 1; x++) { const y = Math.round(l.y0 + (dy * (x - l.x0)) / (dx || 1)); for (let k = -r; k <= r; k++) white(x, y + k); }
    else for (let y = Math.floor(l.y0) - 1; y <= Math.ceil(l.y1) + 1; y++) { const x = Math.round(l.x0 + (dx * (y - l.y0)) / (dy || 1)); for (let k = -r; k <= r; k++) white(x + k, y); }
  }
  // Small squares standing clear of anything else are tick boxes: taken out too, or OCR reads them as letters
  // ("[J Day" for "☐ Day"). A letter's straight strokes can form a square as well, but a letter has its
  // neighbours close by, so only a square with a clear margin all round is taken out.
  const { paper, ink: inkLevel } = levels(im.gray);
  const dark = paper - (paper - inkLevel) * 0.25;
  const ink = (xa: number, ya: number, xb: number, yb: number) => {
    let n = 0, d = 0;
    for (let y = Math.max(0, ya); y <= Math.min(im.h - 1, yb); y++) for (let x = Math.max(0, xa); x <= Math.min(im.w - 1, xb); x++) { n++; if (im.gray[y * im.w + x] < dark) d++; }
    return n ? d / n : 0;
  };
  for (const c of squaresPx) {
    if (Math.min(c.w, c.h) < 5.5 * pxPerPt) continue; // no bigger than the loop of a letter: left for OCR to read
    const m = Math.round(2 * pxPerPt), g = Math.round(1 * pxPerPt) + 2;
    const [x0, y0, x1, y1] = [Math.round(c.x), Math.round(c.y), Math.round(c.x + c.w), Math.round(c.y + c.h)];
    const ring = [ink(x0 - g - m, y0 - g - m, x0 - g, y1 + g + m), ink(x1 + g, y0 - g - m, x1 + g + m, y1 + g + m), ink(x0 - g, y0 - g - m, x1 + g, y0 - g), ink(x0 - g, y1 + g, x1 + g, y1 + g + m)];
    if (Math.max(...ring) > 0.02) continue;
    for (let y = Math.max(0, y0 - g); y <= Math.min(im.h - 1, y1 + g); y++) gray.fill(255, y * im.w + Math.max(0, x0 - g), y * im.w + Math.min(im.w - 1, x1 + g) + 1);
  }
  const lines = px.map((l) => {
    const [x0, y0] = apply(im.ctm, l.x0 / im.w, 1 - l.y0 / im.h);
    const [x1, y1] = apply(im.ctm, l.x1 / im.w, 1 - l.y1 / im.h);
    return { x0, y0, x1, y1, q: (l as Partial<PxLine>).q, pale: (l as Partial<PxLine>).pale };
  }).filter((l) => Math.hypot(l.x1 - l.x0, l.y1 - l.y0) <= pageW * 1.5);
  // How thick the page's long lines are, in points: a blown-up or blurred scan has fat lines, placed less exactly.
  const fat = all.filter((l) => lengthOf(l) >= 40 * pxPerPt).map((l) => l.t / pxPerPt).sort((a, b) => a - b);
  return { lines, ticks: squaresPx.map(onPage), combs: combsPx.map(onPage), grain: fat.length ? fat[fat.length >> 1] : 1, clean: { ...im, gray, pgm: Buffer.concat([Buffer.from(`P5\n${im.w} ${im.h}\n255\n`, 'latin1'), gray]) } };
}

// ---------- From lines and words to answer boxes ----------
// (And the squares of the Wingdings font, which a PDF made from Word often keeps as private characters: o, q, r, ¨, ý, þ.)
const TICK_CHARS = /[☐□❑❒⬜◻▢\uF06F\uF071\uF072\uF0A8\uF0FD\uF0FE]/u;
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

/** A letter or two, or a few words OCR itself was unsure of: likely a speck or artwork, not a label. */
// (Only words read by OCR: the PDF's own text is what it says, however short.)
const isScrap = (ws: Word[]) => { const t = ws.map((w) => w.t).join(''); return ws.every((w) => w.sure != null) && (t.length <= 4 || (t.length <= 12 && ws.every((w) => w.sure! < 70))); };
/** Answer boxes on one page, from its level lines, the words on it and the page size. look: what a picture of the
 *  page says about a place (scans only): a shaded cell is a heading band, not a blank. */
export function findBoxes(lines: Line[], words: Word[], page: { w: number; h: number }, tol = 1, look?: Pick<Look, 'shaded' | 'ink' | 'sides'> & { grain?: number; ticks?: Box[]; combs?: Box[] }, pictured: Box[] = [], tinted: Box[] = []): Found[] {
  // Shaded: on a scan, as the picture shows; on a page drawn on a computer, filled in grey or a colour (well inside
  // its edges: a fill often stops short of the lines round it).
  const shadedAt = (c: Box) => { if (look) return look.shaded(c); const mid = { x: c.x + c.w * 0.2, y: c.y + c.h * 0.2, w: c.w * 0.6, h: c.h * 0.6 }; return tinted.some((f) => overlap(f, mid) >= area(mid) * 0.8); };
  // (A short piece of a blurred line on a scan can lean a point or two over its length.)
  // On a scan, the feet of a word in heavy or tiny print can run together into a
  // short broken "line": a ruled line that short is solid.
  const ruled = look ? (lines as (Line & { q?: number })[]).filter((l) => !(l.q != null && l.q < 0.88 && Math.abs(l.x1 - l.x0) > Math.abs(l.y1 - l.y0) && Math.hypot(l.x1 - l.x0, l.y1 - l.y0) < 60)) : lines;
  const { h, v } = levelLines(ruled, tol, look ? Math.max(2.5, (look.grain ?? 1) * 1.5) : tol);
  // On a scan, two lines side by side a point or two apart are still two lines (a tick box close under a table's
  // row line), while the pieces of one faint line may wander that much (lib/formGrid.ts).
  const wide = look ? Math.min(5, Math.max(2.5, (look.grain ?? 1) * 1.6 + 1)) : 0;
  const cells = look ? gridCells(h, v, wide, wide + 1.5, wide * 0.5) : cellsOf(h, v, tol + 1.5);
  // A ruled line read as a letter by whoever put text on a scan (an "I" or a "|" standing on an upright line) is no
  // word: it would make an empty cell look written in.
  words = words.filter((w) => !(/^[Il|!1[\]]$/.test(w.t) && v.some((l) => (Math.abs(w.x - l.x) <= 3 || Math.abs(w.x + w.w - l.x) <= 3) && w.y >= l.y0 - 3 && w.y <= l.y1 + 3)));
  const found: Found[] = [];
  // 0. Combs: a row of spaces for letters or digits is one answer.
  const combs = [...combsOf(h, v).boxes, ...(look?.combs ?? [])];
  for (const c of combs) found.push({ ...c, kind: 'box', why: 'a row of spaces for letters' });
  // 1. Small empty squares: tick boxes.
  const boxLike = (w: Word, c: Box) => w.w <= c.w * 1.8 && [...w.t].length <= 3 && !/[a-z]{2}/i.test(w.t);
  // (On a scan, those standing on their own were picked out of the picture already: look.ticks.)
  // On a scan: empty inside (not a flag or a logo), and square at its corners: a round letter in a big heading that
  // could not be read ("O", "D") has no ink there.
  const corners = (c: Box) => { const r = Math.max(1, c.w * 0.14); return [[c.x, c.y], [c.x + c.w, c.y], [c.x, c.y + c.h], [c.x + c.w, c.y + c.h]].filter(([x, y]) => look!.ink({ x: x - r, y: y - r, w: 2 * r, h: 2 * r }, 0, 0.35) > 0.15).length; };
  // OCR now and then reads a tick box as a bracket stuck to the word after it ("[Worker"): the word starts on the
  // square and runs on well past it.
  const glued = (w: Word, c: Box) => /^[[(|{]/.test(w.t) && w.sure != null && w.x >= c.x - 2 && w.x <= c.x + c.w * 0.5 && w.x + w.w > c.x + c.w + 5;
  // (On a scan the small free-standing ones were picked out of the picture already, look.ticks; a small square in
  // the grid is a tick box only in a column or a row of its like, not a corner cut off a cell by a stray stroke.)
  const alike = (c: Box) => cells.some((o) => o !== c && Math.abs(o.w - c.w) <= 2.5 && Math.abs(o.h - c.h) <= 2.5 && ((Math.abs(o.x - c.x) <= 2.5 && (Math.abs(o.y + o.h - c.y) <= 2.5 || Math.abs(c.y + c.h - o.y) <= 2.5)) || (Math.abs(o.y - c.y) <= 2.5 && (Math.abs(o.x + o.w - c.x) <= 2.5 || Math.abs(c.x + c.w - o.x) <= 2.5))));
  // (Two small squares one right on top of the other are the loops of a big "B" or "8".)
  const stacked = (c: Box, all: Box[]) => all.filter((o) => o !== c && Math.abs(o.x - c.x) <= 2 && Math.abs(o.w - c.w) <= 2.5 && (Math.abs(o.y + o.h - c.y) <= 2.5 || Math.abs(c.y + c.h - o.y) <= 2.5));
  const loose = (look?.ticks ?? []).filter((c, _, all) => { const s = stacked(c, all); return !(s.length === 1 && stacked(s[0], all).length === 1 && (look!.ink({ x: c.x - 4, y: c.y, w: 3, h: c.h }, 0) > 0.1 || look!.ink({ x: c.x + c.w + 1, y: c.y, w: 3, h: c.h }, 0) > 0.1)); });
  const squares = [...cells.filter((c) => !look || c.w > 14 || alike(c) || look.sides(c) >= 0.85), ...loose].filter((c) => c.w >= 4 && c.w <= 22 && Math.abs(c.w - c.h) <= Math.max(2.5, c.w * 0.3)
    && !words.some((w) => (inside(w, c, 0.5) || overlap(wordBox(w), c) > area(c) * 0.3) && !boxLike(w, c) && !glued(w, c))
    && !(look && c.w <= 14 && look.sides(c) < 0.85)
    && !(look && (look.ink(c, 0.25, 0.6, true) > (Math.min(c.w, c.h) < 5.5 ? 0.03 : 0.12) || (c.w <= 14 && corners(c) < 3))));
  for (const c of squares) found.push({ ...c, kind: 'tick', why: 'a small square' });
  // Tick boxes printed as small pictures of a square (a "☐" Word saved as a picture): as big as a box to tick, about
  // the square's middle, however small it is printed.
  for (const c of pictured) {
    const s = Math.min(10, Math.max(7.5, Math.max(c.w, c.h) * 2));
    found.push({ x: c.x + c.w / 2 - s / 2, y: c.y + c.h / 2 - s / 2, w: s, h: s, kind: 'tick', why: 'a small square' });
  }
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
    if (squares.includes(c) || c.w < 14 || c.h < 7.5) continue;
    if (c.w > page.w * 0.97 && c.h > page.h * 0.6) continue; // the page's own frame
    // A grey band: a heading or a blocked-out cell. (But a whole column of tinted blanks is a column to fill in.)
    // (Nor is an empty grey cell right after a grey caption in its row ("Aircraft | ____ | Air time | ____"): a form
    // that greys its answer boxes as well as its captions.)
    // (Likewise any empty grey cell after the first in a row of such pairs: "... | Flight time | ___ | ___".)
    const rowOf = (o: Box) => o !== c && Math.min(o.y + o.h, c.y + c.h) - Math.max(o.y, c.y) >= Math.min(o.h, c.h) * 0.7;
    const greyCaption = (o: Box) => words.some((w) => inside(w, o) && /[\p{L}]{2}/u.test(w.t)) && shadedAt(o);
    const captioned = () => !words.some((w) => inside(w, c)) && (cells.some((o) => rowOf(o) && near(o.x + o.w, c.x) && greyCaption(o))
      || (cells.filter((o) => rowOf(o) && o.x < c.x && greyCaption(o)).length >= 2 && cells.some((o) => rowOf(o) && near(o.x + o.w, c.x) && !words.some((w) => inside(w, o)))));
    if (shadedAt(c) && !(cells.some((o) => sameCol(o, c) && o.y > c.y + 2.5) && cells.filter((o) => sameCol(o, c) && !words.some((w) => inside(w, o)) && shadedAt(o)).length >= 4) && !captioned()) continue; // a grey band: a heading or a blocked-out cell
    if (cells.some((o) => o !== c && o.w < c.w && o.h < c.h && overlap(o, c) >= area(o) * 0.9 && !squares.includes(o))) continue; // has cells inside it: a table's outline
    if (combs.some((k) => overlap(k, c) > area(k) * 0.6)) continue;
    let ws = words.filter((w) => inside(w, c));
    const table = inTable(c);
    // On a scan, a small box on its own has all four of its sides drawn: one closed by a stroke of artwork or the
    // top of a row of print has not.
    if (look && !table && area(c) < 1500 && look.sides(c, 0.6) < 0.8) continue;
    // On a scan, a speck or a bit of artwork is now and then read as a letter or two. In a column of blanks (most of
    // its cells empty), a cell with only such a scrap in it is one more blank, not a label.
    // The top cell of such a column is its heading: a scrap there is the heading badly read, and a top cell with
    // print in it that could not be read at all, beside another heading, is a heading too.
    // Likewise a scrap in a cell with no ink in it at all: artwork behind the form, read as letters.
    // (In a tinted cell the print cannot be told from the tint that way, so the words stand.)
    // A short word OCR was sure of stands as well ("EFB").
    if (look && ws.length && isScrap(ws) && look.ink(c) < 0.003 && !look.shaded(c) && !ws.some((w) => (w.sure ?? 0) >= 85 && /[a-z]{2}/i.test(w.t))) ws = [];
    if (look && ws.length) ws = ws.filter((w) => (w.sure ?? 100) >= 70 || look.ink(wordBox(w), 0, 0.35) >= 0.03);
    if (look && table) {
      const col = cells.filter((o) => sameCol(o, c));
      const blanks = col.length >= 4 && col.filter((o) => !words.some((w) => inside(w, o))).length >= col.length * 0.6;
      const top = !col.some((o) => o.y > c.y + 2.5);
      if (ws.length && isScrap(ws) && blanks && !top) ws = [];
      else if (!ws.length && blanks && top && look.ink(c, 0.12, 0.35) >= 0.008) continue;
    }
    // On a scan, a small "cell" with print in it that could not be read is the print's own strokes, not a blank.
    if (!ws.length) {
      // A low empty strip right across a table, over or under a row of several cells, is a spacer between its parts.
      const across = (o: Box) => o !== c && o.x >= c.x - 2.5 && o.x + o.w <= c.x + c.w + 2.5 && (near(o.y + o.h, c.y) || near(c.y + c.h, o.y));
      // And a tall narrow one down the side of several rows is the table's margin.
      if (c.w < 40 && cells.filter((o) => near(o.x, c.x + c.w) && o.y >= c.y - 2.5 && o.y + o.h <= c.y + c.h + 2.5).length >= 3) continue;
      if (c.h <= 20 && (cells.filter((o) => across(o) && near(o.y + o.h, c.y)).length >= 3 || cells.filter((o) => across(o) && near(c.y + c.h, o.y)).length >= 3)) continue;
    }
    // An empty cell in a column of row headings or numbers (a heading over a group of rows, the cells under it left
    // empty) is
    // part of that heading, not a blank: the column has headings in several of its cells, and every row it holds
    // carries words in a cell further along.
    if (!ws.length && table) {
      const col = cells.filter((o) => sameCol(o, c));
      const said = (o: Box) => words.some((w) => inside(w, o) && /[\p{L}]{2}|^\d{1,3}\.?$/u.test(w.t));
      const worded = (o: Box) => cells.some((r) => r.y >= o.y - 2.5 && r.y + r.h <= o.y + o.h + 2.5 && r.x > o.x + o.w - 2.5 && said(r));
      if (col.length >= 4 && col.filter(said).length >= 3 && col.filter(said).length >= col.length * 0.15 && col.every(worded)) continue;
    }
    if (!ws.length && table) {
      // Named after its row: the words of the row's cells before it (a number, then what is checked), and its column.
      const row = cells.filter((o) => sameRow(o, c) && o.x < c.x && textOf(o)).sort((a, b) => a.x - b.x).map(textOf).join(' ').slice(0, 90);
      const head = cells.filter((o) => sameCol(o, c) && o.y > c.y && textOf(o)).sort((a, b) => a.y - b.y).map(textOf)[0] ?? '';
      const tick = c.w <= 60 && TICK_WORDS.test(head);
      found.push({ ...c, kind: tick ? 'tick' : 'box', label: [row, head].filter(Boolean).join(' – '), why: 'a table cell' });
      continue;
    }
    if (c.w < 24) continue;
    if (!ws.length) { found.push({ ...c, kind: 'box' }); continue; }
    const right = Math.max(...ws.map((w) => w.x + w.w));
    const colon = /[:：]$/.test(ws.reduce((a, w) => (w.x + w.w > a.x + a.w ? w : a)).t);
    // A cell with words over a column of blanks is the column's heading. (Not "Explanation: ........", with room
    // after its colon: that is written in as well.)
    const asks = colon && c.x + c.w - right >= 30;
    // (A blank with room to write in: the sliver between two tables is not one.)
    if (!asks && cells.some((o) => sameCol(o, c) && near(o.y + o.h, c.y) && o.h >= 9 && !words.some((w) => inside(w, o)))) continue;
    // Likewise over several blanks or a row of letter spaces that together lie under most of it.
    const underIt = cells.filter((o) => near(o.y + o.h, c.y) && o.h >= 9 && o.x >= c.x - 2.5 && o.x + o.w <= c.x + c.w + 2.5 && (!words.some((w) => inside(w, o) && /[\p{L}\p{N}]{3}/u.test(w.t)) || combs.some((k) => overlap(k, o) > area(k) * 0.6)));
    if (!asks && underIt.reduce((n, o) => n + o.w, 0) >= c.w * 0.6 && c.h <= 24) continue;
    // A cell with a caption along its top or its bottom edge (or both: "From" above, "YYYY" below) and clear room
    // beside it is written in: the box is that room. Words in the middle of a tall cell are a label, not a caption.
    // (A stroke read as a mark of punctuation on its own is not part of the caption.)
    const said = ws.filter((w) => /[\p{L}\p{N}]/u.test(w.t));
    if (!said.length) continue;
    // A cell with words and lines to write on inside it ("I certify that ________ is competent") is answered on
    // those lines (found below), not in the room left around its words.
    if (h.some((l) => l.y > c.y + 2.5 && l.y < c.y + c.h - 2.5 && l.x0 >= c.x - 2 && l.x1 <= c.x + c.w + 2 && l.x1 - l.x0 >= 30 && (l.q ?? 1) >= 0.9)) continue;
    const tops = said.map((w) => wordBox(w).y + w.h), bottoms = said.map((w) => wordBox(w).y);
    const marks = said.map((w) => [wordBox(w).y, wordBox(w).y + w.h] as [number, number]).sort((a, b) => a[0] - b[0]);
    const gaps: { y: number; h: number; where: 'under' | 'over' | 'between' }[] = [{ y: c.y, h: Math.min(...bottoms) - c.y, where: 'under' }, { y: Math.max(...tops), h: c.y + c.h - Math.max(...tops), where: 'over' }];
    for (let i = 0, top = marks[0][1]; i < marks.length; i++) { if (marks[i][0] > top + 1) gaps.push({ y: top, h: marks[i][0] - top, where: 'between' }); top = Math.max(top, marks[i][1]); }
    const mt = c.y + c.h - Math.max(...tops), mb = Math.min(...bottoms) - c.y;
    const gap = gaps.filter((g) => (g.where === 'under' ? mt <= 7 && g.h >= 10.5 : g.where === 'over' ? mb <= 7 && g.h >= 10.5 : mt <= 7 && mb <= 7 && g.h >= 14)).sort((a, b) => b.h - a.h)[0];
    // A cell lying over the headings of columns of blanks is a heading across them, whatever room it has.
    const heads = cells.filter((o) => near(o.y + o.h, c.y) && o.x >= c.x - 2.5 && o.x + o.w <= c.x + c.w + 2.5);
    if (heads.length >= 2 && heads.reduce((n, o) => n + o.w, 0) >= c.w * 0.8 && heads.every((o) => (words.some((w) => inside(w, o) && /[\p{L}]{3}/u.test(w.t)) || (look && look.ink(o, 0.12, 0.35) >= 0.008)) && cells.some((u) => sameCol(u, o) && near(u.y + u.h, o.y) && !words.some((w) => inside(w, u))))) continue;
    // A low cell with its captions along one line ("Pilot's name ...... Licence # ...... Aircraft type ......") is
    // written in beside each caption, the cell's whole height: the room from the end of one caption to the start of
    // the next. (Not a cell with tick boxes in it, nor a tall box with room under a caption in its corner.)
    {
      const one = said.every((w) => Math.abs(w.y - said[0].y) <= Math.max(2.5, said[0].h * 0.6));
      const under = gaps[0];
      const blanksOn = cells.some((o) => sameRow(o, c) && o.x > c.x && !squares.includes(o) && !words.some((w) => inside(w, o)));
      const ticked = [...squares, ...pictured].some((q) => overlap(q, c) > area(q) * 0.6) || ws.some((w) => TICK_CHARS.test(w.t));
      if (one && c.h <= 40 && !blanksOn && !ticked && !(under.h >= 10.5 && under.h >= c.h * 0.55)) {
        const parts: Word[][] = [];
        for (const w of ws.filter((x) => Math.abs(x.y - said[0].y) <= Math.max(2.5, said[0].h * 0.6)).sort((a, b) => a.x - b.x)) { const last = parts[parts.length - 1]; if (last && w.x - (last[last.length - 1].x + last[last.length - 1].w) <= 24) last.push(w); else parts.push([w]); }
        const rooms = parts.map((pt, i) => { const x0 = pt[pt.length - 1].x + pt[pt.length - 1].w + 4, x1 = i + 1 < parts.length ? parts[i + 1][0].x - 4 : c.x + c.w - 1.5; return { x: x0, w: x1 - x0, label: reading(pt), asks: /[:：]$/.test(pt[pt.length - 1].t) }; }).filter((r) => r.w >= 30);
        // (One caption in capitals with nothing after it is a heading.)
        // Nor is a cell over or under a row of several narrower cells: it spans a table's columns.
        const spans = (edge: (o: Box) => boolean) => cells.filter((o) => o !== c && edge(o) && o.x >= c.x - 2.5 && o.x + o.w <= c.x + c.w + 2.5 && o.w < c.w * 0.8).length >= 2;
        // Nor a cell in a row of headings, every cell of it worded ("Manoeuvre | Pass | Fail | Remarks"), unless its
        // caption asks with a colon.
        const mates = cells.filter((o) => o !== c && sameRow(o, c));
        const headRow = mates.length >= 2 && mates.every((o) => words.some((w) => inside(w, o))) && !rooms.some((r) => r.asks);
        const heading = headRow || (rooms.length === 1 && !/[a-z]/.test(rooms[0].label)) || spans((o) => near(o.y + o.h, c.y)) || spans((o) => near(o.y, c.y + c.h));
        if (rooms.length && !heading && rooms.reduce((n, r) => n + r.w, 0) >= c.w * 0.3 && parts[0][0].x - c.x < 40) {
          for (const r of rooms) found.push({ x: r.x, y: c.y + 0.5, w: r.w, h: c.h - 1, kind: 'box', label: r.label });
          continue;
        }
      }
    }
    if (c.h >= 20 && gap) { found.push({ x: c.x, y: gap.where === 'under' ? gap.y : gap.y + 1, w: c.w, h: gap.h - (gap.where === 'between' ? 2 : 1), kind: 'box' }); continue; }
    // "Company name: ........" in a box: the room after the words, when they end in a colon or the box stands alone.
    // (In a table row that has blanks further along, the cell is the row's label, colon or not.)
    //  Unless it asks for more: "Other: ........".)
    const more = /^(other|autres?|specify|describe|details?|comments?|remarks?|notes?)\b/i.test(reading(ws));
    const rowLabel = table && !more && cells.some((o) => sameRow(o, c) && o.x > c.x && !words.some((w) => inside(w, o)));
    // (Nor in a cell of tick boxes: the choices are the answer.)
    const choices = squares.some((q) => overlap(q, c) > area(q) * 0.6);
    if ((!table || colon || more) && !rowLabel && !choices && (colon || more || said.length <= 4) && c.x + c.w - right >= (colon ? 30 : 60) && c.h <= 40) found.push({ x: right + 4, y: c.y, w: c.x + c.w - right - 4, h: c.h, kind: 'box' });
  }
  // 3. Lines to write on, that are not the edge of a cell or box.
  const edge = (l: HL) => cells.some((c) => (Math.abs(c.y - l.y) <= 2 || Math.abs(c.y + c.h - l.y) <= 2) && Math.min(c.x + c.w, l.x1) - Math.max(c.x, l.x0) >= (l.x1 - l.x0) * 0.5);
  // A line to write on that something crosses (a pen stroke on a sample, a crease) comes in pieces: pieces level
  // with each other and close together are one line, unless a printed mark stands between them ("__ / __ / __").
  // (Strokes read as an "I", and typed underscores, are the line itself, not a mark between: a scan's text is often
  // not quite where its print is.)
  const free = h.filter((l) => !edge(l)).sort((a, b) => a.x0 - b.x0).map((l) => ({ ...l }));
  const whole: HL[] = [];
  for (const l of free) {
    const m = whole.find((o) => Math.abs(o.y - l.y) <= tol + 0.5 && l.x0 - o.x1 <= 14 && l.x0 >= o.x1 - 2
      && !words.some((w) => !/^[Il|!1_\[\]]+$|_{2,}/.test(w.t) && w.x + w.w / 2 > o.x1 && w.x + w.w / 2 < l.x0 && w.y <= l.y + 3 && w.y + w.h >= l.y)
      // (On a scan, the mark itself shows in the picture: ink in the gap, just over the line.)
      && !(look && l.x0 - o.x1 >= 3 && look.ink({ x: o.x1 + 0.5, y: l.y + 1.5, w: l.x0 - o.x1 - 1, h: 7 }, 0) > 0.04));
    if (m) { m.x1 = Math.max(m.x1, l.x1); if (l.q != null) m.q = Math.min(m.q ?? 1, l.q); } else whole.push(l);
  }
  for (const l of whole) {
    const len = l.x1 - l.x0;
    // (A short blank in the middle of a sentence, words on both sides of it, "as PF ____ as PNF ____", counts too.)
    const beside = (dir: -1 | 1) => words.some((w) => Math.abs(w.y - l.y) <= 4 && /[\p{L}]/u.test(w.t) && (dir < 0 ? Math.abs(w.x + w.w - l.x0) <= 12 : Math.abs(w.x - l.x1) <= 12));
    if (len < 30 && !(len >= 14 && beside(-1) && beside(1))) continue;
    // Words sitting on it: an underlined heading, not a blank.
    // (They cover it: one stray word on a long line does not make it a heading.)
    // On a scan the feet or the cross-strokes of a row of letters can run together into a "line": that one passes
    // through its words.
    // (On a scan, only words it was read for here count: the text a scan comes with may lie well off its print, and
    // the picture is checked for print on the line below.)
    const on = words.filter((w) => !(look && w.sure == null) && w.y + w.h >= l.y && w.y <= l.y + 8 && !/^[_\W]+$|_{2,}/.test(w.t)).reduce((sum, w) => sum + Math.max(0, Math.min(w.x + w.w, l.x1) - Math.max(w.x, l.x0)), 0);
    if (on > len * 0.45) continue;
    // A rule across the page with nothing beside it separates sections.
    if (len > page.w * 0.6 && !words.some((w) => Math.abs(w.y - l.y) <= 8 && w.x + w.w <= l.x0 + 2 && w.x + w.w >= l.x0 - 150)) continue;
    // On a scan, a ruled line has clear paper just above it; a "line" with print right on top of it is the feet
    // of a row of letters nobody could read.
    // (Print just under it with clear paper above is a caption under a real line: "Date ______" over "(dd/mm/yr)".)
    // (A line running through letters has print on both sides of it, as much as letters have.)
    const over = look?.ink({ x: l.x0 + 2, y: l.y + 1, w: len - 4, h: 2.5 }, 0) ?? 0;
    if (look && (over > 0.15 || (look.ink({ x: l.x0 + 2, y: l.y - 3.6, w: len - 4, h: 1.8 }, 0) > 0.3 && over > 0.12))) continue;
    // And a short one has clear paper over it for a line of writing: a stroke in a logo or a drawing has not.
    if (look && len < 80 && look.ink({ x: l.x0 + 1, y: l.y + 1.5, w: len - 2, h: 7 }, 0, 0.35) > 0.03) continue;
    const room = Math.min(48, ...h.filter((o) => o !== l && o.y > l.y + 2 && o.x0 < l.x1 && o.x1 > l.x0).map((o) => o.y - l.y - 2),
      ...words.filter((w) => w.y > l.y + 6 && w.x < l.x1 && w.x + w.w > l.x0).map((w) => wordBox(w).y - l.y - 1));
    // (A solid ruled line of some length may have a little less room than a line of writing wants.)
    if (room < 8 && !(room >= 7 && len >= 60 && (l.q ?? 1) >= 0.95)) continue;
    found.push({ x: l.x0, y: l.y + 0.5, w: len, h: Math.min(18, room), kind: 'line', room });
  }
  // 4. Typed underscores ("Date: ________") and tick-box characters.
  // (A typed blank is given the height of a line of writing; a scan's words are only as tall as its reading says.)
  for (const w of words) {
    const per = w.w / Math.max(1, [...w.t].length);
    // (On a scan, where the picture shows a line by the typed blank, the line stands: it is where the print is.)
    for (const m of w.t.matchAll(/_{4,}/g)) {
      // Where the run lies in the word: by the widths of its letters (an underscore is wider than most letters).
      const n = m[0].length, at = m.index!, off = glyphOffsets(w.t), all = off[off.length - 1] || 1;
      const [x, ww] = look ? [w.x + per * at, per * n] : [w.x + (w.w * off[at]) / all, (w.w * (off[at + n] - off[at])) / all];
      if (!(look && found.some((f) => f.kind === 'line' && !f.why && Math.abs(f.y - w.y) <= 4 && f.x < x + ww && f.x + f.w > x))) found.push({ x, y: w.y - 1, w: ww, h: look ? Math.max(12, w.h * 1.2) : Math.max(12, Math.min(18, w.h * 1.5)), kind: 'line', why: 'a typed blank' });
    }
    const chars = [...w.t];
    // The square is about as wide as it is printed: its own width when it stands alone, else a letter's height.
    chars.forEach((ch, i) => { if (TICK_CHARS.test(ch)) { const s = Math.max(6, Math.min(chars.length === 1 ? w.w : w.h * 0.8, 12)); found.push({ x: w.x + per * i, y: w.y - s * 0.1, w: s, h: s, kind: 'tick', why: 'a tick-box character' }); } });
  }
  // A tick box printed smaller than a fingertip can aim at is given room to tick, about its middle.
  for (const f of found) if (f.kind === 'tick' && Math.max(f.w, f.h) < 7.5) { const s = 7.5; f.x += f.w / 2 - s / 2; f.y += f.h / 2 - s / 2; f.w = s; f.h = s; }
  // Where two finds overlap, the first (tick boxes, then boxes, then lines) stays.
  const out: Found[] = [];
  // (What lies off the page, or hangs over its edge, is the scanner's lid or the desk, not the form.)
  for (const f of found) if (overlap(f, { x: 0, y: 0, w: page.w, h: page.h }) >= area(f) * 0.6 && !out.some((o) => overlap(o, f) > Math.min(area(o), area(f)) * 0.5)) out.push(f);
  // Two captions under one line or box, well apart ("City            Country"), are two answers: it is cut where
  // the second caption starts.
  return out.flatMap((f) => {
    if (f.kind === 'tick' || f.label || f.w < 100 || f.h > 40) return [f];
    const under = words.filter((w) => w.y + w.h <= f.y + 2 && w.y + w.h >= f.y - 14 && w.x >= f.x - 2 && w.x + w.w <= f.x + f.w + 2 && /[a-z]{3}/i.test(w.t)).sort((a, b) => a.x - b.x);
    const starts = under.filter((w, i) => i > 0 && w.x - (under[i - 1].x + under[i - 1].w) >= Math.max(40, f.w * 0.3) && w.x - f.x >= 40 && f.x + f.w - w.x >= 40).map((w) => w.x - 2);
    if (!starts.length) return [f];
    const stops = [f.x, ...starts, f.x + f.w];
    // Each is named after its own caption.
    return stops.slice(0, -1).map((x, i) => ({ ...f, x, w: stops[i + 1] - x - (i + 2 < stops.length ? 4 : 0), label: reading(under.filter((w) => w.x >= x - 1 && w.x < stops[i + 1] - 2)) }));
  });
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
const clean = (s: string) => s.replace(/_{2,}/g, ' ').replace(/[☐□❑❒⬜◻▢\uF06F\uF071\uF072\uF0A8\uF0FD\uF0FE]/gu, ' ').replace(/\s+/g, ' ').replace(/^[\s:.\-–]+|[\s:.\-–]+$/g, '').replace(/^[[|{]+(?=\w)/, '').trim();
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
    // A row of tick boxes: each box's words lie between it and the next box. Whether the words come before their
    // box ("Passed ☐ Failed ☐") or after it ("☐ Day ☐ Night") shows at the row's ends: words before the first box
    // and none after the last mean before.
    const row = others.filter((o) => o.kind === 'tick' && Math.abs(o.y + o.h / 2 - (b.y + b.h / 2)) <= Math.max(4, b.h * 0.6)).sort((a, c) => a.x - c.x);
    const prev = row.filter((o) => o.x < b.x).pop(), next = row.find((o) => o.x > b.x);
    const between = (lo: number, hi: number) => sameLine.filter((w) => w.x + w.w / 2 > lo && w.x + w.w / 2 < hi);
    const first = row[0] ?? b, last = row[row.length - 1] ?? b;
    const before = !!phrase(sameLine, first.x, -1, 12) && !phrase(sameLine, last.x + last.w, 1, 12);
    const left = phrase(between(prev ? prev.x + prev.w : -Infinity, b.x), b.x, -1, 30), right = phrase(between(b.x + b.w, next ? next.x : Infinity), b.x + b.w, 1, 30);
    return before ? left || right : right || left;
  }
  // In the same word as the underscores ("Date:______")?
  const own = words.find((w) => /_{4,}/.test(w.t) && w.x <= b.x + 1 && w.x + w.w >= b.x + b.w - 1 && Math.abs(w.y - b.y) <= 3);
  const ownLabel = own ? clean(own.t.split(/_{4,}/)[0]) : '';
  const left = phrase(sameLine.filter((w) => w !== own), b.x, -1, 40);
  if (ownLabel || left) return clean(`${left} ${ownLabel}`);
  // A label inside the top of the box ("Name" in the corner of a box), above it, or under a signature line.
  const top = words.filter((w) => w.x >= b.x - 4 && w.x < b.x + b.w && w.y >= b.y + b.h - 2 && w.y <= b.y + b.h + 16);
  const under = words.filter((w) => w.x >= b.x - 4 && w.x < b.x + b.w && w.y + w.h <= b.y + 2 && w.y + w.h >= b.y - 16);
  // (Words above that are the last line of a paragraph, running on past the box, are not its label when it has a
  // caption of its own underneath.)
  const runsOn = top.length > 0 && words.some((w) => !top.includes(w) && Math.abs(w.y - top[0].y) <= 2 && (w.x + w.w < b.x - 4 || w.x > b.x + b.w) && top.some((t) => Math.abs(t.x - (w.x + w.w)) <= 12 || Math.abs(w.x - (t.x + t.w)) <= 12));
  // Nor words above that stand further off than the caption underneath does.
  const nearer = top.length > 0 && under.length > 0 && b.y - Math.max(...under.map((w) => w.y + w.h)) < Math.min(...top.map((w) => w.y)) - (b.y + b.h) - 1;
  if (top.length && !(under.length && (runsOn || nearer))) return phrase(top, Math.min(...top.map((w) => w.x)), 1, 24);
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

/** One line captioned "Signature and Date" is two answers: the signature first, then the date at its far end, where
 *  a date is usually written a little past the line. (A scan may read "Signature" as "Sionatire" and the like.) */
function signAndDate(f: { b: Found; label: string }, page: { w: number }): { b: Found; label: string }[] {
  const m = /^(.*?)\b(s[il1][gqo]n(?:ature|atire|ed)?|s[il1][gqo]n\w*)\s*(?:and|&|\/|,)\s*(?:the\s*)?dated?\b/i.exec(f.label);
  if (!m || f.b.kind === 'tick' || f.b.w < 120) return [f];
  const { b } = f, cut = b.x + b.w * 0.68, h = Math.min(b.h, 20), who = m[1].trim();
  return [
    { b: { ...b, w: cut - b.x - 1, h, room: Math.min(b.room ?? 20, 20) }, label: `${who} signature`.trim() },
    { b: { ...b, x: cut + 1, w: Math.min(page.w - 4, b.x + b.w + 10) - cut - 1, h, room: undefined }, label: `${who} date`.trim() },
  ];
}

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
      const drawn = await p.shapes();
      let lines = [...drawn.lines];
      let words = p.textWords;
      let tol = 1;
      let dpi: number | null = null;
      let look: Look | undefined;
      let grain = 0;
      const ticks: Box[] = [], combs: Box[] = [];
      // The page as drawn, only when it has a scan (a page drawn on a computer is read from its lines alone), and
      // without its fillable fields: the boxes looked for are the form's own, not those already set up over them.
      const images = await p.images({ scansOnly: true, annotations: false });
      // A scan that could not be decoded leaves a gap in the picture: the page is reported as not read (to be checked
      // by eye), never taken as read with nothing missing. What could be read of it is still suggested.
      const undecoded = images.undecoded ? 'a picture on this page could not be decoded' : undefined;
      if (images.length) {
        dpi = images.sourceDpi;
        const cleaned: PageImage[] = [];
        // The picture is the page as a viewer shows it, drawn lines and all: the lines are read from it alone.
        // (The file's drawing instructions also hold lines nobody sees: clipped away, white, or off the page.)
        lines = [];
        tol = 1;
        look = lookAt(images[0]);
        for (const im of images) { const r = scanLines(im, p.w, im === images[0] ? look : lookAt(im)); lines.push(...r.lines); cleaned.push(r.clean); grain = Math.max(grain, r.grain); ticks.push(...r.ticks); combs.push(...r.combs); }
        if (!p.pdfWords && o.ocr !== false) {
          // Read with the lines taken out, then as scanned: a word only the second reading found is added, so a
          // label next to a line is not lost when taking the line out changed how the page was read.
          const a = (await ocrImages(cleaned, { sure: true })).words, b = (await ocrImages(images, { sure: true })).words;
          // Pale artwork behind the form (a watermark) is sometimes read as a word: only words printed in ink count.
          const read = [...a, ...b.filter((w) => /[a-z]{2}/i.test(w.t) && !a.some((x) => overlap(wordBox(x), wordBox(w)) > Math.min(area(wordBox(x)), area(wordBox(w))) * 0.3))];
          words = [...words, ...read.filter((w) => look!.inked(wordBox(w)))];
        }
      }
      // A page drawn on a computer may print its tick boxes as little pictures of a square.
      const pictured = images.length ? [] : await p.squares();
      // A crooked scan is straightened: its lines and words are turned level about the middle of the page, the
      // boxes are found and named there, and each box is then put back where it lies on the page as scanned.
      const lean = images.length ? skewOf(lines) : 0;
      const cx = p.w / 2, cy = p.h / 2;
      const level = Math.abs(lean) < 0.002;
      const flat = level ? lines : lines.map((l) => { const [x0, y0] = turn(l.x0, l.y0, cx, cy, -lean), [x1, y1] = turn(l.x1, l.y1, cx, cy, -lean); return { ...l, x0, y0, x1, y1 }; });
      const moved = <T extends Box>(b: T, a: number): T => { const [mx, my] = turn(b.x + b.w / 2, b.y + b.h / 2, cx, cy, a); return { ...b, x: mx - b.w / 2, y: my - b.h / 2 }; };
      const flatWords = level ? words : words.map((w) => moved(w, -lean));
      const boxes = findBoxes(flat, flatWords, p, tol, look && { grain, ticks: level ? ticks : ticks.map((b) => moved(b, -lean)), combs: level ? combs : combs.map((b) => moved(b, -lean)), shaded: (b) => look!.shaded(level ? b : moved(b, lean)), ink: (b, inset, depth, own) => look!.ink(level ? b : moved(b, lean), inset, depth, own), sides: (b, depth) => look!.sides(level ? b : moved(b, lean), depth) }, pictured, images.length ? [] : drawn.fills);
      const order = boxes.map((b) => ({ b: level ? b : moved(b, lean), label: labelFor(b, flatWords, boxes) })).flatMap((f) => signAndDate(f, p))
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
