// Double-sided paper scanned in two passes: the fronts, then the whole stack turned over and the backs (which come
// out last sheet first). The pages are put back in the order of the paper, checked, and only then split.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { closeOcr, eachPdfPage } from '../src/lib/doctext.js';
import { duplexSheets, pageOrder, suggestBacks, separatorSheets, startBackscanWorker, joinScans, readPage } from '../src/lib/backscan.js';

const here = path.dirname(fileURLToPath(import.meta.url));
import { grayPng } from '../src/lib/png.js';
import { testApp } from './helpers/app.js';

afterAll(async () => { await closeOcr(); });

describe('pairing fronts and backs', () => {
  it('puts reversed backs behind their fronts: F1 B(n) F2 B(n-1) ...', () => {
    // Fronts are pages 1-4, backs 5-8 scanned last sheet first: page 8 is the back of sheet 1.
    expect(duplexSheets(8, { fronts: 4, backs: 'reversed' })).toEqual([
      { sheet: 1, front: 1, back: 8 }, { sheet: 2, front: 2, back: 7 }, { sheet: 3, front: 3, back: 6 }, { sheet: 4, front: 4, back: 5 }]);
    expect(pageOrder(8, { fronts: 4, backs: 'reversed', confirmed: true, combined: false })).toEqual([1, 8, 2, 7, 3, 6, 4, 5]);
    expect(pageOrder(8, { fronts: 4, backs: 'in_order', confirmed: true, combined: false })).toEqual([1, 5, 2, 6, 3, 7, 4, 8]);
    expect(pageOrder(5, null)).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps every page when the two passes have different counts', () => {
    // One back fewer: with the stack turned over, the backs line up from the first sheet, and the last front has none.
    expect(duplexSheets(7, { fronts: 4, backs: 'reversed' })).toEqual([
      { sheet: 1, front: 1, back: 7 }, { sheet: 2, front: 2, back: 6 }, { sheet: 3, front: 3, back: 5 }, { sheet: 4, front: 4, back: null }]);
    // One back more: the extra one is kept, as a sheet with no front.
    const more = duplexSheets(7, { fronts: 3, backs: 'reversed' });
    expect(more.flatMap((s) => [s.front, s.back]).filter((n) => n != null).sort((a, b) => a! - b!)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(more[3]).toEqual({ sheet: 4, front: null, back: 4 });
    // One file of fronts then backs, odd length: the first half (rounded up) are the fronts until told otherwise.
    expect(duplexSheets(5, { fronts: null, backs: 'in_order' }).map((s) => [s.front, s.back])).toEqual([[1, 4], [2, 5], [3, null]]);
  });

  it('tells which way round the backs are from the separator sheets\' blank backs', () => {
    const k = (n: number, kind: any, words = 0) => [n, { n, kind, words }] as const;
    // Sheets: pilot sheet, section sheet, a two-sided document. Backs reversed: 4 = the document's back, 5 = the
    // section sheet's back (blank), 6 = the pilot sheet's back (blank).
    const kinds = new Map([k(1, 'pilot'), k(2, 'section'), k(3, 'content', 40), k(4, 'content', 30), k(5, 'blank'), k(6, 'blank')]);
    expect(suggestBacks(6, 3, kinds)).toBe('reversed');
    // The backs rescanned in the same order: 4 and 5 blank, 6 the document's back.
    const same = new Map([k(1, 'pilot'), k(2, 'section'), k(3, 'content', 40), k(4, 'blank'), k(5, 'blank'), k(6, 'content', 30)]);
    expect(suggestBacks(6, 3, same)).toBe('in_order');
    expect(suggestBacks(4, 2, new Map([k(1, 'content', 5), k(2, 'content', 5), k(3, 'content', 5), k(4, 'content', 5)]))).toBeNull();
  });
});

/** A scanned page with nothing on it but paper (a blank back), or with a grey shape and no words (a separator
 *  sheet seen through the paper). */
function scannedBack(showThrough = false) {
  const W = 850, H = 1100;
  const g = Buffer.alloc(W * H, 248);
  if (showThrough) for (let y = 300; y < 700; y++) g.fill(120, y * W + 200, y * W + 650);
  return grayPng(g, W, H);
}

/** Two passes over a five-sheet stack: pilot sheet, section sheet, a two-sided document, a break sheet, then a
 *  document printed on both sides. Returns the fronts and the backs as the feeder gives them (backs last sheet first). */
async function twoPasses(pilotId: number, sectionId: number, db: any) {
  const sheets = await PDFDocument.load(await separatorSheets(db, { pilotId, sectionIds: [sectionId], breaks: 1 }));
  const fronts = await PDFDocument.create();
  const backs = await PDFDocument.create();
  const font = await fronts.embedFont(StandardFonts.Helvetica);
  const bfont = await backs.embedFont(StandardFonts.Helvetica);
  const text = (doc: PDFDocument, f: any, s: string) => doc.addPage([612, 792]).drawText(s, { x: 50, y: 700, size: 12, font: f });
  const image = async (doc: PDFDocument, png: Buffer) => { const im = await doc.embedPng(png); doc.addPage([612, 792]).drawImage(im, { x: 0, y: 0, width: 612, height: 792 }); };
  const [pilot, section, brk] = await fronts.copyPages(sheets, [0, 1, 2]);
  fronts.addPage(pilot); fronts.addPage(section);
  text(fronts, font, 'Medical certificate, page 1 of 2. Category 1.');
  fronts.addPage(brk);
  text(fronts, font, 'Dangerous goods training record, page 1 of 2.');
  // The backs, last sheet first.
  text(backs, bfont, 'Dangerous goods training record, page 2 of 2.');
  await image(backs, scannedBack());          // the break sheet's back
  text(backs, bfont, 'Medical certificate, page 2 of 2. Signed by the examiner.');
  await image(backs, scannedBack(true));      // the section sheet's back, the sheet showing through
  await image(backs, scannedBack());          // the pilot sheet's back
  return { fronts: Buffer.from(await fronts.save()), backs: Buffer.from(await backs.save()) };
}

describe('back-scanning double-sided paper in two passes', () => {
  it('joins two scans unchanged, fronts first', async () => {
    const a = await PDFDocument.create(); a.addPage(); a.addPage();
    const b = await PDFDocument.create(); b.addPage();
    const j = await joinScans(Buffer.from(await a.save()), Buffer.from(await b.save()));
    expect([j.fronts, j.backs]).toEqual([2, 1]);
    expect((await PDFDocument.load(j.pdf)).getPageCount()).toBe(3);
  });

  it('joins the office copier\'s "compact" PDFs without spoiling them: the section sheet is still found', async () => {
    const copier = fs.readFileSync(path.join(here, 'fixtures', 'scanners', 'mrc-jbig2-stencil-mask.pdf'));
    const g4 = fs.readFileSync(path.join(here, 'fixtures', 'scanners', 'ccitt.pdf'));
    const j = await joinScans(copier, g4);
    const before: string[] = [], after: string[] = [];
    for (const [pdf, out] of [[Buffer.concat([copier]), before], [j.pdf, after]] as const) await eachPdfPage(pdf, async (p) => { if (p.n <= j.fronts) out.push((await readPage(p, { ocr: false })).kind); });
    expect(before).toContain('section');
    expect(after).toEqual(before);
  }, 60_000);

  it('pairs the passes, waits for the pairs to be checked, then splits in the order of the paper', async () => {
    const t = await testApp();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      const med = (t.db.prepare("SELECT id FROM sections WHERE num = '03'").get() as { id: number }).id;
      const { fronts, backs } = await twoPasses(p.pid, med, t.db);
      t.addUser('admin@x.ca', 'admin');
      const admin = await t.login('admin@x.ca');

      // Both files are needed, and only in two-pass mode.
      expect((await admin.upload('/api/backscan', fronts, 'fronts.pdf', { duplex: 'two' })).status).toBe(400);
      expect((await admin.upload('/api/backscan', fronts, 'fronts.pdf', {}, 'POST', [{ field: 'backs', filename: 'backs.pdf', data: backs }])).status).toBe(400);
      const up = await admin.upload('/api/backscan', fronts, 'fronts.pdf', { duplex: 'two' }, 'POST', [{ field: 'backs', filename: 'backs.pdf', data: backs }]);
      expect(up.status).toBe(200);
      const id = (up.body as any).id;

      const w = startBackscanWorker({ db: t.db, key: t.ctx.key, files: t.ctx.batches, autostart: false, ocr: false });
      expect(await w.runOnce()).toBe(true);

      // Read, but not split: the pairs are shown first. The separator sheets' blank backs say the backs are reversed.
      let d = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(d.batch.state).toBe('ready');
      expect(d.batch.duplex).toMatchObject({ fronts: 5, backs: 'reversed', confirmed: false, suggested: 'reversed' });
      expect(d.parts).toEqual([]);
      expect(d.sheets.map((s: any) => [s.front, s.back])).toEqual([[1, 10], [2, 9], [3, 8], [4, 7], [5, 6]]);
      expect(d.pages.map((x: any) => `${x.sheet}${x.side[0]}:${x.kind}`)).toEqual(['1f:pilot', '1b:blank', '2f:section', '2b:content', '3f:content', '3b:content', '4f:break', '4b:blank', '5f:content', '5b:content']);
      expect(d.pages.find((x: any) => x.n === 9).separator_back).toBe(true);   // the section sheet showing through
      expect(((await admin.get('/api/backscan')).body as any).batches[0].duplex.confirmed).toBe(false);

      // The other order can be tried, and pairs change; still nothing split.
      expect((await admin.put(`/api/backscan/${id}/pairing`, { backs: 'in_order' })).status).toBe(200);
      d = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(d.sheets[0]).toEqual({ sheet: 1, front: 1, back: 6 });
      expect(d.parts).toEqual([]);
      // Where the backs start is known for two files.
      expect((await admin.put(`/api/backscan/${id}/pairing`, { fronts: 4 })).status).toBe(400);

      // Confirmed the right way round: each document has its front then its back, the separator sheets' backs
      // (blank or showing through) are left out, and the section sheet still sorts.
      expect((await admin.put(`/api/backscan/${id}/pairing`, { backs: 'reversed', confirmed: true })).status).toBe(200);
      d = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(d.parts.map((x: any) => [x.pages, x.pilot_id, x.section_id])).toEqual([[[3, 8], p.pid, med], [[5, 6], p.pid, med]]);
      expect(d.parts[0].preview).toMatch(/Medical certificate, page 1/);
      // The document's PDF has its pages in the order of the paper.
      const pdf = await admin.get(`/api/backscan/parts/${d.parts[0].id}/pdf`);
      expect(pdf.status).toBe(200);
      expect((await PDFDocument.load(pdf.body as Buffer)).getPageCount()).toBe(2);
      // Splitting can be undone while nothing is filed or skipped...
      expect((await admin.put(`/api/backscan/${id}/pairing`, { confirmed: false })).status).toBe(200);
      expect(((await admin.get(`/api/backscan/${id}`)).body as any).parts).toEqual([]);
      expect((await admin.put(`/api/backscan/${id}/pairing`, { confirmed: true })).status).toBe(200);
      d = (await admin.get(`/api/backscan/${id}`)).body as any;
      // ...but not once something is.
      expect((await admin.post(`/api/backscan/parts/${d.parts[1].id}/skip`, { skip: true })).status).toBe(200);
      expect((await admin.put(`/api/backscan/${id}/pairing`, { confirmed: false })).status).toBe(409);
      await w.stop();
    } finally { await t.close(); }
  }, 120_000);

  it('takes one file of all the fronts then all the backs, warns nothing is lost when the counts differ', async () => {
    const t = await testApp();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      const med = (t.db.prepare("SELECT id FROM sections WHERE num = '03'").get() as { id: number }).id;
      const { fronts, backs } = await twoPasses(p.pid, med, t.db);
      // A sheet's back missed in the second pass: the pilot sheet's (the last one scanned).
      const b = await PDFDocument.load(backs); b.removePage(4);
      const one = (await joinScans(fronts, Buffer.from(await b.save()))).pdf;
      t.addUser('admin@x.ca', 'admin');
      const admin = await t.login('admin@x.ca');
      const id = ((await admin.upload('/api/backscan', one, 'both.pdf', { duplex: 'one' })).body as any).id;
      const w = startBackscanWorker({ db: t.db, key: t.ctx.key, files: t.ctx.batches, autostart: false, ocr: false });
      await w.runOnce();
      let d = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(d.batch.pages).toBe(9);
      expect(d.batch.duplex).toMatchObject({ fronts: 5, combined: true });   // 9 pages: 5 fronts, rounded up
      expect(d.pages.map((x: any) => x.n).sort((a: number, c: number) => a - c)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]); // every page kept
      // Where the backs start can be changed for one file, but always leaving some backs.
      expect((await admin.put(`/api/backscan/${id}/pairing`, { fronts: 9 })).status).toBe(400);
      expect((await admin.put(`/api/backscan/${id}/pairing`, { fronts: 4 })).status).toBe(200);
      d = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(d.batch.duplex.fronts).toBe(4);
      // A scan uploaded in one pass has no pairing to change.
      const single = ((await admin.upload('/api/backscan', fronts, 'one-sided.pdf')).body as any).id;
      await w.runOnce();
      expect((await admin.put(`/api/backscan/${single}/pairing`, { confirmed: true })).status).toBe(400);
      expect(((await admin.get(`/api/backscan/${single}`)).body as any).parts.length).toBeGreaterThan(0);
      await w.stop();
    } finally { await t.close(); }
  }, 120_000);
});
