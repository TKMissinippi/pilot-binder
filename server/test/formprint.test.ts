// How the answers look on a filed official form: every answer inside its own box, all one size (a mark in a taller
// row is not printed bigger than the rest), and short answers such as S or U marks centred in their column. The
// screen uses the same sizes (formRules.boxText). This is the check that would have caught marks of different sizes.
import { describe, it, expect } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { fillFormPdf, readFormPdf } from '../src/lib/formPdf.js';
import { officialPdf } from './helpers/official.js';

describe('printing answers on an official form', () => {
  it('puts every answer inside its box, at one size, with short marks centred', async () => {
    const blank = await officialPdf();
    const { fields } = await readFormPdf(blank);
    const data: Record<string, string | boolean> = {};
    for (const f of fields) {
      if (f.type === 'checkbox') data[f.key] = f.pdfName === 'passed' || f.pdfName === 'designated_training_pilot';
      else if (f.type === 'date') data[f.key] = '2026-12-04';
      else if (f.type !== 'signature') data[f.key] = /_mark$/.test(f.pdfName!) ? 'S' : f.pdfName === 'ptr_initials' ? 'TK' : `Sample ${f.key.length}`;
    }
    // The office boxes (PTR initials and date) are printed too: as they are once the form is approved.
    const out = await fillFormPdf({ original: blank, template: 'DEMO', version: 1, pilot: 'Pat Example', completedOn: '2026-12-04', result: 'pass', fields, data, signers: [], office: { name: 'Taiyo Kinemura', at: '2026-12-05T15:00:00Z' } });
    const doc = await pdfjs.getDocument({ data: new Uint8Array(out), verbosity: 0 } as any).promise;
    const items = (await (await doc.getPage(1)).getTextContent()).items
      .map((i: any) => ({ s: (i.str as string).trim(), x: i.transform[4] as number, y: i.transform[5] as number, size: Math.hypot(i.transform[0], i.transform[1]), w: i.width as number }))
      .filter((i) => i.s);
    await doc.loadingTask.destroy();
    const sizes: number[] = [];
    for (const f of fields.filter((x) => x.type === 'text' || x.type === 'date')) {
      const want = f.type === 'date' ? 'Dec 4, 2026' : String(data[f.key]);
      const p = f.place!;
      // The answer printed inside this box (the form's own labels sit outside the boxes).
      const hit = items.find((i) => i.s === want && i.x >= p.x - 0.5 && i.x <= p.x + p.w && i.y >= p.y - 1 && i.y <= p.y + p.h);
      expect(hit, `${f.pdfName}: "${want}" printed inside its box`).toBeTruthy();
      expect(hit!.x + hit!.w, `${f.pdfName}: does not run out of its box`).toBeLessThanOrEqual(p.x + p.w + 0.5);
      sizes.push(hit!.size);
      // A tall row: the mark sits on the top line, level with the row's label, not across the rule in the middle.
      if (f.pdfName === 'row5_mark') expect(hit!.y, 'row5_mark: on the top line of a tall box').toBeGreaterThan(p.y + p.h / 2);
      if (/_mark$|initials/.test(f.pdfName!)) expect(Math.abs(hit!.x + hit!.w / 2 - (p.x + p.w / 2)), `${f.pdfName}: centred`).toBeLessThan(2);
    }
    expect(Math.max(...sizes) - Math.min(...sizes), `one size for every answer (got ${[...new Set(sizes.map((s) => s.toFixed(1)))].join(', ')})`).toBeLessThan(0.5);
  });

  it('shrinks a long answer just enough to stay inside a narrow box', async () => {
    const blank = await officialPdf();
    const { fields } = await readFormPdf(blank);
    const lic = fields.find((f) => f.pdfName === 'licence_number_2')!;
    const out = await fillFormPdf({ original: blank, template: 'DEMO', version: 1, pilot: 'Pat Example', completedOn: '2026-12-04', result: 'pass', fields, data: { [lic.key]: 'ATPL-A 488120 (Canada) extra words' }, signers: [] });
    const doc = await pdfjs.getDocument({ data: new Uint8Array(out), verbosity: 0 } as any).promise;
    const hit = (await (await doc.getPage(1)).getTextContent()).items.find((i: any) => i.str.startsWith('ATPL-A 488120')) as any;
    await doc.loadingTask.destroy();
    expect(hit.transform[4] + hit.width).toBeLessThanOrEqual(lic.place!.x + lic.place!.w + 0.5);
  });
});

describe('a fillable box moved in the app', () => {
  it('prints the answer where the box is now, not where the PDF had it', async () => {
    const blank = await officialPdf();
    const { fields } = await readFormPdf(blank);
    const reg = fields.find((f) => f.pdfName === 'registration')!;
    const moved = fields.map((f) => (f === reg ? { ...f, place: { ...f.place!, x: f.place!.x + 40, y: f.place!.y - 20 } } : f));
    const out = await fillFormPdf({ original: blank, template: 'DEMO', version: 2, pilot: 'Pat Example', completedOn: '2026-12-04', result: 'pass', fields: moved, data: { [reg.key]: 'C-GMSA' }, signers: [] });
    const doc = await pdfjs.getDocument({ data: new Uint8Array(out), verbosity: 0 } as any).promise;
    const hit = (await (await doc.getPage(1)).getTextContent()).items.find((i: any) => i.str === 'C-GMSA') as any;
    await doc.loadingTask.destroy();
    expect(hit.transform[4]).toBeGreaterThanOrEqual(reg.place!.x + 40);
    expect(hit.transform[5]).toBeLessThan(reg.place!.y);
  });
});

describe('a form whose boxes write their text settings with escapes', () => {
  // Some PDF editors save a box's font as \057Helvetica (an escaped "/"). The December 2026 training forms are made
  // that way: before this was handled, no answer could be put in its box and every one went to the signing record.
  it('prints the answers in their boxes, not on the signing record', async () => {
    const { PDFDocument, PDFName, PDFString } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const form = doc.getForm();
    const add = (name: string, y: number) => {
      const t = form.createTextField(name);
      t.addToPage(page, { x: 100, y, width: 200, height: 20 });
      t.acroField.dict.set(PDFName.of('DA'), PDFString.of('0 0 0 rg\\012\\057Helvetica 9 Tf'));
    };
    add('pilots_name', 700); add('aircraft_type', 650);
    const blank = Buffer.from(await doc.save());
    const { fields } = await readFormPdf(blank);
    const data = Object.fromEntries(fields.map((f) => [f.key, f.pdfName === 'aircraft_type' ? 'C208B' : 'Pat Example']));
    const out = await fillFormPdf({ original: blank, template: 'DEMO', version: 1, pilot: 'Pat Example', completedOn: '2026-12-04', result: 'pass', fields, data, signers: [] });
    const read = await pdfjs.getDocument({ data: new Uint8Array(out), verbosity: 0 } as any).promise;
    const text = async (n: number) => (await (await read.getPage(n)).getTextContent()).items.map((i: any) => i.str).join(' ');
    const [form1, record] = [await text(1), await text(2)];
    await read.loadingTask.destroy();
    expect(form1).toContain('C208B');
    expect(form1).toContain('Pat Example');
    expect(record).not.toContain('Answers not printed on the form above');
  });
});
