// Check forms (PPC/PCC, line checks, sign-offs) filled and signed on a tablet. A signed PASS becomes a
// pending record with the completion date, the form PDF attached as its document, and the usual second-person
// approval. A FAIL is kept with its PDF and flagged; it never renews an expiry.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { z } from 'zod';
import type { DB } from '../db/db.js';
import { fmt } from '../rules/dates.js';

export const FieldDef = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/), label: z.string().min(1).max(120),
  type: z.enum(['text', 'textarea', 'date', 'select', 'grade', 'checkbox']),
  options: z.array(z.string().max(60)).max(20).optional(), required: z.boolean().default(false),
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
  const ins = db.prepare('INSERT INTO form_templates (name, item_id, fields) VALUES (?,?,?)');
  for (const t of DEFAULT_TEMPLATES) ins.run(t.name, null, JSON.stringify(t.fields));
}

export const gradeOptions = GRADES;

/** Checks submitted values against the template. Returns a clean copy. */
export function validateFormData(fields: FieldDef[], data: Record<string, unknown>) {
  const out: Record<string, string | boolean> = {};
  const problems: string[] = [];
  for (const f of fields) {
    const v = data[f.key];
    if (f.type === 'checkbox') { out[f.key] = v === true; if (f.required && v !== true) problems.push(`${f.label} must be ticked`); continue; }
    const s = v == null ? '' : String(v).slice(0, f.type === 'textarea' ? 4000 : 200);
    if (f.required && !s.trim()) problems.push(`${f.label} is required`);
    if (s && f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(s)) problems.push(`${f.label} must be a date`);
    if (s && f.type === 'select' && f.options && !f.options.includes(s)) problems.push(`${f.label} is not one of the choices`);
    if (s && f.type === 'grade' && !GRADES.includes(s)) problems.push(`${f.label} needs a grade`);
    out[f.key] = s;
  }
  return { data: out, problems };
}

export function decodeSignature(dataUrl: string): Buffer {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw Object.assign(new Error('Signature must be a PNG image.'), { statusCode: 400 });
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 300_000 || buf[0] !== 0x89 || buf[1] !== 0x50) throw Object.assign(new Error('Signature image is not valid.'), { statusCode: 400 });
  return buf;
}

export async function renderFormPdf(o: {
  template: string; pilot: string; completedOn: string; result: 'pass' | 'fail'; fields: FieldDef[]; data: Record<string, string | boolean>;
  examiner: string; examinerSig: Buffer; candidateSig?: Buffer | null; signedAt: string;
}) {
  const doc = await PDFDocument.create();
  doc.setTitle(`${o.template} – ${o.pilot}`); doc.setProducer('Pilot Binder');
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
  page.drawText(clean(o.template), { x: 42, y, size: 18, font: bold }); y -= 26;
  line('Pilot', o.pilot); line('Date', fmt(o.completedOn)); line('Result', o.result.toUpperCase()); y -= 6;
  for (const f of o.fields) line(f.label, typeof o.data[f.key] === 'boolean' ? (o.data[f.key] ? 'Yes' : 'No') : String(o.data[f.key] || '—'));
  if (y < 200) { page = doc.addPage([595.28, 841.89]); y = 800; }
  y -= 16;
  const ex = await doc.embedPng(o.examinerSig);
  const s1 = Math.min(220 / ex.width, 70 / ex.height);
  page.drawText('Examiner', { x: 42, y, size: 9, font: bold });
  page.drawImage(ex, { x: 42, y: y - 78, width: ex.width * s1, height: ex.height * s1 });
  page.drawLine({ start: { x: 42, y: y - 82 }, end: { x: 270, y: y - 82 }, thickness: 0.5, color: rgb(0.4, 0.4, 0.4) });
  page.drawText(clean(`${o.examiner}, ${o.signedAt.replace('T', ' ').slice(0, 16)} UTC`), { x: 42, y: y - 94, size: 8, font });
  if (o.candidateSig) {
    const c = await doc.embedPng(o.candidateSig);
    const s2 = Math.min(220 / c.width, 70 / c.height);
    page.drawText('Pilot', { x: 320, y, size: 9, font: bold });
    page.drawImage(c, { x: 320, y: y - 78, width: c.width * s2, height: c.height * s2 });
    page.drawLine({ start: { x: 320, y: y - 82 }, end: { x: 550, y: y - 82 }, thickness: 0.5, color: rgb(0.4, 0.4, 0.4) });
    page.drawText(clean(o.pilot), { x: 320, y: y - 94, size: 8, font });
  }
  return Buffer.from(await doc.save());
}
