// A check form to fill in with no signal, outside PTR (web/src/offline/importPdf.ts reads it back).
//
// An examiner downloads the form for one pilot while there is signal. It is the company's own page (or, for a form
// made in the app, a plain page with its questions), with a fillable box over each answer box of the first sign-off
// step, the pilot's details already filled in, and empty boxes to sign in. Any PDF app fills it in with no signal:
// Adobe Acrobat Reader, or Files / Markup on an iPad. Back at the office, Import reads the answers and the signatures
// back into the same screen as filling in on the iPad, where Validate checks them before anything is filed.
//
// What the import needs travels inside the file, in a hidden box (PTR_FORM): which form, version, pilot and binder
// item, when it was downloaded, an id that makes importing the same file twice file it once, and where each answer
// and signature box sits on which page. The server still checks everything again when the form is sent.
import {
  PDFDocument, PDFName, PDFString, PDFSignature, PDFCheckBox, PDFTextField, PDFDropdown, StandardFonts, TextAlignment, rgb,
  type PDFField, type PDFFont, type PDFPage,
} from 'pdf-lib';
import type { FieldDef } from './forms.js';
import { boxText, partName } from './formRules.js';
import { dropDangling, plainAppearances } from './formPdf.js';

export const META_FIELD = 'PTR_FORM';
/** Boxes a form without its own date or result question gets on the extra page, so those come back too. */
export const DATE_FIELD = 'PTR_DATE', PASS_FIELD = 'PTR_PASS', FAIL_FIELD = 'PTR_FAIL';
export interface Place { page: number; x: number; y: number; w: number; h: number }
export interface FillableMeta {
  kind: 'ptr-form'; t: number; v: number; p: number; pilot: string; form: string; item: number | null; c: string; at: string;
  /** Where each box was put in this file, signatures included (the import crops signatures from these). */
  places: Record<string, Place>;
  /** The keys of signature boxes, and who signs each. */
  sigs: Record<string, 'examiner' | 'candidate'>;
}

const A4: [number, number] = [595.28, 841.89];
const clean = (s: string) => s.replace(/[^\x20-\x7e\xa0-\xff–—‘’“”•\n]/g, '?');
const DATE_HINT: Record<string, string> = { 'dd/mm/yy': 'dd/mm/yy', 'dd/mm/yyyy': 'dd/mm/yyyy', long: 'dd/mm/yyyy' };

