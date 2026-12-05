// Sample documents for the demo and the hosted beta: made-up certificates that look like phone scans, so the
// approval queue, the binder and "read from the document" all have something to show. Every one is obviously
// fake: the pilots are invented, the issuers say "fictitious", and each page carries SAMPLE in red and a large
// SAMPLE watermark. None imitates a real government or company form.
//
// Text stays real text in the PDF (tilted with the page, as a scan would be), so reading the document works at
// once without OCR and the demo starts quickly.
import { PDFDocument, StandardFonts, rgb, degrees, pushGraphicsState, popGraphicsState, concatTransformationMatrix, type PDFFont, type PDFPage } from 'pdf-lib';
import type { DB } from '../db/db.js';
import type { Documents } from '../lib/documents.js';
import { createRecord } from '../lib/records.js';
import { binderFor } from '../lib/binder.js';
import { fmt, iso, parse, today as todayFn } from '../rules/dates.js';

const addDays = (d: string, n: number) => iso(new Date(parse(d).getTime() + n * 86_400_000));
const addYears = (d: string, n: number) => `${Number(d.slice(0, 4)) + n}${d.slice(4)}`;

export interface SampleFacts {
  item: string; pilot: string; rule: string;
  /** Exam, issue or completion date printed on the page. */
  issued: string | null;
  /** Expiry printed on the page (null: none printed). */
  expires: string | null;
  seed: number;
}

function rng(seed: number) { let s = seed >>> 0 || 1; return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); }

