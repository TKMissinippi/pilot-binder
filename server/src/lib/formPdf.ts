// Check forms made from the company's own blank PDF forms (form wizard, phase 6).
//
// Reading: a blank PDF that already has fillable fields (AcroForm) is read with pdf-lib: each field's name, tooltip,
// kind (text, multi-line text, checkbox, radio group, drop-down, signature box) and where it sits on which page.
// That becomes the template's field list, which an admin then names, marks required and publishes.
//
// Filling: the answers are written into the original PDF's own fields, signatures are drawn into their boxes, and the
// form is flattened so nothing can be edited afterwards. A last page records who signed, when, the template version
// and a fingerprint of the filled form. Fields that have no place on the page (added by hand as a list) are printed
// on that page too, so nothing entered is ever lost.
import crypto from 'node:crypto';
import {
  PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFStream, PDFString, PDFHexString, StandardFonts, rgb,
  PDFTextField, PDFCheckBox, TextAlignment, PDFRadioGroup, PDFDropdown, PDFOptionList, PDFSignature,
  type PDFField, type PDFFont, type PDFForm,
} from 'pdf-lib';
import { signerLabel, type FieldDef, type Signer } from './forms.js';
import { boxText, dateOwner, datePartText, formatDate, isOffice, OFFICE_STEP, tidyGrade } from './formRules.js';
import { fmt } from '../rules/dates.js';
import { drawBrand, embedLogo, localStamp, type Brand } from './branding.js';
import { pdfActiveContent } from './scan.js';
import { pageGlyphs, genericName, wordBeside, dateSlots, type Glyph } from './formText.js';

export const MAX_FORM_PDF = 15 * 1024 * 1024;
export interface PageSize { w: number; h: number }
export class FormPdfError extends Error { statusCode = 400; }

