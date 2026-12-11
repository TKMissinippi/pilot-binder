// Check forms (PPC/PCC, line checks, sign-offs) filled and signed on a tablet. A signed PASS becomes a
// pending record with the completion date, the form PDF attached as its document, and the usual second-person
// approval. A FAIL is kept with its PDF and flagged; it never renews an expiry.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { encryptBuffer, decryptBuffer } from '../security/crypto.js';
import nodeCrypto from 'node:crypto';

import { fmt } from '../rules/dates.js';
import { drawBrand, embedLogo, localStamp, type Brand } from './branding.js';
import { checkAnswers, withImplicitRules, FORMAT_NAMES, isOffice } from './formRules.js';
export { OFFICE_STEP, isOffice, initialsOf } from './formRules.js';
export { resultField, resultOf, resultBoxes, formResult, hasOwnResult } from './formRules.js';

// approver.*: an office box, filled in at approval with the approver's name or initials (lib/formOffice.ts).
export const BINDS = ['pilot.name', 'pilot.licenceType', 'pilot.licenceNumber', 'pilot.base', 'examiner.name', 'today', 'approver.name', 'approver.initials'] as const;
export const FieldDef = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/), label: z.string().min(1).max(120),
  type: z.enum(['text', 'textarea', 'date', 'select', 'grade', 'checkbox', 'signature']),
  options: z.array(z.string().max(60)).max(20).optional(), required: z.boolean().default(false),
  // Forms made from a PDF: the field in the original PDF, and where it sits (PDF points, origin bottom-left).
  pdfName: z.string().max(200).optional(),
  // A radio button: the choice of the PDF's radio group this tick box stands for. A field the PDF shows in more
  // than one place: which of its places this box is (pdfWidget), and the box it repeats (copyOf).
  pdfOption: z.string().max(60).optional(),
  pdfWidget: z.number().int().min(0).max(999).optional(),
  copyOf: z.string().max(40).optional(),
  place: z.object({ page: z.number().int().min(0).max(199), x: z.number(), y: z.number(), w: z.number().min(0), h: z.number().min(0) }).optional(),
  // Filled in when the form is started: the pilot's details, the examiner's name, today's date.
  bind: z.enum(BINDS).optional(),
  // Signature boxes: who signs there (the step's signer, or the candidate in person on that step).
  signer: z.enum(['examiner', 'candidate']).optional(),
  // Which sign-off step fills this field (0 = the first; see formFlow.ts). OFFICE_STEP (5): an office box, filled in
  // by whoever approves the form in the approval queue (lib/formOffice.ts).
  step: z.number().int().min(0).max(5).optional(),
  // Rules checked by Validate on the tablet and again by the server (lib/formRules.ts).
  format: z.enum(FORMAT_NAMES as [typeof FORMAT_NAMES[number], ...typeof FORMAT_NAMES]).optional(),
  pattern: z.string().max(200).refine((p) => { try { new RegExp(p); return true; } catch { return false; } }, 'Not a valid pattern').optional(),
  patternHint: z.string().max(80).optional(),
  notFuture: z.boolean().optional(),
  after: z.string().max(40).optional(),
  requiredIf: z.object({ key: z.string().max(40), is: z.string().max(60).optional() }).optional(),
  group: z.object({ name: z.string().min(1).max(40), pick: z.enum(['one', 'max1', 'min1']), when: z.string().max(40).optional() }).optional(),
  // How a date is printed on the form: the form's own style (dd/mm/yy), or written out (Dec 4, 2026).
  dateStyle: z.enum(['dd/mm/yy', 'dd/mm/yyyy', 'long']).optional(),
  // A date the form prints as three blanks, day, month and year: which blank this box is. The Day box holds the
  // date; a Month or Year box shows its part of it (partOf: the Day box). See formRules.ts.
  datePart: z.enum(['day', 'month', 'year']).optional(),
  partOf: z.string().max(40).optional(),
});
export type FieldDef = z.infer<typeof FieldDef>;

const GRADES = ['1 – Unsatisfactory', '2 – Below standard', '3 – Standard', '4 – Above standard'];
const sequence = (keys: string[]) => keys.map((k) => ({ key: k.replace(/\W+/g, '_').replace(/^_|_$/g, '').toLowerCase(), label: k, type: 'grade' as const, required: true }));

