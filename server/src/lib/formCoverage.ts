// The page-by-page check of a form made from a PDF: is every box on every page set up?
//
// Two independent readings of the blank form are compared, page by page:
// - the fields the form has (the PDF's own fillable fields, and boxes an admin drew or kept), and
// - the answer boxes the page itself shows: its drawn lines and boxes, and, for a scan or a form saved as a
//   picture, the lines and squares seen in the picture (lib/formDetect.ts). This reading knows nothing about the
//   PDF's fields, so a box the PDF's author forgot to make fillable still turns up here.
//
// A page passes when every box seen on it is a field, or an admin has said it is not an answer box, and the page
// has at least one field, or an admin has said there is nothing to fill in on it (an instructions page). A page
// that could not be read at all passes only when an admin has looked at it and said so. A form cannot be published
// until every page passes (routes/forms.ts), so a form is never in use with part of it left out.
//
// This file imports nothing, so the editor in the web app runs the very same check while the admin works.

export interface Rect { x: number; y: number; w: number; h: number }
export interface SeenBox { key: string; label: string; type: string; place: Rect & { page: number }; why?: string }
export interface PageSeen { boxes: SeenBox[]; scanned: boolean; dpi: number | null; words: number; lines: number; error?: string }
/** What an admin has decided about a page: boxes that are not answer boxes, and "this page is complete as it is". */
export interface PageReview { ok?: boolean; dismissed?: number[][] }
export interface Review { pages?: Record<string, PageReview> }
export type PageState = 'ok' | 'open' | 'empty' | 'unread';
export interface PageCheck {
  page: number; state: PageState; fields: number; seen: number;
  /** Boxes seen on the page that are neither fields nor set aside. */
  open: SeenBox[];
  scanned: boolean; dpi: number | null; confirmed: boolean;
  /** One plain sentence on where the page stands. */
  say: string;
}

/** A picture of a page below this many dots per inch looks soft on a tablet (print is 300). */
export const SOFT_DPI = 200;

const overlap = (a: Rect, b: Rect) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
};
/** Two boxes are the same box when they share a third of the smaller one. */
export const sameBox = (a: Rect, b: Rect) => overlap(a, b) > Math.min(a.w * a.h, b.w * b.h) * 0.3;
const rectOf = (d: number[]): Rect => ({ x: d[0], y: d[1], w: d[2], h: d[3] });
export const dismissalOf = (b: Rect): number[] => [b.x, b.y, b.w, b.h].map((n) => Math.round(n * 10) / 10);

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Where each page of the form stands. `seen` is null when the form has not been looked at yet. */
export function checkPages(pages: number, seen: PageSeen[] | null, fields: { place?: Rect & { page: number } }[], review: Review | null | undefined): PageCheck[] {
  const out: PageCheck[] = [];
  for (let i = 0; i < pages; i++) {
    const s = seen?.[i];
    const r = review?.pages?.[String(i)] ?? {};
    const mine = fields.filter((f) => f.place?.page === i).map((f) => f.place!);
    const set = (r.dismissed ?? []).map(rectOf);
    const open = (s?.boxes ?? []).filter((b) => !mine.some((p) => sameBox(p, b.place)) && !set.some((p) => sameBox(p, b.place)));
    const base = { page: i, fields: mine.length, seen: s?.boxes.length ?? 0, open, scanned: !!s?.scanned, dpi: s?.dpi ?? null, confirmed: !!r.ok };
    if (!s || s.error) {
      if (r.ok) out.push({ ...base, state: 'ok', say: `${n(mine.length, 'box', 'boxes')} set up. The app could not read this page itself; an admin checked it by eye.` });
      else out.push({ ...base, state: 'unread', say: `The app could not read this page${s?.error ? ` (${s.error})` : ''}, so it cannot tell whether every box is set up. Check it by eye, then confirm.` });
      continue;
    }
    if (open.length) { out.push({ ...base, state: 'open', say: `${n(mine.length, 'box', 'boxes')} set up; ${n(open.length, 'more box', 'more boxes')} seen on the page ${open.length === 1 ? 'is' : 'are'} not set up.` }); continue; }
    if (!mine.length && !r.ok) {
      out.push({ ...base, state: 'empty', say: s.words || s.lines ? 'No boxes are set up on this page, and none were found. If there is nothing to fill in on it (instructions, say), confirm that; otherwise draw its boxes.' : 'This page looks blank. Confirm there is nothing to fill in on it.' });
      continue;
    }
    out.push({ ...base, state: 'ok', say: mine.length ? `${n(mine.length, 'box', 'boxes')} set up${base.seen ? '; every box seen on the page is covered' : ''}.` : 'Nothing to fill in on this page (confirmed by an admin).' });
  }
  return out;
}

/** Why the form cannot be published yet, as sentences; empty when every page passes. */
export function coverageProblems(checks: PageCheck[]): string[] {
  return checks.filter((c) => c.state !== 'ok').map((c) =>
    c.state === 'open' ? `Page ${c.page + 1}: ${n(c.open.length, 'box', 'boxes')} seen on the page ${c.open.length === 1 ? 'is' : 'are'} not set up.`
      : c.state === 'empty' ? `Page ${c.page + 1} has no boxes set up.`
      : `Page ${c.page + 1} could not be read and has not been checked by eye.`);
}

/** Pages that are soft pictures, for a warning: "pages 1 to 6 are pictures at 150 dpi". */
export function softPages(seen: PageSeen[] | null): { pages: number[]; dpi: number } | null {
  const soft = (seen ?? []).map((s, i) => ({ i, s })).filter(({ s }) => s.scanned && s.dpi != null && s.dpi < SOFT_DPI);
  return soft.length ? { pages: soft.map((x) => x.i), dpi: Math.min(...soft.map((x) => x.s.dpi!)) } : null;
}