const humanize = (s: string) => {
  const t = s.replace(/\[\d+\]/g, '').split('.').pop()!.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (t.charAt(0).toUpperCase() + t.slice(1).toLowerCase()).slice(0, 120) || 'Field';
};
export const keyOf = (s: string, used: Set<string>) => {
  let base = humanize(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!/^[a-z]/.test(base)) base = `f_${base}`;
  base = base.slice(0, 34) || 'field';
  let k = base, n = 2;
  while (used.has(k)) k = `${base}_${n++}`;
  used.add(k);
  return k;
};
/** A box the office fills in when it files the form (its name or label says so), and what it fills itself in with. */
export function officeOf(label: string, name = ''): ((f: FieldDef) => Partial<FieldDef>) | null {
  const l = `${label} ${name}`.replace(/[_-]+/g, ' ');
  if (!/\bptr\b|office use|for office|training records?|\bentered (in|into)\b|\bentered by\b|\bfiled by\b|\bdata ?entry\b/i.test(l)) return null;
  return (f) => {
    const initials = f.type === 'text' && /initials?/i.test(l);
    return {
      step: OFFICE_STEP, required: true,
      bind: f.type === 'date' ? 'today' : initials ? 'approver.initials' : f.type === 'text' && /\bname\b|\bby\b/i.test(l) ? 'approver.name' : undefined,
      ...(f.type === 'date' ? { notFuture: true } : {}), ...(initials ? { format: 'initials' as const } : {}),
    };
  };
}
/** What a field's name or tooltip says it holds: pilot details and today's date fill themselves in. */
export function guessBind(label: string): FieldDef['bind'] {
  const l = label.toLowerCase();
  if (/(candidate|pilot|crew ?member|trainee|applicant)?.*\bname\b/.test(l) && !/examiner|instructor|check pilot|inspector|company|signature|chief|training pilot|designated|sent by/.test(l)) return 'pilot.name';
  if (/licen[cs]e\s*(no|number|#)/.test(l)) return 'pilot.licenceNumber';
  if (/licen[cs]e\s*type|type of licen[cs]e/.test(l)) return 'pilot.licenceType';
  if (/\bbase\b/.test(l)) return 'pilot.base';
  if (/(examiner|instructor|check pilot|inspector).*name|name of (examiner|instructor)/.test(l)) return 'examiner.name';
  return undefined;
}
// The one giving the training or the check signs as the examiner: a "training pilot" or "training captain" is the
// trainer (as on company training records), not the pilot being trained.
export const signerOf = (label: string): 'examiner' | 'candidate' => (/candidate|pilot|trainee|applicant|crew ?member/i.test(label) && !/check pilot|training (pilot|captain)|trainer\b|examiner|instructor/i.test(label) ? 'candidate' : 'examiner');

/** Blank forms from authorities and training providers often carry scripts (date formatting, "print" and "submit"
 *  buttons) and an XFA copy of the form. None of that is needed here, so it is taken out before the form is kept:
 *  every action, the XFA copy, attached files and script name trees. Whatever is left must pass the same active
 *  content check as any upload, or the form is refused. */
/** A box's text settings ("DA") written with escapes, such as \057Helvetica for /Helvetica, as some PDF editors save
 *  them: pdf-lib reads them as written, finds no font in them and refuses to fill the box, so every answer ended up on
 *  the signing record page instead of the form. Rewritten as plain text, the same settings, before filling. */
export function plainAppearances(form: PDFForm) {
  const DA = PDFName.of('DA');
  const fix = (d: PDFDict) => {
    const v = d.get(DA);
    if (!(v instanceof PDFString || v instanceof PDFHexString)) return;
    const text = v.decodeText();
    if (text !== (v instanceof PDFString ? v.asString() : '')) d.set(DA, PDFString.of(text.replace(/[\\()]/g, (c) => '\\' + c)));
  };
  fix(form.acroForm.dict);
  for (const f of form.getFields()) { fix(f.acroField.dict); for (const w of f.acroField.getWidgets()) fix(w.dict); }
}

export async function sanitizeFormPdf(data: Buffer): Promise<{ pdf: Buffer; removed: string[] }> {
  try { return await sanitize(data); }
  catch (e) { if (e instanceof FormPdfError) throw e; throw new FormPdfError('This file could not be read as a PDF form. Save it again as a PDF and upload that.'); }
}
async function sanitize(data: Buffer): Promise<{ pdf: Buffer; removed: string[] }> {
  let doc: PDFDocument;
  try { doc = await PDFDocument.load(data, { updateMetadata: false }); }
  catch (e) { throw new FormPdfError(/encrypt/i.test(String((e as Error).message)) ? 'This PDF is password-protected. Save an unprotected copy and upload that.' : 'This file could not be read as a PDF.'); }
  const before = pdfActiveContent(data);
  const N = (n: string) => PDFName.of(n);
  const drop = (d: PDFDict | undefined, ...keys: string[]) => { for (const k of keys) d?.delete(N(k)); };
  drop(doc.catalog, 'OpenAction', 'AA');
  const names = doc.catalog.lookup(N('Names'));
  if (names instanceof PDFDict) drop(names, 'JavaScript', 'EmbeddedFiles');
  const acro = doc.catalog.lookup(N('AcroForm'));
  if (acro instanceof PDFDict) drop(acro, 'XFA');
  for (const page of doc.getPages()) {
    drop(page.node, 'AA');
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const a = annots.lookup(i);
      if (!(a instanceof PDFDict)) continue;
      const sub = a.lookup(N('Subtype'));
      if (sub === N('FileAttachment') || sub === N('RichMedia') || sub === N('Screen') || sub === N('Movie') || sub === N('Sound')) { annots.remove(i); continue; }
      drop(a, 'A', 'AA');
    }
  }
  for (const f of doc.getForm().getFields()) { drop(f.acroField.dict, 'AA', 'A'); for (const w of f.acroField.getWidgets()) drop(w.dict, 'AA', 'A'); }
  // Drop every object nothing points to any more (the scripts themselves), so they are not written out again.
  const reach = new Set<string>();
  const visit = (o: unknown) => {
    if (o instanceof PDFRef) { if (reach.has(o.toString())) return; reach.add(o.toString()); visit(doc.context.lookup(o)); }
    else if (o instanceof PDFDict) for (const [, v] of o.entries()) visit(v);
    else if (o instanceof PDFArray) for (let i = 0; i < o.size(); i++) visit(o.get(i));
    else if (o instanceof PDFStream) visit(o.dict);
  };
  visit(doc.context.trailerInfo.Root); visit(doc.context.trailerInfo.Info);
  for (const [ref] of doc.context.enumerateIndirectObjects()) if (!reach.has(ref.toString())) doc.context.delete(ref);
  const pdf = Buffer.from(await doc.save({ useObjectStreams: false }));
  const left = pdfActiveContent(pdf);
  if (left.length) throw new FormPdfError(`This form still contains active content (${left.join(', ')}) after scripts were removed, so it was not accepted. Ask IT to save a copy without scripts, and upload that.`);
  return { pdf, removed: before };
}

/** The most fields one form may have. Far above any real form (a six-page training form has about 800); a PDF
 *  with more is refused outright, never cut short: a form that is only partly set up is worse than none. */
export const MAX_FORM_FIELDS = 5000;
export const MAX_FORM_PAGES = 200;
const SIGN_WORDS = /\bsignature\b|\bsign here\b|\bsigned by\b/i;

/** Reads a blank form: every fillable field on every page, and every place each field appears. Fields come back in
 *  reading order (page, then top to bottom, then left to right).
 *
 *  - A set of radio buttons becomes one tick box per button, grouped so that at most one is ticked; each sits on its
 *    own button on the page.
 *  - A field shown in more than one place (the pilot's name repeated on a later page) gets a box in each place: the
 *    first is typed in, the others show the same answer.
 *  - Nothing is left out quietly. A form with more fields than MAX_FORM_FIELDS, or a field whose page cannot be
 *    found, is refused or reported in `problems`. */
export async function readFormPdf(data: Buffer): Promise<{ pages: PageSize[]; fields: FieldDef[]; title: string | null; problems: string[] }> {
  if (data.length > MAX_FORM_PDF) throw new FormPdfError('The form is larger than 15 MB.');
  let doc: PDFDocument;
  try { doc = await PDFDocument.load(data, { updateMetadata: false }); }
  catch (e) { throw new FormPdfError(/encrypt/i.test(String((e as Error).message)) ? 'This PDF is password-protected. Save an unprotected copy and upload that.' : 'This file could not be read as a PDF.'); }
  // An XFA form (Adobe LiveCycle) usually still carries AcroForm fields, which is what is read here.
  const pages = doc.getPages();
  if (pages.length > MAX_FORM_PAGES) throw new FormPdfError(`This PDF has ${pages.length} pages. A form can have up to ${MAX_FORM_PAGES}; upload only the form itself.`);
  const sizes = pages.map((p) => { const { width, height } = p.getSize(); return { w: width, h: height }; });
  const pageOf = new Map<string, number>();
  pages.forEach((p, i) => {
    const annots = p.node.Annots();
    if (annots) for (let j = 0; j < annots.size(); j++) { const r = annots.get(j); if (r instanceof PDFRef) pageOf.set(r.toString(), i); }
  });
  const used = new Set<string>();
  const problems: string[] = [];
  const found: (FieldDef & { _order: number[] })[] = [];
  for (const f of doc.getForm().getFields()) {
    const name = f.getName();
    const tu = f.acroField.dict.lookup(PDFName.of('TU'));
    const tooltip = tu && 'decodeText' in (tu as any) ? String((tu as any).decodeText()).trim() : '';
    const label = (tooltip || humanize(name)).slice(0, 120);
    const widgets = f.acroField.getWidgets();
    const radio = f instanceof PDFRadioGroup ? f.getOptions() : null;
    let first: string | null = null;
    for (let wi = 0; wi < widgets.length; wi++) {
      const w = widgets[wi];
      const ref = doc.context.getObjectRef(w.dict);
      let page = ref ? pageOf.get(ref.toString()) : undefined;
      if (page === undefined) { const pr = w.P(); page = pr ? pages.findIndex((p) => p.ref === pr) : -1; }
      if (page === undefined || page < 0) { problems.push(`"${label}" is a fillable field that is not on any page of the PDF, so it has no box.`); continue; }
      const r = w.getRectangle();
      if (!(r.width > 0.5 && r.height > 0.5)) continue; // a hidden field (no size): nothing to fill in
      const place = { page, x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height) };
      let def: FieldDef | null = null;
      if (radio) {
        const option = (radio[wi] ?? `Choice ${wi + 1}`).slice(0, 60);
        def = { key: '', label: `${label}: ${option}`.slice(0, 120), type: 'checkbox', required: false, pdfOption: option, group: { name: keyOf(name, new Set()).slice(0, 40), pick: 'max1' } };
      }
      else if (f instanceof PDFSignature || (f instanceof PDFTextField && SIGN_WORDS.test(label) && !/\bprint|\bname\b|\bdate\b/i.test(label))) def = { key: '', label, type: 'signature', signer: signerOf(label), required: f instanceof PDFSignature };
      else if (f instanceof PDFTextField) def = { key: '', label, type: f.isMultiline() ? 'textarea' : /\bdated?\b|\bd\.?o\.?b\b|\bvalid (to|until)\b|\bexpir/i.test(label) ? 'date' : 'text', required: false };
      else if (f instanceof PDFCheckBox) def = { key: '', label, type: 'checkbox', required: false };
      else if (f instanceof PDFDropdown || f instanceof PDFOptionList) {
        // The blank first choice many forms have ("nothing picked") is the box left empty, not a choice.
        const options = [...new Set(f.getOptions().map((o) => o.trim().slice(0, 60)).filter(Boolean))];
        if (options.length > 20) problems.push(`"${label}" offers ${options.length} choices; it was set up as a box to type in instead of a list.`);
        def = options.length && options.length <= 20 ? { key: '', label, type: 'select', options, required: false } : { key: '', label, type: 'text', required: false };
      }
      if (!def) break; // push buttons and anything else that holds no answer
      def.key = keyOf(radio ? `${name} ${def.pdfOption}` : wi ? `${name} ${wi + 1}` : name, used);
      def.pdfName = name.slice(0, 200);
      def.place = place;
      if (wi) def.pdfWidget = wi;
      if (!radio && wi && first) { def.copyOf = first; def.required = false; }
      if (!radio && !wi) first = def.key;
      // The form says how it wants its dates ("dd/mm/yyyy" in the box's own hint).
      if (def.type === 'date') { const m = /dd\s*\/\s*mm\s*\/\s*(yyyy|yy|yr)\b/i.exec(label); if (m) def.dateStyle = m[1].toLowerCase() === 'yyyy' ? 'dd/mm/yyyy' : 'dd/mm/yy'; }
      if (!def.copyOf) {
        const bind = def.type === 'text' ? guessBind(label) : undefined;
        if (bind) def.bind = bind;
        if (def.type === 'date' && /\bdate\b/i.test(label) && !/birth|expir|issue|valid|previous|prev\b|last/i.test(label)) def.bind = 'today';
        // The office's own boxes ("Record entered into training records: initials, dated", "PTR initials"): left for
        // whoever approves the form, who finds the date and their initials filled in.
        const office = officeOf(label, name);
        if (office && def.type !== 'signature') Object.assign(def, office(def));
      }
      found.push({ ...def, _order: [page, -Math.round(r.y + r.height), Math.round(r.x)] });
    }
  }
  // What the printed page says about boxes the PDF did not name: a tick box called "Check Box12" beside the word
  // "Passed" is the Passed box; a date box over "__/__/__ (dd/mm/yr)" is filled in that style.
  const unnamed = (f: FieldDef) => f.type === 'checkbox' && f.pdfOption == null && genericName(f.label);
  if (found.length <= MAX_FORM_FIELDS && found.some((f) => f.place && (unnamed(f) || (f.type === 'date' && !f.dateStyle)))) {
    let glyphs: Glyph[][] = [];
    try { glyphs = await pageGlyphs(data); } catch { /* no readable text: the names stay as they are */ }
    for (const f of found) {
      const g = f.place ? glyphs[f.place.page] : undefined;
      if (!g?.length) continue;
      if (unnamed(f)) { const w = wordBeside(g, f.place!); if (w) f.label = w; }
      if (f.type === 'date' && !f.dateStyle) { const st = dateSlots(g, f.place!).style; if (st) f.dateStyle = st; }
    }
  }
  // A blank row of a marks table: an unnamed box for the check's name ("Text58") just left of a narrow mark box. The
  // mark is accepted only with a name beside it, so a mark never lands in a row that names no check.
  for (const f of found) {
    if (f.type !== 'text' || !f.place || !genericName(f.label) || f.copyOf) continue;
    const mark = found.find((m) => m !== f && m.type === 'text' && m.place && !m.copyOf && m.place.page === f.place!.page && m.place.w < 60
      && Math.abs(m.place.y - f.place!.y) <= 3 && m.place.x >= f.place!.x + f.place!.w - 2 && m.place.x - (f.place!.x + f.place!.w) <= 8);
    if (!mark) continue;
    f.label = `Name of the check for ${mark.label}`.slice(0, 120);
    f.requiredIf = { key: mark.key };
  }
  if (found.length > MAX_FORM_FIELDS) throw new FormPdfError(`This PDF has ${found.length} fillable boxes. A form can have up to ${MAX_FORM_FIELDS}; nothing was set up, so that no part of it is left out.`);
  found.sort((a, b) => a._order[0] - b._order[0] || a._order[1] - b._order[1] || a._order[2] - b._order[2]);
  // A second "licence number" further down is usually the examiner's own, not the pilot's; only the first date that
  // fills itself in is the date of the check.
  let licence = false, name = false, date = false;
  for (const f of found) {
    if (isOffice(f)) continue; // the office's date is the date of approval
    if (f.bind === 'pilot.licenceNumber') { if (licence) delete f.bind; licence = true; }
    if (f.bind === 'pilot.name') { if (name) delete f.bind; name = true; }
    if (f.bind === 'today') { if (date) delete f.bind; date = true; }
  }
  const title = doc.getTitle()?.trim() || null;
  return { pages: sizes, fields: found.map(({ _order, ...f }) => f), title, problems };
}
const round = (n: number) => Math.round(n * 10) / 10;