export const DEFAULT_TEMPLATES: { name: string; itemMatch: string | null; fields: FieldDef[] }[] = [
  {
    name: 'PPC / PCC', itemMatch: 'Recurrent Training and PPC',
    fields: [
      { key: 'aircraft', label: 'Aircraft type and registration', type: 'text', required: true },
      { key: 'checkType', label: 'Check', type: 'select', options: ['PPC', 'PCC', 'Initial PPC'], required: true },
      { key: 'seat', label: 'Seat', type: 'select', options: ['Left (PIC)', 'Right (SIC)'], required: true },
      { key: 'duration', label: 'Flight time (hours)', type: 'text', required: false },
      ...sequence(['Pre-flight and briefing', 'Take-off and departure', 'Engine failure after V1', 'Steep turns', 'Approach to stall and recovery', 'Non-precision approach', 'Precision approach', 'Missed approach', 'Single-engine approach and landing', 'Emergency procedures', 'CRM and threat and error management']),
      { key: 'comments', label: 'Examiner comments', type: 'textarea', required: false },
    ],
  },
  {
    name: 'Line check', itemMatch: null,
    fields: [
      { key: 'aircraft', label: 'Aircraft type and registration', type: 'text', required: true },
      { key: 'route', label: 'Route', type: 'text', required: true },
      ...sequence(['Flight planning', 'Normal procedures', 'Communication', 'Navigation', 'Passenger handling', 'CRM']),
      { key: 'comments', label: 'Comments', type: 'textarea', required: false },
    ],
  },
  {
    name: 'Ground training sign-off', itemMatch: null,
    fields: [
      { key: 'course', label: 'Course or module', type: 'text', required: true },
      { key: 'hours', label: 'Hours', type: 'text', required: false },
      { key: 'exam', label: 'Exam score (%)', type: 'text', required: false },
      { key: 'covered', label: 'All syllabus items covered', type: 'checkbox', required: true },
      { key: 'comments', label: 'Comments', type: 'textarea', required: false },
    ],
  },
];

export function seedFormTemplates(db: DB) {
  if ((db.prepare('SELECT COUNT(*) n FROM form_templates').get() as { n: number }).n) return;
  const ins = db.prepare("INSERT INTO form_templates (name, item_id, fields, status, current_version, updated_at) VALUES (?,?,?, 'published', 1, ?)");
  const ver = db.prepare('INSERT INTO form_template_versions (template_id, version, name, item_id, fields, published_at) VALUES (?, 1, ?, NULL, ?, ?)');
  const now = new Date().toISOString();
  for (const t of DEFAULT_TEMPLATES) { const id = Number(ins.run(t.name, null, JSON.stringify(t.fields), now).lastInsertRowid); ver.run(id, t.name, JSON.stringify(t.fields), now); }
}

export const gradeOptions = GRADES;

/** Checks submitted values against the template (the same rules Validate runs on the tablet). Returns a clean copy. */
export function validateFormData(fields: FieldDef[], data: Record<string, unknown>, o: { today?: string } = {}) {
  const out: Record<string, string | boolean> = {};
  for (const f of fields) {
    if (f.copyOf || f.partOf) continue; // shows another box's answer (or its month or year)
    // Drawn, not typed. A signature box on the page says whether it was signed (true) or left empty (false).
    const v = data[f.key];
    if (f.type === 'signature') { if (typeof v === 'boolean') out[f.key] = v; continue; }
    if (f.type === 'checkbox') { out[f.key] = v === true; continue; }
    out[f.key] = v == null ? '' : String(v).slice(0, f.type === 'textarea' ? 4000 : 200);
  }
  const problems = checkAnswers(withImplicitRules(fields), out, o).map((p) => p.message);
  return { data: out, problems };
}

export function decodeSignature(dataUrl: string): Buffer {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw Object.assign(new Error('Signature must be a PNG image.'), { statusCode: 400 });
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 300_000 || buf[0] !== 0x89 || buf[1] !== 0x50) throw Object.assign(new Error('Signature image is not valid.'), { statusCode: 400 });
  return buf;
}

/** One signature on a filled form: a step's signer, or the candidate signing in person on that step. */
/** how: for an outside signer, how they were confirmed (e.g. "outside signer, jo@x.ca, by emailed link and code"). */
export interface Signer { step: number; stepName: string; candidate?: boolean; name: string; png: Buffer; at: string; how?: string }
export const signerLabel = (s: Signer) => (s.candidate ? 'Pilot' : s.stepName);

