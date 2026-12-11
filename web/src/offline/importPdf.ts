// A check form filled in outside PTR, read back in (server/src/lib/formFillable.ts makes the file).
//
// The examiner downloaded the form for one pilot, filled it in and signed it in a PDF app with no signal, and saved
// it. Here: which form and pilot it is (the hidden PTR_FORM box), every answer from its boxes, and each signature,
// cut out of the page where its box is. A signature is whatever was drawn in the box that the blank form does not
// have there, so it works whether the app kept the drawing as a mark on the page or flattened it into the page.
// Nothing is filed here: the answers go into the usual form screen, where Validate checks them first.
import type { FormField } from '../types';
import { openPdf } from '../pdf';
import { parseDate, partName, withDatePart } from '../../../server/src/lib/formRules';

export const META_FIELD = 'PTR_FORM', DATE_FIELD = 'PTR_DATE', PASS_FIELD = 'PTR_PASS', FAIL_FIELD = 'PTR_FAIL';
interface Place { page: number; x: number; y: number; w: number; h: number }
export interface FillableMeta {
  kind: 'ptr-form'; t: number; v: number; p: number; pilot: string; form: string; item: number | null; c: string; at: string;
  places: Record<string, Place>; sigs: Record<string, 'examiner' | 'candidate'>;
}
export interface FilledPdf {
  name: string; data: ArrayBuffer; meta: FillableMeta;
  /** Each box's answer as the file has it: text, or true / false for a tick box. */
  raw: Record<string, string | boolean>;
  /** When it was filled in: when the PDF app last saved it (never later than now, never before the download). */
  filledAt: string;
}

export class ImportError extends Error {}

/** Opens the file and reads which form it is and what was written in it. */
export async function readFilled(file: File): Promise<FilledPdf> {
  if (file.size > 30 * 1024 * 1024) throw new ImportError('This file is too large to be a check form.');
  const data = await file.arrayBuffer();
  const { PDFDocument, PDFTextField, PDFCheckBox, PDFDropdown, PDFOptionList, PDFRadioGroup } = await import('pdf-lib');
  let doc: import('pdf-lib').PDFDocument;
  try { doc = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false }); }
  catch { throw new ImportError('This file could not be opened as a PDF.'); }
  const form = doc.getForm();
  const raw: Record<string, string | boolean> = {};
  let meta: FillableMeta | null = null;
  for (const f of form.getFields()) {
    const n = f.getName();
    try {
      if (f instanceof PDFTextField) {
        const v = f.getText() ?? '';
        if (n === META_FIELD) { try { meta = JSON.parse(v); } catch { /* damaged */ } } else raw[n] = v;
      } else if (f instanceof PDFCheckBox) raw[n] = f.isChecked();
      else if (f instanceof PDFDropdown || f instanceof PDFOptionList) raw[n] = f.getSelected()[0] ?? '';
      else if (f instanceof PDFRadioGroup) raw[n] = f.getSelected() ?? '';
    } catch { /* an odd box: left out, and Validate will ask for it */ }
  }
  if (!meta || meta.kind !== 'ptr-form' || !meta.t || !meta.p || !meta.c) {
    throw new ImportError(form.getFields().length
      ? 'This PDF was not downloaded from PTR. Download the form from the pilot\'s check form page, fill that one in, and import it.'
      : 'This PDF has no form boxes left: it was probably saved as a flattened copy or printed to PDF. Open the file you filled in and save it again (in Adobe Acrobat Reader: Share, Save a copy), then import that.');
  }
  // When it was filled in: when the app saved it, if it says so; otherwise when the file was last changed.
  const now = Date.now(), from = Date.parse(meta.at) || 0;
  const mod = doc.getModificationDate()?.getTime();
  const ok = (ms: number | undefined) => ms != null && Number.isFinite(ms) && ms > from + 60_000 && ms <= now + 60_000;
  const at = ok(mod) ? mod! : ok(file.lastModified) ? file.lastModified : now;
  return { name: file.name, data, meta, raw, filledAt: new Date(Math.min(at, now)).toISOString() };
}

/** The answers in the form's own terms: dates as YYYY-MM-DD, choices as one of the choices, tick boxes as true or
 *  false. An answer that cannot be read as what the box needs is kept as written, so Validate shows it. */