/** Prints the answers onto the original form, flattens it and adds the signing record page. */
export async function fillFormPdf(o: {
  original: Buffer; template: string; version: number; pilot: string; completedOn: string; result: 'pass' | 'fail';
  fields: FieldDef[]; data: Record<string, string | boolean>; signers: Signer[]; brand?: Brand;
  /** The office boxes, filled in at approval (lib/formOffice.ts): who filled them in and when. Without it they stay empty. */
  office?: { name: string; at: string };
}): Promise<Buffer> {
  const doc = await PDFDocument.load(o.original, { updateMetadata: false });
  doc.setTitle(`${o.template} – ${o.pilot}`); doc.setProducer('PTR');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const form = doc.getForm();
  plainAppearances(form);
  const byName = new Map<string, PDFField>(form.getFields().map((f) => [f.getName(), f]));
  const pages = doc.getPages();
  const printable = (f: FieldDef, whole = false) => {
    // A date printed as three blanks: each box takes its own part (a box off the page, the whole date).
    if (f.datePart && f.place && !whole) { const own = dateOwner(o.fields, f); return datePartText(o.data[own.key], f.datePart, own.dateStyle && own.dateStyle !== 'long' ? own.dateStyle : 'dd/mm/yy'); }
    const v = o.data[f.key];
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    return f.type === 'date' && v ? (f.dateStyle ? formatDate(String(v), f.dateStyle) : fmt(String(v))) : tidyGrade(f, String(v ?? ''));
  };
  const unplaced: FieldDef[] = [];
  // Dates go into the form's own day/month/year slots when it prints them ("__/__/__ (dd/mm/yr)"), in that style.
  let glyphs: Glyph[][] | null = null;
  const slotsOf = async (f: FieldDef) => {
    if (!f.place) return {};
    if (!glyphs) { try { glyphs = await pageGlyphs(o.original); } catch { glyphs = []; } }
    return glyphs[f.place.page]?.length ? dateSlots(glyphs[f.place.page], f.place) : {};
  };
  // A box marked for the candidate takes the candidate's signature on that step; any other box, the step's signer.
  const sigOf = (f: FieldDef) => o.signers.find((s) => s.step === (f.step ?? 0) && !!s.candidate === (f.signer === 'candidate'));
  for (let f of o.fields) {
    if (isOffice(dateOwner(o.fields, f)) && !o.office) continue; // left empty for the office
    if (f.type === 'signature') {
      // Signed box by box: a box the signer left unsigned stays empty. (A form signed before boxes were signed one
      // by one says nothing about its boxes, and has the signature in each.)
      const s = o.data[f.key] === false ? undefined : sigOf(f);
      if (s && f.place && pages[f.place.page]) await drawSignature(doc, pages[f.place.page], s.png, f.place);
      continue;
    }
    if (f.copyOf) continue; // the same field shown again elsewhere: the PDF fills every place it appears
    const field = f.pdfName ? byName.get(f.pdfName) : undefined;
    const v = o.data[f.key];
    // A fillable field an admin moved or resized in the app: its box goes where they put it (same page only).
    const w0 = field?.acroField.getWidgets()[f.pdfWidget ?? 0];
    if (w0 && f.place) {
      const r = w0.getRectangle();
      if (Math.abs(r.x - f.place.x) > 0.5 || Math.abs(r.y - f.place.y) > 0.5 || Math.abs(r.width - f.place.w) > 0.5 || Math.abs(r.height - f.place.h) > 0.5)
        w0.setRectangle({ x: f.place.x, y: f.place.y, width: f.place.w, height: f.place.h });
    }
    if (f.type === 'date' && !f.datePart && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && f.place && pages[f.place.page]) {
      const sl = await slotsOf(f);
      const style = f.dateStyle ?? sl.style;
      if (sl.cuts && style && style !== 'long') {
        // Day, month and year each centred in its own slot, between the printed slashes.
        const [d, m, y] = formatDate(v, style).split('/');
        const bt = boxText(o.fields, f);
        const [c1, c2] = sl.cuts, r = f.place;
        const slots = [{ x: r.x, w: c1 - r.x }, { x: c1 + 3, w: c2 - c1 - 3 }, { x: c2 + 3, w: r.x + r.w - c2 - 3 }];
        [d, m, y].forEach((t, i) => drawInBox(pages[r.page], font, t, { ...r, x: slots[i].x, w: slots[i].w }, false, { ...bt, center: true, top: false }));
        if (field instanceof PDFTextField) field.setText(undefined);
        continue;
      }
      if (!f.dateStyle && style) f = { ...f, dateStyle: style };
    }
    try {
      if (field instanceof PDFTextField) {
        // A readable, fixed size: "auto" sizing makes one huge word in a large comments box.
        const bt = boxText(o.fields, f);
        // One size for the form; a long answer in a narrow box shrinks just enough to stay inside it.
        const text = clean(printable(f));
        // A length limit the form's author set (10 characters for a date, say) is lifted for a longer answer, so the
        // answer is printed in its own box, smaller if need be, instead of being moved to the signing record page.
        // A comb field (one character per square) keeps its limit: its squares are drawn for that many characters.
        const max = field.getMaxLength();
        if (max != null && text.length > max && !field.isCombed()) field.setMaxLength(undefined);
        const fit = f.place && text ? (f.place.w - 4) / Math.max(1, font.widthOfTextAtSize(text, 1)) : bt.size;
        field.setFontSize(field.isMultiline() ? Math.min(9, bt.size) : Math.max(4, Math.min(bt.size, fit)));
        // A tall one-line box: printed on its top line by hand (a fillable field always centres it on the rule).
        if (bt.top && !field.isMultiline() && f.place && pages[f.place.page] && text) {
          field.setText(undefined);
          drawInBox(pages[f.place.page], font, text, { ...f.place, h: bt.size * 1.6, y: f.place.y + f.place.h - bt.size * 1.6 }, false, { ...bt, size: Math.max(4, Math.min(bt.size, fit)) });
          continue;
        }
        if (bt.center) field.setAlignment(TextAlignment.Center);
        field.setText(text || undefined);
        continue;
      }
      if (field instanceof PDFCheckBox) { if (v === true) field.check(); else field.uncheck(); continue; }
      if (field instanceof PDFRadioGroup) { if (f.pdfOption != null) { if (v === true) field.select(f.pdfOption); } else if (v) field.select(String(v)); continue; }
      if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
        field.setFontSize(Math.max(6, Math.min(11, (f.place?.h ?? 20) - 6)));
        if (v) field.select(String(v));
        continue;
      }
    } catch { /* an odd field (e.g. a comb field shorter than the answer): print it on the record page instead */ }
    // A box drawn on the form by an admin (a flat PDF, or a field added by hand): the answer is printed in it.
    if (f.place && pages[f.place.page] && !field) {
      if (f.type === 'checkbox') { if (v === true) drawTick(pages[f.place.page], bold, f.place); }
      else drawInBox(pages[f.place.page], font, printable(f), f.place, f.type === 'textarea', boxText(o.fields, f));
      continue;
    }
    if (!isOffice(f) && !f.partOf) unplaced.push(f); // office answers are listed under Office use below
  }
  // Signature boxes in the PDF itself cannot be flattened by pdf-lib; they are removed, the drawn signature stays.
  // (Removed by hand: pdf-lib's removeField needs an appearance that an empty signature box usually lacks.)
  for (const f of form.getFields()) {
    if (!(f instanceof PDFSignature)) continue;
    for (const w of f.acroField.getWidgets()) {
      const ref = doc.context.getObjectRef(w.dict);
      for (const p of pages) { const annots = p.node.Annots(); if (!annots || !ref) continue; const i = annots.indexOf(ref); if (i !== undefined && i >= 0) annots.remove(i); }
    }
    const fieldRef = doc.context.getObjectRef(f.acroField.dict);
    if (fieldRef) form.acroForm.removeField(f.acroField);
  }
  // The filed copy reads like a printed form: no coloured backgrounds or borders that a form editor gave its boxes.
  for (const f of form.getFields()) for (const w of f.acroField.getWidgets()) {
    const mk = w.dict.lookup(PDFName.of('MK'));
    if (mk instanceof PDFDict) { mk.delete(PDFName.of('BG')); mk.delete(PDFName.of('BC')); }
    w.dict.delete(PDFName.of('BS'));
  }
  form.updateFieldAppearances(font);
  form.flatten();

  // The signing record.
  let page = doc.addPage([595.28, 841.89]);
  let y = 800;
  const put = (t: string, size = 10, f: PDFFont = font, x = 42) => { page.drawText(clean(t), { x, y, size, font: f, maxWidth: 510 }); y -= size + 6; };
  if (o.brand) { drawBrand(page, await embedLogo(doc, o.brand), o.brand.name, bold); y -= 30; }
  put('Signing record', 16, bold); y -= 4;
  put(`${o.template} (version ${o.version})`, 11, bold);
  put(`Pilot: ${o.pilot}`); put(`Date: ${fmt(o.completedOn)}`); put(`Result: ${o.result === 'pass' ? 'PASS' : 'NOT PASSED'}`);
  y -= 6;
  if (unplaced.length) {
    put('Answers not printed on the form above', 11, bold);
    for (const f of unplaced) {
      if (y < 200) break;
      const v = printable(f, true) || '—';
      page.drawText(clean(f.label).slice(0, 60), { x: 42, y, size: 9, font: bold, maxWidth: 190 });
      page.drawText(clean(v).slice(0, 300), { x: 240, y, size: 9, font, maxWidth: 310, lineHeight: 11 });
      y -= 14 * Math.max(1, Math.ceil(font.widthOfTextAtSize(clean(v).slice(0, 300), 9) / 310));
    }
    y -= 6;
  }
  for (const s of o.signers) {
    if (y < 120) break;
    put(`${signerLabel(s)}: ${s.name}, signed ${localStamp(s.at)}`, 10, bold);
    if (s.how) put(s.how, 8);
    const img = await doc.embedPng(s.png);
    const k = Math.min(200 / img.width, 50 / img.height);
    page.drawImage(img, { x: 42, y: y - 50, width: img.width * k, height: img.height * k });
    y -= 62;
  }
  const office = o.office ? o.fields.filter((f) => isOffice(f) && !f.partOf) : [];
  if (o.office && office.length) {
    // Always on the record: on a page of its own if the signatures filled this one.
    if (y < 70 + 13 * (office.length + 1)) { page = doc.addPage([595.28, 841.89]); y = 800; }
    y -= 4;
    put(`Office use: filled in at approval by ${o.office.name}, ${localStamp(o.office.at)}`, 10, bold);
    for (const f of office) {
      if (y < 70) break;
      page.drawText(clean(f.label).slice(0, 60), { x: 42, y, size: 9, font: bold, maxWidth: 190 });
      page.drawText(clean(printable(f, true) || '—').slice(0, 120), { x: 240, y, size: 9, font, maxWidth: 310 });
      y -= 13;
    }
  }
  // Copied into a fresh file. Flattening deletes the fields but can leave pointers to them (in page annotation lists,
  // radio groups); those are cut first, or the copy would carry holes that PDF readers report as damage.
  await doc.flush(); // fonts and pictures are written into the file only now
  dropDangling(doc);
  const fresh = await PDFDocument.create();
  for (const p of await fresh.copyPages(doc, doc.getPageIndices())) fresh.addPage(p);
  fresh.setTitle(`${o.template} – ${o.pilot}`); fresh.setProducer('PTR'); fresh.setCreator('PTR');
  const body = Buffer.from(await fresh.save({ useObjectStreams: false }));
  // A fingerprint of everything above, printed at the foot of the record page in a second pass.
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const final = await PDFDocument.load(body);
  const last = final.getPage(final.getPageCount() - 1);
  last.drawText(`Filled and signed in PTR. Fingerprint of the form above (SHA-256): ${hash}`, { x: 42, y: 40, size: 7, font: await final.embedFont(StandardFonts.Helvetica), color: rgb(0.35, 0.35, 0.35), maxWidth: 510 });
  return Buffer.from(await final.save({ useObjectStreams: false }));
}

