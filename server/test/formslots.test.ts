// What the printed page says about a form's boxes: an unnamed tick box beside "Passed" is the Passed box, and a date
// box over "__/__/__ (dd/mm/yy)" is filled into those slots in that style.
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFormPdf, fillFormPdf } from '../src/lib/formPdf.js';
import { resultBoxes, formResult, type RuleField } from '../src/lib/formRules.js';
import { grayPng } from '../src/lib/png.js';
import { validateFormData } from '../src/lib/forms.js';

/** A one-page form whose tick boxes and date box are named like most office PDFs: Check Box1, Check Box2, Valid to. */
async function plainForm() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const form = pdf.getForm();
  const t = (s: string, x: number, y: number, size = 9) => page.drawText(s, { x, y, size, font });
  t('DEMO CHECK FORM - SAMPLE ONLY', 60, 740, 12);
  t('Passed', 60, 600); form.createCheckBox('Check Box1').addToPage(page, { x: 92, y: 598, width: 10, height: 10 });
  t('Failed', 120, 600); form.createCheckBox('Check Box2').addToPage(page, { x: 150, y: 598, width: 10, height: 10 });
  t('Valid to', 60, 560);
  t('/', 140, 562); t('/', 175, 562); t('(dd/mm/yy)', 130, 550, 7);
  form.createTextField('Valid to').addToPage(page, { x: 100, y: 558, width: 120, height: 14, borderWidth: 0 });
  t('Date of check', 60, 520);
  form.createTextField('Date of check').addToPage(page, { x: 130, y: 516, width: 120, height: 14, borderWidth: 0 });
  // A blank row of the marks table: a box for the check's name, then its mark.
  form.createTextField('Text9').addToPage(page, { x: 60, y: 480, width: 100, height: 12, borderWidth: 0 });
  form.createTextField('row9_mark').addToPage(page, { x: 162, y: 480, width: 30, height: 12, borderWidth: 0 });
  return Buffer.from(await pdf.save());
}
async function wordsOf(pdf: Buffer) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 } as any).promise;
  const items = (await (await doc.getPage(1)).getTextContent()).items.map((i: any) => ({ s: i.str as string, x: i.transform[4] as number, y: i.transform[5] as number })).filter((i) => i.s.trim());
  await doc.loadingTask.destroy();
  return items;
}
const sig = () => { const g = Buffer.alloc(40 * 20, 0); return grayPng(g, 40, 20); };

describe('reading a form by what is printed on it', () => {
  it('names unnamed tick boxes by the word beside them, so Passed and Failed are read as the result', async () => {
    const r = await readFormPdf(await plainForm());
    const by = Object.fromEntries(r.fields.map((f) => [f.pdfName, f]));
    expect(by['Check Box1'].label).toBe('Passed');
    expect(by['Check Box2'].label).toBe('Failed');
    expect(resultBoxes(r.fields)).toMatchObject({ pass: { pdfName: 'Check Box1' }, fail: { pdfName: 'Check Box2' } });
    expect(formResult(r.fields, { [by['Check Box1'].key]: true })).toBe('pass');
    // The date style printed under the box; a date box without one keeps the long style.
    expect(by['Valid to']).toMatchObject({ type: 'date', dateStyle: 'dd/mm/yy' });
    expect(by['Date of check'].dateStyle).toBeUndefined();
    // A mark in a blank row needs the name of the check beside it.
    expect(by.Text9).toMatchObject({ label: 'Name of the check for Row9 mark', requiredIf: { key: by.row9_mark.key } });
    expect(validateFormData(r.fields, { [by.row9_mark.key]: '4' }, { today: '2026-12-08' }).problems.join(' ')).toMatch(/Name of the check for Row9 mark is needed/);
    expect(validateFormData(r.fields, { [by.row9_mark.key]: '4', [by.Text9.key]: 'Engine fire', [by['Check Box1'].key]: true }, { today: '2026-12-08' }).problems).toEqual([]);
  });

  it('reads Passed and Failed at the end of a longer label or name, but not when several boxes say so', () => {
    const box = (key: string, label: string, pdfName?: string): RuleField & { pdfName?: string } => ({ key, label, type: 'checkbox', pdfName });
    expect(resultBoxes([box('a', 'Competency check: Passed'), box('b', 'Competency check: Failed')])).toMatchObject({ pass: { key: 'a' }, fail: { key: 'b' } });
    expect(resultBoxes([box('a', 'Box A', 'overall_result_pass'), box('b', 'Box B', 'overall_result_fail')])).toMatchObject({ pass: { key: 'a' }, fail: { key: 'b' } });
    expect(resultBoxes([box('a', 'Row 1 not competent'), box('b', 'Row 1: competent')])).toMatchObject({ pass: { key: 'b' }, fail: { key: 'a' } });
    // Every row with its own Competent box: not one result, so the examiner is asked instead.
    expect(resultBoxes([box('a', 'Row 1: competent'), box('b', 'Row 2: competent'), box('c', 'Overall: failed')])).toBeNull();
  });

  it('writes a date into the form\'s own day, month and year slots', async () => {
    const original = await plainForm();
    const { fields } = await readFormPdf(original);
    const by = Object.fromEntries(fields.map((f) => [f.pdfName, f]));
    const out = await fillFormPdf({ original, template: 'DEMO', version: 1, pilot: 'Pat Example', completedOn: '2026-12-07', result: 'pass', fields,
      data: { [by['Valid to'].key]: '2028-01-01', [by['Date of check'].key]: '2026-12-07', [by['Check Box1'].key]: true },
      signers: [{ step: 0, stepName: 'Examiner', candidate: false, name: 'chief', at: '2026-12-07T20:00:00Z', png: sig() }] });
    const words = await wordsOf(out);
    const at = (s: string) => words.filter((w) => w.s === s && w.y > 540 && w.y < 580).map((w) => w.x);
    // 01 before the first slash, 01 between them, 28 after the second: never "Jan 1, 2028" across the slashes.
    expect(at('01').sort((a, b) => a - b)).toEqual([expect.any(Number), expect.any(Number)]);
    const [d, m] = at('01').sort((a, b) => a - b);
    expect(d).toBeLessThan(140); expect(m).toBeGreaterThan(140); expect(m).toBeLessThan(175);
    expect(at('28')[0]).toBeGreaterThan(175);
    expect(words.some((w) => /Jan 1, 2028/.test(w.s))).toBe(false);
    // A date box with no slots and no style keeps the long style.
    expect(words.some((w) => w.s.includes('Dec 7, 2026') && w.y > 510 && w.y < 535)).toBe(true);
  });
});