/** One page that looks like a phone scan of a certificate, clearly marked SAMPLE. */
export async function samplePdf(f: SampleFacts): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`SAMPLE ${f.item} - ${f.pilot}`);
  pdf.setSubject('Made-up sample document for the Pilot Binder demo. Not a real certificate.');
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const serif = await pdf.embedFont(StandardFonts.TimesRoman);
  const serifBold = await pdf.embedFont(StandardFonts.TimesRomanBold);
  const r = rng(f.seed);

  // The "desk" around the sheet, as in a photo that was not cropped quite to the edge.
  page.drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(0.80, 0.79, 0.76) });
  // The sheet itself, a little crooked, with a soft shadow.
  const tilt = (r() - 0.5) * 1.2; // degrees, under one way or the other
  const rad = (tilt * Math.PI) / 180, c = Math.cos(rad), s = Math.sin(rad);
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(c, s, -s, c, 306 - 306 * c + 396 * s, 396 - 306 * s - 396 * c));
  page.drawRectangle({ x: 26, y: 20, width: 566, height: 756, color: rgb(0.55, 0.54, 0.52), opacity: 0.35 });
  page.drawRectangle({ x: 22, y: 24, width: 566, height: 756, color: rgb(0.985, 0.98, 0.965) });
  // Uneven light across the page, as from a phone camera.
  page.drawRectangle({ x: 22, y: 24, width: 566, height: 220, color: rgb(0.6, 0.58, 0.5), opacity: 0.05 });
  page.drawRectangle({ x: 400, y: 24, width: 188, height: 756, color: rgb(0.6, 0.58, 0.5), opacity: 0.04 });

  const ink = rgb(0.10, 0.13, 0.20);
  const red = rgb(0.72, 0.10, 0.10);
  const isMed = f.rule === 'medical';
  const isDoc = f.rule === 'document';
  const issuer = isMed ? 'Prairie Sample Aviation Medical Clinic (fictitious)'
    : isDoc ? 'Office of Sample Documents (fictitious)'
    : 'Northern Sample Safety Training Ltd. (fictitious)';

  // Header band and the SAMPLE line every page carries.
  page.drawRectangle({ x: 50, y: 700, width: 510, height: 52, color: rgb(0.16, 0.25, 0.38) });
  page.drawText(issuer.toUpperCase(), { x: 64, y: 728, size: 11, font: bold, color: rgb(1, 1, 1), maxWidth: 480 });
  page.drawText('SAMPLE DOCUMENT - MADE-UP PERSON - NOT VALID', { x: 64, y: 710, size: 10, font: bold, color: rgb(1, 0.82, 0.82) });

  const title = isMed ? 'Medical Certificate' : isDoc ? f.item : 'Certificate of Completion';
  page.drawText(title, { x: 64, y: 650, size: 28, font: serifBold, color: ink, maxWidth: 480 });
  page.drawText('SAMPLE', { x: 470, y: 650, size: 20, font: bold, color: red });

  const lines: [string, string][] = [];
  if (isMed) {
    lines.push(['Name of holder', f.pilot], ['Medical category', 'Category 1 (sample)'],
      ['Date of examination', f.issued ? fmt(f.issued) : '-'], ['Valid until', f.expires ? fmt(f.expires) : '-'],
      ['Examiner', 'Dr. Pat Sample, CAME (fictitious)']);
  } else if (isDoc) {
    lines.push(['Holder', f.pilot], ['Document number', `SAMPLE-${String(100000 + Math.floor(r() * 899999))}`],
      ['Date of issue', f.issued ? fmt(f.issued) : '-'], ['Date of expiry', f.expires ? fmt(f.expires) : 'None printed']);
  } else {
    page.drawText('This is to certify that', { x: 64, y: 600, size: 14, font: serif, color: ink });
    page.drawText(f.pilot, { x: 64, y: 572, size: 24, font: serifBold, color: ink, maxWidth: 480 });
    page.drawText('has successfully completed', { x: 64, y: 544, size: 14, font: serif, color: ink });
    page.drawText(f.item, { x: 64, y: 518, size: 18, font: serifBold, color: ink, maxWidth: 480 });
    lines.push(['Date completed', f.issued ? fmt(f.issued) : '-']);
    if (f.expires) lines.push(['Valid until', fmt(f.expires)]);
    lines.push(['Instructor', 'Jamie Sample (fictitious)']);
  }
  const top = isMed || isDoc ? 590 : 470;
  lines.forEach(([k, v], i) => {
    const y = top - i * 36;
    page.drawText(`${k}:`, { x: 64, y, size: 13, font: bold, color: ink });
    page.drawText(v, { x: 240, y, size: 14, font, color: ink, maxWidth: 320 });
    page.drawLine({ start: { x: 238, y: y - 6 }, end: { x: 548, y: y - 6 }, thickness: 0.5, color: rgb(0.7, 0.7, 0.7) });
  });

  signature(page, 80, 150, r, ink);
  page.drawLine({ start: { x: 64, y: 140 }, end: { x: 260, y: 140 }, thickness: 0.8, color: ink });
  page.drawText('Signature (sample)', { x: 64, y: 126, size: 9, font, color: rgb(0.35, 0.35, 0.35) });
  stamp(page, 440, 170, bold, r);

  // Big watermark across the page.
  page.drawText('SAMPLE', { x: 110, y: 250, size: 130, font: bold, color: red, opacity: 0.11, rotate: degrees(32) });
  page.drawText('Made-up person, dates and numbers for the Pilot Binder demo. This is not a real certificate.', { x: 64, y: 70, size: 9, font, color: rgb(0.4, 0.4, 0.4) });

  // Specks and a faint streak, as a phone camera picks up.
  for (let i = 0; i < 40; i++) page.drawCircle({ x: 30 + r() * 550, y: 30 + r() * 740, size: 0.3 + r() * 0.9, color: rgb(0.3, 0.3, 0.3), opacity: 0.25 + r() * 0.3 });
  page.drawRectangle({ x: 22 + r() * 500, y: 24, width: 1.2, height: 756, color: rgb(0.5, 0.5, 0.5), opacity: 0.06 });
  page.pushOperators(popGraphicsState());
  return Buffer.from(await pdf.save());
}

function signature(page: PDFPage, x: number, y: number, r: () => number, color: ReturnType<typeof rgb>) {
  let d = `M 0 0`;
  for (let i = 1; i <= 9; i++) d += ` Q ${i * 16 - 8} ${(r() - 0.5) * 40} ${i * 16} ${(r() - 0.5) * 14}`;
  page.drawSvgPath(d, { x, y, borderColor: color, borderWidth: 1.3 });
}

function stamp(page: PDFPage, x: number, y: number, bold: PDFFont, r: () => number) {
  const blue = rgb(0.18, 0.30, 0.62);
  page.drawCircle({ x, y, size: 46, borderColor: blue, borderWidth: 2.2, opacity: 0, borderOpacity: 0.7 });
  page.drawCircle({ x, y, size: 38, borderColor: blue, borderWidth: 0.8, opacity: 0, borderOpacity: 0.7 });
  page.drawText('SAMPLE', { x: x - 30, y: y - 6, size: 16, font: bold, color: blue, opacity: 0.75, rotate: degrees((r() - 0.5) * 20) });
}