const clean = (s: string) => s.replace(/[^\x20-\x7e\xa0-\xff–—‘’“”•\n]/g, '?');

async function drawSignature(doc: PDFDocument, page: ReturnType<PDFDocument['getPage']>, png: Buffer, r: { x: number; y: number; w: number; h: number }) {
  const img = await doc.embedPng(png);
  const k = Math.min(r.w / img.width, r.h / img.height);
  const w = img.width * k, h = img.height * k;
  page.drawImage(img, { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, width: w, height: h });
}
function drawInBox(page: ReturnType<PDFDocument['getPage']>, font: PDFFont, text: string, r: { x: number; y: number; w: number; h: number }, multiline = false, bt?: { size: number; center: boolean; top?: boolean }) {
  const t = clean(text);
  if (!t) return;
  // Long text starts at the top of its box and wraps down inside it; a one-line answer sits in the middle.
  const size = multiline ? 9 : bt?.size ?? Math.max(6, Math.min(11, r.h - 3));
  if (bt?.center && !multiline) { const w = font.widthOfTextAtSize(t, size); if (w < r.w - 4) { page.drawText(t, { x: r.x + (r.w - w) / 2, y: bt.top ? r.y + r.h - size - 1.5 : r.y + Math.max(1, (r.h - size * 0.75) / 2), size, font }); return; } }
  const top = multiline || bt?.top || r.h > 2 * size + 6;
  page.drawText(t, { x: r.x + 2, y: top ? r.y + r.h - size - 2 : r.y + Math.max(2, (r.h - size) / 2), size, font, maxWidth: Math.max(10, r.w - 4), lineHeight: size + 1 });
}

