// Boxes drawn on a flat PDF form (one with no fillable fields): each answer is printed inside its box on the original
// page, a tick box gets an X only when ticked, long text wraps down from the top of its box, and the signature is
// drawn in its box. The signing record page follows as for any form.
import { describe, it, expect } from 'vitest';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { fillFormPdf } from '../src/lib/formPdf.js';
import { grayPng } from '../src/lib/png.js';
import type { FieldDef } from '../src/lib/forms.js';

async function flatPdf() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('DEMO FLAT FORM - SAMPLE ONLY', { x: 60, y: 740, size: 14, font });
  return Buffer.from(await pdf.save());
}
async function items(pdf: Buffer, n = 1) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdf), verbosity: 0 } as any).promise;
  const out = (await (await doc.getPage(n)).getTextContent()).items.map((i: any) => ({ s: i.str as string, x: i.transform[4] as number, y: i.transform[5] as number }));
  const pages = doc.numPages;
  await doc.loadingTask.destroy();
  return { out, pages };
}

describe('boxes drawn on a flat form', () => {
  it('prints each answer inside its box', async () => {
    const fields = [
      { key: 'aircraft', label: 'Aircraft', type: 'text', place: { page: 0, x: 220, y: 600, w: 200, h: 20 } },
      { key: 'notes', label: 'Notes', type: 'textarea', place: { page: 0, x: 60, y: 400, w: 300, h: 100 } },
      { key: 'brief', label: 'Briefing', type: 'checkbox', place: { page: 0, x: 60, y: 560, w: 14, h: 14 } },
      { key: 'other', label: 'Other', type: 'checkbox', place: { page: 0, x: 90, y: 560, w: 14, h: 14 } },
      { key: 'when', label: 'Date', type: 'date', place: { page: 0, x: 220, y: 630, w: 120, h: 20 } },
      { key: 'sig', label: 'Examiner signature', type: 'signature', signer: 'examiner', place: { page: 0, x: 60, y: 200, w: 200, h: 50 } },
    ] as FieldDef[];
    const g = Buffer.alloc(300 * 100, 255); for (let x = 20; x < 280; x++) g[50 * 300 + x] = 0;
    const out = await fillFormPdf({
      original: await flatPdf(), template: 'DEMO flat', version: 1, pilot: 'Pat Example', completedOn: '2026-12-05', result: 'pass', fields,
      data: { aircraft: 'BE20 C-DEMO', notes: 'A long comment that wraps onto more than one line inside its box on the form.', brief: true, other: false, when: '2026-12-05' },
      signers: [{ step: 0, stepName: 'Examiner', name: 'Demo Examiner', png: grayPng(g, 300, 100), at: '2026-12-05T10:00:00.000Z' }],
    });
    const { out: t, pages } = await items(out);
    expect(pages).toBe(2);   // the form, then the signing record
    const find = (s: string) => t.find((i) => i.s.includes(s));
    const ac = find('BE20 C-DEMO')!;
    expect(ac.x).toBeGreaterThanOrEqual(220); expect(ac.x).toBeLessThan(230);
    expect(ac.y).toBeGreaterThanOrEqual(600); expect(ac.y).toBeLessThan(620);
    expect(find('Dec 5, 2026')!.y).toBeGreaterThanOrEqual(630);
    // Long text: first line near the top of the box, the rest below it, all inside.
    const lines = t.filter((i) => i.x >= 60 && i.x < 70 && i.y >= 400 && i.y <= 500 && i.s.trim());
    expect(lines.length).toBeGreaterThan(1);
    expect(Math.max(...lines.map((l) => l.y))).toBeGreaterThan(480);
    // Ticked: one X in its box; the unticked box stays empty.
    const xs = t.filter((i) => i.s === 'X');
    expect(xs).toHaveLength(1);
    expect(xs[0].x).toBeGreaterThanOrEqual(60); expect(xs[0].x).toBeLessThan(74);
    expect(t.some((i) => i.s === 'No' || i.s === 'Yes')).toBe(false);
  });
});