export async function renderFormPdf(o: {
  template: string; pilot: string; completedOn: string; result: 'pass' | 'fail'; fields: FieldDef[]; data: Record<string, string | boolean>; signers: Signer[]; brand?: Brand;
  /** Office boxes filled in at approval: who and when. Without it they are left out. */
  office?: { name: string; at: string };
}) {
  const doc = await PDFDocument.create();
  doc.setTitle(`${o.template} – ${o.pilot}`); doc.setProducer('PTR');
  const font = await doc.embedFont(StandardFonts.Helvetica); const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page = doc.addPage([595.28, 841.89]); let y = 800;
  const clean = (s: string) => s.replace(/[^\x20-\xff–—‘’“”•]/g, '?');
  const line = (label: string, value: string) => {
    const words = clean(value).split(/\s+/); const lines: string[] = []; let cur = '';
    for (const w of words) { const t = cur ? `${cur} ${w}` : w; if (font.widthOfTextAtSize(t, 9) > 330 && cur) { lines.push(cur); cur = w; } else cur = t; }
    lines.push(cur);
    if (y - lines.length * 12 < 160) { page = doc.addPage([595.28, 841.89]); y = 800; }
    page.drawText(clean(label), { x: 42, y, size: 9, font: bold, maxWidth: 190 });
    lines.forEach((l, i) => page.drawText(l, { x: 230, y: y - i * 12, size: 9, font }));
    y -= Math.max(1, lines.length) * 12 + 4;
  };
  if (o.brand) { drawBrand(page, await embedLogo(doc, o.brand), o.brand.name, bold); y -= 30; }
  page.drawText(clean(o.template), { x: 42, y, size: 18, font: bold }); y -= 26;
  line('Pilot', o.pilot); line('Date', fmt(o.completedOn)); line('Result', o.result.toUpperCase()); y -= 6;
  const answer = (f: FieldDef) => (typeof o.data[f.key] === 'boolean' ? (o.data[f.key] ? 'Yes' : 'No') : String(o.data[f.key] || '—'));
  for (const f of o.fields) if (!isOffice(f) && !f.partOf) line(f.label, answer(f));
  const office = o.office ? o.fields.filter((f) => isOffice(f) && !f.partOf) : [];
  if (o.office && office.length) {
    y -= 8; line('Office use', `Filled in at approval by ${o.office.name}, ${localStamp(o.office.at)}`);
    for (const f of office) line(f.label, f.type === 'date' && o.data[f.key] ? fmt(String(o.data[f.key])) : answer(f));
  }
  if (y < 200) { page = doc.addPage([595.28, 841.89]); y = 800; }
  y -= 16;
  // Signatures two to a row, each with its step, name and time.
  for (let i = 0; i < o.signers.length; i++) {
    const sg = o.signers[i];
    const x = i % 2 === 0 ? 42 : 320;
    if (i % 2 === 0 && i > 0) y -= 120;
    if (y < 130) { page = doc.addPage([595.28, 841.89]); y = 800; }
    const img = await doc.embedPng(sg.png);
    const k = Math.min(220 / img.width, 70 / img.height);
    page.drawText(clean(signerLabel(sg)), { x, y, size: 9, font: bold });
    page.drawImage(img, { x, y: y - 78, width: img.width * k, height: img.height * k });
    page.drawLine({ start: { x, y: y - 82 }, end: { x: x + 228, y: y - 82 }, thickness: 0.5, color: rgb(0.4, 0.4, 0.4) });
    page.drawText(clean(`${sg.name}, ${localStamp(sg.at)}`), { x, y: y - 94, size: 8, font });
    if (sg.how) page.drawText(clean(sg.how).slice(0, 70), { x, y: y - 104, size: 7, font });
  }
  return Buffer.from(await doc.save());
}

// ---------- Templates, versions and blank PDF forms ----------

export interface TemplateRow { id: number; name: string; item_id: number | null; fields: string; status: 'draft' | 'published' | 'retired'; pdf_sha256: string | null; current_version: number | null; changed: number; updated_at: string | null; workflow: string | null; review: string | null }
export interface VersionRow { id: number; template_id: number; version: number; name: string; item_id: number | null; fields: string; pdf_sha256: string | null; published_by: number | null; published_at: string; workflow: string | null }