/** A tick in a tick box drawn on the form. */
function drawTick(page: ReturnType<PDFDocument['getPage']>, font: PDFFont, r: { x: number; y: number; w: number; h: number }) {
  const size = Math.max(6, Math.min(14, Math.min(r.w, r.h) - 2));
  const w = font.widthOfTextAtSize('X', size);
  page.drawText('X', { x: r.x + (r.w - w) / 2, y: r.y + (r.h - size * 0.72) / 2, size, font });
}

/** Removes every pointer to an object that no longer exists. */
export function dropDangling(doc: PDFDocument) {
  const seen = new Set<string>();
  const gone = (v: unknown) => v instanceof PDFRef && doc.context.lookup(v) === undefined;
  const visit = (o: unknown) => {
    if (o instanceof PDFRef) { if (seen.has(o.toString())) return; seen.add(o.toString()); visit(doc.context.lookup(o)); }
    else if (o instanceof PDFDict) { for (const [k, v] of o.entries()) { if (gone(v)) o.delete(k); else visit(v); } }
    else if (o instanceof PDFArray) { for (let i = o.size() - 1; i >= 0; i--) { if (gone(o.get(i))) o.remove(i); else visit(o.get(i)); } }
    else if (o instanceof PDFStream) visit(o.dict);
  };
  visit(doc.context.trailerInfo.Root);
}
