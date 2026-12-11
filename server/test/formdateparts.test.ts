// A date the form prints as three blanks, "____ - ____ - ____ (dd/mm/yr)": a box over each, marked Day, Month and
// Year. The answer is one date, kept on the Day box; each box is printed with its own part on the filed form.
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { fillFormPdf } from '../src/lib/formPdf.js';
import { fillablePdf } from '../src/lib/formFillable.js';
import { checkAnswers, datePartText, withDatePart, partName } from '../src/lib/formRules.js';
import { validateFormData, type FieldDef } from '../src/lib/forms.js';
import { grayPng } from '../src/lib/png.js';

/** A flat one-page form (no fillable boxes) with "Competency Check Date" printed over three short lines. */
async function flatForm() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('DEMO COMPETENCY CHECK - SAMPLE ONLY', { x: 60, y: 740, size: 12, font });
  page.drawText('Competency Check Date', { x: 60, y: 704, size: 9, font });
  for (const x of [200, 240, 280]) page.drawLine({ start: { x, y: 700 }, end: { x: x + 30, y: 700 }, thickness: 0.6 });
  page.drawText('(dd/mm/yr)', { x: 225, y: 690, size: 7, font });
  return Buffer.from(await pdf.save());
}
const fields: FieldDef[] = [
  { key: 'check_date', label: 'Competency Check Date', type: 'date', required: true, datePart: 'day', dateStyle: 'dd/mm/yy', place: { page: 0, x: 200, y: 700, w: 30, h: 12 } },
  { key: 'check_date_m', label: 'Month', type: 'date', required: false, datePart: 'month', partOf: 'check_date', place: { page: 0, x: 240, y: 700, w: 30, h: 12 } },
  { key: 'check_date_y', label: 'Year', type: 'date', required: false, datePart: 'year', partOf: 'check_date', place: { page: 0, x: 280, y: 700, w: 30, h: 12 } },
];
async function wordsOf(pdf: Buffer) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 } as any).promise;
  const items = (await (await doc.getPage(1)).getTextContent()).items.map((i: any) => ({ s: i.str as string, x: i.transform[4] as number, y: i.transform[5] as number })).filter((i) => i.s.trim());
  await doc.loadingTask.destroy();
  return items;
}
const sig = () => grayPng(Buffer.alloc(40 * 20, 0), 40, 20);

describe('a date in day, month and year boxes', () => {
  it('is typed box by box into one date', () => {
    let v = withDatePart('', 'day', '7');
    expect(v).toBe('7//');
    v = withDatePart(v, 'month', '12');
    expect(v).toBe('7/12/');
    v = withDatePart(v, 'year', '26', 'dd/mm/yy', '2026-12-11');
    expect(v).toBe('2026-12-07');
    // Each box shows its own part, the year as the form prints it.
    expect(['day', 'month', 'year'].map((p) => datePartText(v, p as 'day', 'dd/mm/yy'))).toEqual(['07', '12', '26']);
    expect(datePartText(v, 'year', 'dd/mm/yyyy')).toBe('2026');
    // Changing one box keeps the other two; figures only; clearing all three clears the date.
    expect(withDatePart(v, 'day', '15', 'dd/mm/yy', '2026-12-11')).toBe('2026-12-15');
    expect(withDatePart(v, 'month', 'ab3', 'dd/mm/yy', '2026-12-11')).toBe('2026-03-07');
    expect(withDatePart(withDatePart(withDatePart(v, 'day', ''), 'month', ''), 'year', '')).toBe('');
    expect(partName('check_date', 'month')).toBe('check_date__month');
    expect(partName('check_date', 'day')).toBe('check_date');
  });

  it('asks for the part still missing, and for a real date', () => {
    const msg = (v: string) => checkAnswers(fields, { check_date: v }, { today: '2026-12-11' }).map((p) => `${p.key}: ${p.message}`);
    expect(msg('7/12/')).toEqual(['check_date: Competency Check Date: fill in the year']);
    expect(msg('//26')).toEqual(['check_date: Competency Check Date: fill in the day and month']);
    expect(msg('31/02/26')).toEqual(['check_date: Competency Check Date: 31/02/26 is not a real date']);
    expect(msg('')).toEqual(['check_date: Competency Check Date is required']);
    expect(msg('2026-12-07')).toEqual([]);
    // The Month and Year boxes hold nothing of their own: the server keeps the date on the Day box only.
    expect(validateFormData(fields, { check_date: '2026-12-07', check_date_m: 'x' }, { today: '2026-12-11' })).toEqual({ data: { check_date: '2026-12-07' }, problems: [] });
  });

  it('prints the day, month and year each in its own blank on the filed form', async () => {
    const out = await fillFormPdf({ original: await flatForm(), template: 'DEMO', version: 1, pilot: 'Pat Example', completedOn: '2026-12-07', result: 'pass', fields,
      data: { check_date: '2026-12-07' }, signers: [{ step: 0, stepName: 'Examiner', name: 'chief', at: '2026-12-07T20:00:00Z', png: sig() }] });
    const words = await wordsOf(out);
    const at = (s: string) => words.find((w) => w.s === s && w.y > 695 && w.y < 715)?.x ?? -1;
    expect(at('07')).toBeGreaterThanOrEqual(200); expect(at('07')).toBeLessThan(230);
    expect(at('12')).toBeGreaterThanOrEqual(240); expect(at('12')).toBeLessThan(270);
    expect(at('26')).toBeGreaterThanOrEqual(280); expect(at('26')).toBeLessThan(310);
    expect(words.some((w) => /Dec 7, 2026|07\/12\/26/.test(w.s))).toBe(false);
  });

  it('gives the form to fill in offline a box for each part', async () => {
    const pdf = await fillablePdf({ original: await flatForm(), form: 'DEMO', version: 1, templateId: 1, pilotId: 1, pilot: 'Pat Example', itemId: null,
      fields, values: {}, grades: [], clientId: 'c1', issuedAt: '2026-12-07T00:00:00Z', ownDate: true, ownResult: false });
    const names = (await PDFDocument.load(pdf)).getForm().getFields().map((f) => f.getName());
    expect(names).toEqual(expect.arrayContaining(['check_date', 'check_date__month', 'check_date__year']));
  });
});
