// The words printed on a blank form, read once with pdf.js, and what they say about its boxes:
//  - a tick box with no name of its own ("Check Box12") is named by the word printed beside it ("Passed");
//  - a date box over printed day/month/year slots ("__/__/__" with "(dd/mm/yr)" under it) gets its answer written
//    into those slots, in that order and style, instead of "Dec 7, 2026" across the slashes.
import type { DateStyle } from './formRules.js';

export interface Glyph { s: string; x: number; y: number; w: number }
export interface Place { page: number; x: number; y: number; w: number; h: number }

/** Every piece of printed text on each page, in page points (origin bottom-left). Pages with no text give []. */
export async function pageGlyphs(pdf: Buffer): Promise<Glyph[][]> {
  const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = lib.getDocument({ data: new Uint8Array(pdf), isOffscreenCanvasSupported: false, isImageDecoderSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 } as any);
  const doc = await task.promise;
  try {
    const out: Glyph[][] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const tc = await (await doc.getPage(n)).getTextContent();
      out.push((tc.items as any[]).filter((i) => typeof i.str === 'string' && i.str.trim()).map((i) => ({ s: i.str as string, x: i.transform[4] as number, y: i.transform[5] as number, w: i.width as number })));
    }
    return out;
  } finally { await task.destroy(); }
}

/** A field name that says nothing about the box: "Check Box12", "Text58", "Field 3". */
export const genericName = (label: string) => /^(check\s*box|checkbox|cb|box|text|field|button|radio)\s*\d+$/i.test(label.trim());

/** The word printed just left of a tick box on its line (else just right of it): what the box is for. */
export function wordBeside(glyphs: Glyph[], p: Place): string | null {
  const line = glyphs.filter((g) => Math.abs(g.y - p.y) <= Math.max(4, p.h * 0.6) && /[a-z]{2}/i.test(g.s));
  const left = line.filter((g) => g.x + g.w <= p.x + 2 && p.x - (g.x + g.w) < 25).sort((a, b) => b.x + b.w - (a.x + a.w))[0];
  const right = line.filter((g) => g.x >= p.x + p.w - 2 && g.x - (p.x + p.w) < 25).sort((a, b) => a.x - b.x)[0];
  const g = left ?? right;
  if (!g) return null;
  // The last words before the box (or the first after it): "Competency Check Passed" -> "Passed" is enough.
  const words = g.s.replace(/[_:□☐]+/g, ' ').trim().split(/\s+/);
  const w = left ? words.slice(-2).join(' ') : words.slice(0, 2).join(' ');
  return w.length >= 2 ? w.slice(0, 60) : null;
}

const HINT = /dd\s*\/\s*mm\s*\/\s*(yyyy|yy|yr)\b/i;
const SEP = /^\s*[/|Il]_*\s*$/;   // a slash as forms print it (some fonts come out as "I" or "l")

/** How the form prints this date box: its "(dd/mm/yy)" hint just under or in the box, and the two slashes inside it
 *  that divide it into day, month and year (cuts: their x). Nothing when the form shows neither. */
export function dateSlots(glyphs: Glyph[], p: Place): { style?: DateStyle; cuts?: [number, number] } {
  const overlaps = (g: Glyph) => g.x < p.x + p.w && g.x + g.w > p.x;
  const hint = glyphs.find((g) => HINT.test(g.s) && overlaps(g) && g.y >= p.y - 16 && g.y <= p.y + p.h + 2);
  const style: DateStyle | undefined = hint ? (HINT.exec(hint.s)![1].toLowerCase() === 'yyyy' ? 'dd/mm/yyyy' : 'dd/mm/yy') : undefined;
  const seps = glyphs.filter((g) => (hint || g.s.includes('/')) && SEP.test(g.s) && g.x > p.x + 4 && g.x < p.x + p.w - 4 && g.y >= p.y - 4 && g.y <= p.y + p.h + 3)
    .map((g) => g.x).sort((a, b) => a - b);
  const cuts = seps.length === 2 && seps[1] - seps[0] > 8 ? [seps[0], seps[1]] as [number, number] : undefined;
  return { ...(style ? { style } : {}), ...(cuts ? { cuts } : {}) };
}