export async function fillablePdf(o: {
  original: Buffer | null; form: string; version: number; templateId: number; pilotId: number; pilot: string; itemId: number | null;
  fields: FieldDef[]; values: Record<string, string>; grades: string[]; clientId: string; issuedAt: string;
  /** The form has its own date of the check / its own result boxes. */
  ownDate: boolean; ownResult: boolean;
}): Promise<Buffer> {
  // The company's page, with its own fillable boxes taken off: new ones are put exactly where the template says.
  let doc: PDFDocument;
  if (o.original) {
    const src = await PDFDocument.load(o.original, { updateMetadata: false });
    const form = src.getForm();
    plainAppearances(form);
    const pages = src.getPages();
    for (const f of form.getFields()) {
      if (!(f instanceof PDFSignature)) continue;
      for (const w of f.acroField.getWidgets()) {
        const ref = src.context.getObjectRef(w.dict);
        for (const p of pages) { const annots = p.node.Annots(); if (!annots || !ref) continue; const i = annots.indexOf(ref); if (i !== undefined && i >= 0) annots.remove(i); }
      }
      form.acroForm.removeField(f.acroField);
    }
    try { form.flatten(); } catch { /* a box pdf-lib cannot draw: its page is copied as it is */ }
    await src.flush();
    dropDangling(src);
    doc = await PDFDocument.create();
    for (const p of await doc.copyPages(src, src.getPageIndices())) {
      // Widgets that survived flattening (an odd box) would keep the old fields' names: none come across.
      p.node.delete(PDFName.of('Annots'));
      doc.addPage(p);
    }
  } else doc = await PDFDocument.create();
  doc.setTitle(`${o.form} – ${o.pilot}`); doc.setProducer('PTR'); doc.setCreator('PTR');
  doc.setSubject(`Check form for ${o.pilot}. Fill it in, sign it, save it, and import it into PTR.`);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const form = doc.getForm();
  const places: Record<string, Place> = {};
  const sigs: Record<string, 'examiner' | 'candidate'> = {};

  const mine = o.fields.filter((f) => (f.step ?? 0) === 0);
  const pages = doc.getPages();
  const onPage = (f: FieldDef) => !!f.place && !!pages[f.place.page] && !!o.original;
  const made = new Map<string, PDFField>();
  const tip = (fld: PDFField, f: FieldDef) => {
    const hint = f.datePart ? ` (the ${f.datePart}, in figures)` : f.type === 'date' ? ` (date as ${DATE_HINT[f.dateStyle ?? 'dd/mm/yy']})` : f.type === 'signature' ? ' (sign here)' : '';
    fld.acroField.dict.set(PDFName.of('TU'), PDFString.of(clean(`${f.label}${f.required ? ' *' : ''}${hint}`).slice(0, 200)));
  };
  /** A fillable box for one answer, at r on page pg (a repeat of a box adds another place to the same field). */
  function put(f: FieldDef, pg: PDFPage, pageNo: number, r: { x: number; y: number; w: number; h: number }) {
    if (f.type === 'signature') { places[f.key] = { page: pageNo, ...r }; sigs[f.key] = f.signer === 'candidate' ? 'candidate' : 'examiner'; return; }
    // A date printed as three blanks: a box for each (web/src/offline/importPdf.ts puts the date back together).
    const key = f.partOf ? partName(f.partOf, f.datePart ?? 'day') : f.copyOf ?? f.key;
    const base = f.partOf ? f : mine.find((x) => x.key === key) ?? f;
    const opts = { x: r.x, y: r.y, width: Math.max(4, r.w), height: Math.max(4, r.h), font, borderWidth: 0, backgroundColor: rgb(0.91, 0.95, 1) };
    let fld = made.get(key);
    const v = o.values[key];
    if (!fld) {
      if (base.type === 'checkbox') {
        const c = form.createCheckBox(key); fld = c;
        c.addToPage(pg, { ...opts, borderWidth: 0.8, borderColor: rgb(0.35, 0.45, 0.6) });
      } else if ((base.type === 'select' || base.type === 'grade') && (base.type === 'grade' ? o.grades : base.options ?? []).length) {
        const d = form.createDropdown(key); fld = d;
        d.addOptions(['', ...(base.type === 'grade' ? o.grades : base.options!)].map(clean));
        d.addToPage(pg, opts);
        d.setFontSize(Math.max(6, Math.min(10, r.h - 4)));
        if (v) { try { d.select(clean(v)); } catch { /* not one of the choices */ } }
      } else {
        const t = form.createTextField(key); fld = t;
        if (base.type === 'textarea') t.enableMultiline();
        t.addToPage(pg, opts);
        const bt = boxText(o.fields, base);
        t.setFontSize(base.type === 'textarea' ? Math.min(9, bt.size) : bt.size);
        if (bt.center) t.setAlignment(TextAlignment.Center);
        if (v) t.setText(clean(v));
      }
      tip(fld, base);
      made.set(key, fld);
      places[key] = { page: pageNo, ...r };
    } else {
      // The same answer shown again elsewhere on the form.
      if (fld instanceof PDFCheckBox) fld.addToPage(pg, { ...opts, borderWidth: 0.8, borderColor: rgb(0.35, 0.45, 0.6) });
      else if (fld instanceof PDFTextField || fld instanceof PDFDropdown) fld.addToPage(pg, opts);
    }
  }

  // On the page: every box of the first step that has a place there.
  for (const f of mine) if (onPage(f)) put(f, pages[f.place!.page], f.place!.page, f.place!);

  // The rest on extra pages: questions with no place on the page (or every question of a form made in the app),
  // and the date and result when the form has no question of its own for them.
  const rest = mine.filter((f) => !onPage(f) && !f.copyOf && !f.partOf);
  const extra: { label: string; field: FieldDef }[] = [
    ...(o.ownDate ? [] : [{ label: 'Date of the check', field: { key: DATE_FIELD, label: 'Date of the check', type: 'date', required: true, dateStyle: 'dd/mm/yyyy' } as FieldDef }]),
    ...rest.filter((f) => f.type !== 'signature').map((f) => ({ label: f.label, field: f })),
    ...(o.ownResult ? [] : [
      { label: 'Result: Pass', field: { key: PASS_FIELD, label: 'Pass', type: 'checkbox', required: false } as FieldDef },
      { label: 'Result: Not passed', field: { key: FAIL_FIELD, label: 'Not passed', type: 'checkbox', required: false } as FieldDef },
    ]),
  ];
  const sigRest = rest.filter((f) => f.type === 'signature');
  if (extra.length || sigRest.length || !o.original) {
    let page = doc.addPage(A4); let y = 790;
    const head = (cont: boolean) => {
      page.drawText(clean(`${o.form}${cont ? ' (continued)' : ''}`).slice(0, 80), { x: 42, y, size: 15, font: bold }); y -= 20;
      page.drawText(clean(`Pilot: ${o.pilot}`), { x: 42, y, size: 10, font }); y -= 14;
      page.drawText(o.original ? 'Answers that have no box on the form' : 'Fill in each box, sign below, save, then import it into PTR.', { x: 42, y, size: 9, font, color: rgb(0.35, 0.35, 0.35) }); y -= 22;
    };
    head(false);
    const room = (h: number) => { if (y - h < 60) { page = doc.addPage(A4); y = 790; head(true); } };
    for (const { label, field } of extra) {
      const h = field.type === 'textarea' ? 54 : field.type === 'checkbox' ? 14 : 18;
      room(h + 8);
      const lines = wrap(clean(`${label}${field.required ? ' *' : ''}`), bold, 9, 200);
      lines.slice(0, 3).forEach((l, i) => page.drawText(l, { x: 42, y: y - 12 - i * 11, size: 9, font: bold }));
      const r = { x: 260, y: y - h, w: field.type === 'checkbox' ? 14 : 290, h };
      put(field, page, doc.getPageCount() - 1, r);
      if (field.type === 'date') page.drawText(DATE_HINT[field.dateStyle ?? 'dd/mm/yy'], { x: 260 + 290 + 4, y: y - 12, size: 6, font, color: rgb(0.45, 0.45, 0.45) });
      y -= Math.max(h, lines.length * 11 + 4) + 10;
    }
    // Signature boxes: drawn with a frame just outside the box, so the box itself is blank paper to sign on.
    const signBoxes: FieldDef[] = o.original ? sigRest : (sigRest.length ? sigRest : [{ key: 'examiner_signature', label: 'Examiner signature', type: 'signature', signer: 'examiner', required: true } as FieldDef]);
    for (const f of signBoxes) {
      room(90);
      page.drawText(clean(`${f.label}${f.required ? ' *' : ''}`), { x: 42, y: y - 12, size: 9, font: bold });
      const r = { x: 42, y: y - 86, w: 260, h: 66 };
      page.drawRectangle({ x: r.x - 2, y: r.y - 2, width: r.w + 4, height: r.h + 4, borderColor: rgb(0.35, 0.45, 0.6), borderWidth: 0.8 });
      put(f, page, doc.getPageCount() - 1, r);
      y -= 100;
    }
  }

  // What the import needs, in a box nobody sees.
  const meta: FillableMeta = { kind: 'ptr-form', t: o.templateId, v: o.version, p: o.pilotId, pilot: o.pilot, form: o.form, item: o.itemId, c: o.clientId, at: o.issuedAt, places, sigs };
  const m = form.createTextField(META_FIELD);
  m.enableReadOnly();
  m.setText(JSON.stringify(meta));
  m.addToPage(doc.getPage(0), { x: 0, y: 0, width: 1, height: 1, hidden: true, borderWidth: 0 });
  form.updateFieldAppearances(font);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

function wrap(t: string, font: PDFFont, size: number, max: number): string[] {
  const out: string[] = []; let cur = '';
  for (const w of t.split(/\s+/)) { const n = cur ? `${cur} ${w}` : w; if (font.widthOfTextAtSize(n, size) > max && cur) { out.push(cur); cur = w; } else cur = n; }
  if (cur) out.push(cur);
  return out;
}