type Ctx = { db: DB; key: Buffer; docs: Pick<Documents, 'stage'> };

/**
 * Adds the sample documents to demo data made by seedDemo:
 *  - two pilots "send" a new medical and passport from their phone, so the approval queue shows the reading
 *    feature (one matches what was typed; on the passport the pilot slipped on the expiry, and the app catches it);
 *  - a scan for every medical and identity document on file, for the uploads already waiting, and for the
 *    outside courses of a few sections, so binders and the flip-through view have pages to show.
 */
export async function addSampleDocuments(ctx: Ctx, o: { today?: string } = {}) {
  const { db, key } = ctx;
  const today = o.today ?? todayFn();
  const userId = (email: string) => (db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined)?.id;
  const admin = userId('admin@demo.local');
  if (!admin) return { documents: 0 };
  let made = 0;

  // ---- 1. Two uploads from the phone, with what the pilot typed ----
  const pilotByName = (name: string) => db.prepare('SELECT p.id, p.user_id, p.name FROM pilots p WHERE p.name = ?').get(name) as { id: number; user_id: number; name: string } | undefined;
  const send = async (pilotName: string, rule: string, typed: { completedOn?: string; documentExpiry?: string }, printed: { issued: string | null; expires?: string }, note: string, match?: RegExp) => {
    const p = pilotByName(pilotName);
    if (!p) return;
    const item = binderFor(db, p.id, today).find((i) => i.rule === rule && i.assignment === 'active' && (!match || match.test(i.name)));
    if (!item || item.pending) return;
    const rec = createRecord(db, key, { pilotId: p.id, itemId: item.itemId, ...typed, note }, p.user_id);
    const data = await samplePdf({ item: item.name, pilot: p.name, rule, issued: printed.issued, expires: printed.expires ?? rec.expiresOn, seed: rec.id });
    const doc = ctx.docs.stage({ pilotId: p.id, sectionId: sectionOf(db, item.itemId), filename: `${item.name} scan.pdf`, data, uploadedBy: p.user_id });
    db.prepare('UPDATE records SET document_id = ? WHERE id = ?').run(doc.id, rec.id);
    made++;
  };
  const exam = addDays(today, -6);
  await send('Sam Okafor', 'medical', { completedOn: exam }, { issued: exam }, 'New medical from my exam last week.');
  const issued = addDays(today, -20);
  const printedExpiry = addDays(addYears(issued, 10), -1);
  // The pilot slipped on the tens digit of the day (the 14th typed as the 4th): the queue shows the date on the page.
  const typo = addDays(printedExpiry, Number(printedExpiry.slice(8)) <= 18 ? 10 : -10);
  await send('Morgan Lavallee', 'document', { completedOn: issued, documentExpiry: typo }, { issued, expires: printedExpiry }, 'Renewed passport.', /passport/i);

  // ---- 2. A scan for records already on file or waiting ----
  const rows = db.prepare(`SELECT r.id, r.pilot_id, r.completed_on, r.expires_on, r.status, r.entered_by, ti.id AS item_id, ti.name AS item, ti.section_id, ti.rule, p.name AS pilot
    FROM records r JOIN training_items ti ON ti.id = r.item_id JOIN pilots p ON p.id = r.pilot_id
    WHERE r.document_id IS NULL AND r.status IN ('approved', 'pending')
      AND (r.status = 'pending' OR ti.rule IN ('medical', 'document') OR ti.section_id IN (SELECT section_id FROM training_items WHERE rule = 'recurrent' LIMIT 3))`).all() as any[];
  const link = db.prepare('UPDATE records SET document_id = ? WHERE id = ?');
  for (const r of rows) {
    const data = await samplePdf({ item: r.item, pilot: r.pilot, rule: r.rule, issued: r.completed_on, expires: r.rule === 'medical' || r.rule === 'document' || r.rule === 'recurrent' ? r.expires_on : null, seed: r.id });
    const doc = ctx.docs.stage({ pilotId: r.pilot_id, sectionId: r.section_id, filename: `${r.item} ${r.completed_on ?? ''}.pdf`.replace(' .pdf', '.pdf'), data, uploadedBy: r.status === 'pending' ? r.entered_by : admin });
    link.run(doc.id, r.id);
    made++;
  }
  return { documents: made };
}

function sectionOf(db: DB, itemId: number) {
  return (db.prepare('SELECT section_id FROM training_items WHERE id = ?').get(itemId) as { section_id: number }).section_id;
}
