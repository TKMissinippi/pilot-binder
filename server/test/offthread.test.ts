// Heavy PDF work runs in a worker thread (lib/offthread.ts): same answers as on the main thread, and the main
// thread keeps answering while it runs.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import fs from 'node:fs';
import path from 'node:path';
import { offthread, stopOffthread } from '../src/lib/offthread.js';
import { readText, ocrStats, closeOcr, toPgm, MAX_OCR_PIXELS, plainText, wordsOf } from '../src/lib/doctext.js';
import type { ScanPage } from '../src/lib/backscan.js';

const fixture = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', ...p));

let before: string | undefined;
beforeAll(() => { before = process.env.PB_OFFTHREAD; process.env.PB_OFFTHREAD = 'on'; });
afterAll(async () => { await stopOffthread(); await closeOcr(); if (before === undefined) delete process.env.PB_OFFTHREAD; else process.env.PB_OFFTHREAD = before; });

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

// The hosted beta ran out of its 512 MB when a back-scan, a scanned form and an upload were read at once: each thread
// had its own OCR engine and PDF reader. These check the pieces of the fix; deploy/beta/memory.mjs (CI, beta-image)
// measures the whole server on 512 MB.
describe('memory', () => {
  it('reads pictures from the PDF worker on the main thread\'s one OCR engine', async () => {
    await closeOcr();
    const starts = ocrStats.starts;
    const t = await offthread('readText', fixture('scan-medical.pdf'), 'application/pdf');
    expect(t.pages[0].source).toBe('ocr');
    expect(wordsOf(plainText(t))).toContain('medical');
    // The engine that read it is this thread's: the worker started none of its own.
    expect(ocrStats.starts).toBe(starts + 1);
    expect(ocrStats.running).toBe(true);
    await offthread('readText', fixture('scan-medical.pdf'), 'application/pdf');
    expect(ocrStats.starts).toBe(starts + 1);
  }, 120_000);

  it('reads a back-scan in the worker, handing each page back as it is read, a run of pages at a time', async () => {
    const pages: ScanPage[] = [];
    const r = await offthread('readScanPages', fixture('memory', 'scanned-binder.pdf'), { from: 3, count: 4 }, (p: ScanPage) => { pages.push(p); });
    expect(r).toMatchObject({ total: 24, tooMany: false, last: 6 });
    expect(pages.map((p) => p.n)).toEqual([3, 4, 5, 6]);
    expect(Buffer.isBuffer(pages[0].page.thumb)).toBe(true);
    const first = await offthread('readScanPages', fixture('memory', 'scanned-binder.pdf'), { from: 1, count: 1, ocr: false }, () => {});
    expect(first.last).toBe(1);
  }, 180_000);

  it('finds a scanned form\'s answer boxes in the worker', async () => {
    const r = await offthread('detectFields', fixture('scan-check-form.pdf'), { used: new Set(['x']) });
    expect(r.scanned).toBe(1);
    expect(r.fields.length).toBeGreaterThan(3);
  }, 120_000);

  it('scales a very large scan down before reading it, keeping its shape', () => {
    const W = 5100, H = 6600; // a letter page at 600 dpi: 33.7 million pixels
    const im = toPgm({ width: W, height: H, kind: 1, data: new Uint8Array(Math.ceil(W / 8) * H) });
    expect(im.w * im.h).toBeLessThanOrEqual(MAX_OCR_PIXELS);
    expect(im.w).toBe(2550); // read at 300 dpi
    expect(im.h).toBe(3300);
    // The pixels and the PNM share one buffer (no second copy of the page).
    expect(im.gray.buffer).toBe(im.pgm.buffer);
    expect(im.pgm.length - im.gray.length).toBe(`P5\n${im.w} ${im.h}\n255\n`.length);
  });
});
