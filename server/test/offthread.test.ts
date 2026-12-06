// Heavy PDF work runs in a worker thread (lib/offthread.ts): same answers as on the main thread, and the main
// thread keeps answering while it runs.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { offthread, stopOffthread } from '../src/lib/offthread.js';
import { readText } from '../src/lib/doctext.js';

let before: string | undefined;
beforeAll(() => { before = process.env.PB_OFFTHREAD; process.env.PB_OFFTHREAD = 'on'; });
afterAll(async () => { await stopOffthread(); if (before === undefined) delete process.env.PB_OFFTHREAD; else process.env.PB_OFFTHREAD = before; });

async function textPdf(pages: number) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const p = doc.addPage([612, 792]);
    for (let l = 0; l < 40; l++) p.drawText(`Page ${i + 1} line ${l + 1}: pilot proficiency check completed, licence valid, medical category 1`, { x: 40, y: 750 - l * 18, size: 10, font });
  }
  return Buffer.from(await doc.save());
}

describe('PDF work off the main thread', () => {
  it('reads a document the same as the main thread does, while the main thread keeps answering', async () => {
    const pdf = await textPdf(60);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    const t0 = Date.now();
    const off = await offthread('readText', pdf, 'application/pdf');
    const took = Date.now() - t0;
    clearInterval(timer);
    const inline = await readText(pdf, 'application/pdf');
    expect(off).toEqual(inline);
    expect(off.pages).toHaveLength(60);
    // The main thread ran its timer throughout instead of freezing for the whole job.
    expect(ticks).toBeGreaterThan(Math.min(10, took / 20));
  }, 120_000);

  it('gives Buffers back, adds the text layer, and draws a form', async () => {
    const pdf = await textPdf(2);
    const text = await offthread('readText', pdf, 'application/pdf');
    const layered = await offthread('withTextLayer', pdf, text);
    expect(Buffer.isBuffer(layered)).toBe(true);
    expect((await PDFDocument.load(layered)).getPageCount()).toBe(2);
    const form = await offthread('renderFormPdf', { template: 'PPC', pilot: 'Sam Okafor', completedOn: '2026-12-01', result: 'pass', fields: [{ key: 'remarks', label: 'Remarks', type: 'text' } as any], data: { remarks: 'Good' }, signers: [] });
    expect(Buffer.isBuffer(form)).toBe(true);
    expect(form.subarray(0, 5).toString()).toBe('%PDF-');
  }, 60_000);

  it('a job that fails comes back as an error, and the worker keeps going', async () => {
    await expect((offthread as any)('noSuchJob')).rejects.toThrow(/Unknown job/);
    const again = await offthread('readText', await textPdf(1), 'application/pdf');
    expect(again.pages).toHaveLength(1);
  }, 60_000);
});