/** Keeps a blank form (once per distinct file) and returns its fingerprint. */
export function putFormFile(db: DB, key: Buffer, o: { pdf: Buffer; pages: { w: number; h: number }[]; filename: string; by: number }) {
  const sha = nodeCrypto.createHash('sha256').update(o.pdf).digest('hex');
  db.prepare('INSERT OR IGNORE INTO form_files (sha256, data_enc, size, pages, filename, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(sha, encryptBuffer(key, o.pdf).toString('base64'), o.pdf.length, JSON.stringify(o.pages), o.filename.slice(0, 200), o.by, new Date().toISOString());
  return sha;
}
export function getFormFile(db: DB, key: Buffer, sha: string): { pdf: Buffer; pages: { w: number; h: number }[]; filename: string } | null {
  const r = db.prepare('SELECT data_enc, pages, filename FROM form_files WHERE sha256 = ?').get(sha) as { data_enc: string; pages: string; filename: string } | undefined;
  if (!r) return null;
  const pdf = decryptBuffer(key, Buffer.from(r.data_enc, 'base64'));
  if (nodeCrypto.createHash('sha256').update(pdf).digest('hex') !== sha) throw new Error(`Blank form ${sha} does not match its fingerprint`);
  return { pdf, pages: JSON.parse(r.pages), filename: r.filename };
}

/** Checks a field list as a whole: unique keys, options where needed, places on real pages. */
export function checkFields(fields: FieldDef[], pages: number | null): string[] {
  const out: string[] = [];
  const keys = new Set<string>();
  for (const f of fields) {
    if (keys.has(f.key)) out.push(`Two fields have the key "${f.key}".`);
    keys.add(f.key);
    if (f.type === 'select' && !f.options?.length) out.push(`${f.label}: add the choices.`);
    if (f.place && (pages == null || f.place.page >= pages)) out.push(`${f.label}: its place is on a page the form does not have.`);
    if (f.type === 'signature' && !f.signer) out.push(`${f.label}: say who signs here.`);
    if (isOffice(f) && f.type === 'signature') out.push(`${f.label}: a signature box cannot be left for the office. Choose a sign-off step for it.`);
    if (isOffice(f) && f.bind && !['today', 'approver.name', 'approver.initials'].includes(f.bind)) out.push(`${f.label}: an office box fills itself in only with the approval date or the approver's name or initials.`);
    if (!isOffice(f) && (f.bind === 'approver.name' || f.bind === 'approver.initials')) out.push(`${f.label}: only an office box can fill itself in with the approver's name or initials.`);
  }
  // Rules that point at another box must point at one the form has.
  const has = (k?: string) => !k || keys.has(k);
  for (const f of fields) {
    if (!has(f.after)) out.push(`${f.label}: "must be after" names a field the form no longer has.`);
    if (!has(f.requiredIf?.key)) out.push(`${f.label}: "needed when" names a field the form no longer has.`);
    if (!has(f.group?.when)) out.push(`${f.label}: its group's "only when" names a field the form no longer has.`);
  }
  return out;
}

/** Publishes the working copy as a new version. Earlier versions are never changed. */
export function publishTemplate(db: DB, id: number, by: number, note: string | null = null): number {
  return db.transaction(() => {
    const t = db.prepare('SELECT * FROM form_templates WHERE id = ?').get(id) as TemplateRow | undefined;
    if (!t) throw Object.assign(new Error('No such form'), { statusCode: 404 });
    if (t.status === 'retired') throw Object.assign(new Error('This form is retired. Bring it back first.'), { statusCode: 409 });
    if (t.current_version && !t.changed) throw Object.assign(new Error('Nothing has changed since the last version.'), { statusCode: 409 });
    const fields = JSON.parse(t.fields) as FieldDef[];
    if (!fields.length) throw Object.assign(new Error('Add at least one field first.'), { statusCode: 400 });
    const v = (t.current_version ?? 0) + 1;
    // A change to a form in use says what changed, for whoever reads the form's history (an auditor, the next admin).
    if (t.current_version && !note?.trim()) throw Object.assign(new Error('Say what changed in this version.'), { statusCode: 400 });
    db.prepare('INSERT INTO form_template_versions (template_id, version, name, item_id, fields, pdf_sha256, published_by, published_at, workflow, note) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, v, t.name, t.item_id, t.fields, t.pdf_sha256, by, new Date().toISOString(), t.workflow, note?.trim().slice(0, 500) || null);
    db.prepare("UPDATE form_templates SET status = 'published', current_version = ?, changed = 0 WHERE id = ?").run(v, id);
    return v;
  })();
}

// ---------- What a filled form says about itself (auto-filing) ----------
/** The form's own date of the check (the date field that fills itself with today's date), if it has one. */
export const dateField = (fields: FieldDef[]) => fields.find((f) => f.type === 'date' && f.bind === 'today' && !isOffice(f));