export function answersOf(fields: FormField[], raw: Record<string, string | boolean>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if ((f.step ?? 0) !== 0 || f.type === 'signature' || f.copyOf) continue;
    const v = raw[f.key];
    if (v === undefined) continue;
    if (f.type === 'checkbox') { out[f.key] = v === true || (typeof v === 'string' && /^(yes|on|true|x|1)$/i.test(v.trim())); continue; }
    const s = String(v === true ? 'Yes' : v === false ? '' : v).trim();
    if (!s) continue;
    // A date printed as three blanks comes back as three boxes: the day in this one, the month and year beside it.
    const month = raw[partName(f.key, 'month')], year = raw[partName(f.key, 'year')];
    if (f.type === 'date' && f.datePart === 'day' && (month !== undefined || year !== undefined)) {
      let d = withDatePart('', 'day', s);
      d = withDatePart(d, 'month', String(month ?? ''));
      out[f.key] = withDatePart(d, 'year', String(year ?? '')) || s;
      continue;
    }
    if (f.type === 'date') { out[f.key] = parseDate(s) ?? s; continue; }
    if (f.type === 'select' && f.options) { out[f.key] = f.options.find((o) => o.toLowerCase() === s.toLowerCase()) ?? s; continue; }
    out[f.key] = s;
  }
  return out;
}

/** Each signature drawn in the file, by its box: a PNG of the ink only, cut to the ink. Boxes left empty are left
 *  out. blank: the blank form of this version, to tell the form's own print from what was drawn. */
export async function signaturesOf(f: FilledPdf, blank: string | ArrayBuffer | null): Promise<Record<string, string>> {
  const keys = Object.keys(f.meta.sigs).filter((k) => f.meta.places[k]);
  if (!keys.length) return {};
  const doc = await openPdf(f.data);
  const base = blank ? await openPdf(blank).catch(() => null) : null;
  const SCALE = 3;
  const rendered = new Map<string, Promise<{ ctx: CanvasRenderingContext2D; vp: { convertToViewportPoint: (x: number, y: number) => number[] } } | null>>();
  const render = (d: Awaited<ReturnType<typeof openPdf>>, n: number, tag: string) => {
    const k = `${tag}${n}`;
    if (!rendered.has(k)) rendered.set(k, (async () => {
      if (n >= d.numPages) return null;
      const page = await d.getPage(n + 1);
      const vp = page.getViewport({ scale: SCALE });
      const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, canvas: c, viewport: vp } as any).promise;
      return { ctx, vp };
    })());
    return rendered.get(k)!;
  };
  const out: Record<string, string> = {};
  for (const k of keys) {
    const pl = f.meta.places[k];
    const got = await render(doc, pl.page, 'f');
    if (!got) continue;
    // A little past the box: a signature often runs over its edges.
    const padX = pl.w * 0.06, padY = pl.h * 0.2;
    const [a, b] = got.vp.convertToViewportPoint(pl.x - padX, pl.y - padY), [c, d] = got.vp.convertToViewportPoint(pl.x + pl.w + padX, pl.y + pl.h + padY);
    const x0 = Math.max(0, Math.floor(Math.min(a, c))), y0 = Math.max(0, Math.floor(Math.min(b, d)));
    const w = Math.min(got.ctx.canvas.width - x0, Math.ceil(Math.abs(c - a))), h = Math.min(got.ctx.canvas.height - y0, Math.ceil(Math.abs(d - b)));
    if (w < 4 || h < 4) continue;
    const img = got.ctx.getImageData(x0, y0, w, h);
    const under = base ? await render(base, pl.page, 'b') : null;
    const bg = under ? under.ctx.getImageData(x0, y0, w, h) : null;
    const lum = (p: Uint8ClampedArray, i: number) => 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
    let n = 0, minX = w, minY = h, maxX = -1, maxY = -1;
    const ink = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const L = lum(img.data, i);
      if (L > 190) continue;
      if (bg && lum(bg.data, i) - L < 70) continue; // printed on the blank form too
      ink[y * w + x] = 1; n++;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    // A few stray dots or a ruled line are not a signature.
    if (n < Math.max(40, w * h * 0.002) || maxX - minX < w * 0.08) continue;
    const pad = 4;
    const cw = maxX - minX + 1 + 2 * pad, ch = maxY - minY + 1 + 2 * pad;
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    const cx = cv.getContext('2d')!;
    const o = cx.createImageData(cw, ch);
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      if (!ink[y * w + x]) continue;
      const i = (y * w + x) * 4, j = ((y - minY + pad) * cw + (x - minX + pad)) * 4;
      o.data[j] = img.data[i]; o.data[j + 1] = img.data[i + 1]; o.data[j + 2] = img.data[i + 2]; o.data[j + 3] = 255;
    }
    cx.putImageData(o, 0, 0);
    out[k] = cv.toDataURL('image/png');
  }
  return out;
}

/** A file picked on one pilot's page that belongs to another: held here while that pilot's page opens. */
let pending: File | null = null;
export const holdImport = (f: File) => { pending = f; };
export const takeImport = () => { const f = pending; pending = null; return f; };
