// A form's page cut into its parts: the columns of boxes that line up (a table's Mark column, rows 1 to 30), so the
// editor can show a page as a few parts and change a whole column at once.
import type { FormField } from '../types';

/** The boxes lined up with this one on its page: same kind, same left edge and width (a table's column). */
function columnOf(fields: FormField[], f: FormField): FormField[] {
  const p = f.place;
  if (!p || f.copyOf || f.partOf) return [];
  return fields.filter((x) => x.place && x.place.page === p.page && x.type === f.type && !x.copyOf && !x.partOf
    && Math.abs(x.place.x - p.x) < 3 && Math.abs(x.place.w - p.w) < 3 && Math.abs(x.place.h - p.h) < Math.max(3, p.h * 0.5));
}
/** The column a box belongs to, as the page's parts cut it (so a box is in one column only, and picking a part or a box
 *  of it gives the same boxes). Worked out once per page for each version of the fields. */
const partsCache = new WeakMap<FormField[], Map<number, FormField[][]>>();
export function columnFor(fields: FormField[], f: FormField): FormField[] {
  if (!f.place) return [];
  let byPage = partsCache.get(fields);
  if (!byPage) partsCache.set(fields, byPage = new Map());
  let cols = byPage.get(f.place.page);
  if (!cols) byPage.set(f.place.page, cols = partsOf(fields, f.place.page).cols);
  return cols.find((c) => c.some((x) => x.key === f.key)) ?? [];
}
/** The box in `key`'s column that sits on the same row as `target` (row 7's Mark for row 7's Comments). */
export function onRowOf(fields: FormField[], key: string, target: FormField): string {
  const ref = fields.find((x) => x.key === key);
  const col = ref ? columnFor(fields, ref) : [];
  if (col.length < 2 || !target.place) return key;
  const t = target.place, mid = (q: NonNullable<FormField['place']>) => q.y + q.h / 2;
  return [...col].sort((a, b) => Math.abs(mid(a.place!) - mid(t)) - Math.abs(mid(b.place!) - mid(t)))[0].key;
}
/** A page cut into its parts: each column of 3 or more boxes (a table's Mark column, rows 1 to 30) is one part, top to
 *  bottom, and the boxes in no column are "other boxes". A part is changed at once from its top box with "All N". */
export function partsOf(fields: FormField[], page: number): { cols: FormField[][]; rest: FormField[] } {
  const top = (a: FormField, b: FormField) => (b.place!.y + b.place!.h) - (a.place!.y + a.place!.h) || a.place!.x - b.place!.x;
  const onPage = fields.filter((f) => f.place?.page === page).sort(top);
  const used = new Set<string>(); const cols: FormField[][] = [];
  for (const f of onPage) {
    if (used.has(f.key)) continue;
    const c = columnOf(fields, f).filter((x) => !used.has(x.key)).sort(top);
    if (c.length >= 3) { cols.push(c); c.forEach((x) => used.add(x.key)); }
  }
  const row = (c: FormField[]) => Math.round((c[0].place!.y + c[0].place!.h) / 12);
  cols.sort((a, b) => row(b) - row(a) || a[0].place!.x - b[0].place!.x);
  return { cols, rest: onPage.filter((f) => !used.has(f.key)) };
}
/** A column's name from its boxes' names: "Simulator session 1–5: date" when only a number changes, "Mark column" when
 *  the rows end the same way ("1. Take-off: mark", "2. Landing: mark"), else the top name and how many more. */
export function partName(col: FormField[]): { name: string; span?: string } {
  const ls = col.map((f) => f.label);
  let pre = ls.reduce((a, l) => { let i = 0; while (i < a.length && a[i] === l[i]) i++; return a.slice(0, i); });
  let suf = ls.reduce((a, l) => { let i = 0; while (i < a.length && a[a.length - 1 - i] === l[l.length - 1 - i]) i++; return a.slice(a.length - i); });
  while (/\d$/.test(pre)) pre = pre.slice(0, -1);
  while (/^\d/.test(suf)) suf = suf.slice(1);
  const mids = ls.map((l) => l.slice(pre.length, l.length - suf.length));
  if (mids.every((m) => /^\d+$/.test(m))) return { name: `${pre}${mids[0]}–${mids[mids.length - 1]}${suf}`.trim() };
  const span = `“${ls[0]}” to “${ls[ls.length - 1]}”`;
  const end = suf.replace(/^[^A-Za-z0-9]+/, '').trim();
  if (end.length >= 3 && /^[^A-Za-z0-9]/.test(suf)) return { name: `${end[0].toUpperCase()}${end.slice(1)} column`, span };
  return { name: `${ls[0]} and ${ls.length - 1} more below`, span: `down to “${ls[ls.length - 1]}”` };
}
/** The way most of a column's boxes are set up: the box to show for the part, and how many boxes differ from it. */
export function usualOf(col: FormField[]): { f: FormField; odd: number } {
  let best = col[0], most = 0;
  for (const f of col) { const n = col.filter((x) => sameAs(x, f)).length; if (n > most) { most = n; best = f; } }
  return { f: best, odd: col.length - most };
}

/** Set up the same way: what the picked-box sentence changes, so "differs" means a word there would read differently. */
const sameAs = (a: FormField, b: FormField) => a.type === b.type && !!a.required === !!b.required && (a.step ?? 0) === (b.step ?? 0)
  && (a.bind ?? '') === (b.bind ?? '') && (a.signer ?? '') === (b.signer ?? '') && !!a.requiredIf === !!b.requiredIf && (a.format ?? '') === (b.format ?? '');
