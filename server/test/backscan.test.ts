import { describe, it, expect, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { closeOcr, eachPdfPage, quarterTurn } from '../src/lib/doctext.js';
import { parseSep, sepCode, separatorSheets, readPage, startBackscanWorker, proposeParts, looksBlank, qrIn, type ReadPage } from '../src/lib/backscan.js';
import { grayPng } from '../src/lib/png.js';
import { pdfActiveContent } from '../src/lib/scan.js';
import { testApp } from './helpers/app.js';
import { applySync } from '../src/lib/assignment.js';
import { purgeFinished, KEEP_DAYS } from '../src/lib/backscanFile.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// A made-up medical certificate, scanned as one JPEG page.
const SCAN = fs.readFileSync(path.join(here, 'fixtures', 'scan-medical.pdf'));

/** A separator sheet as a scanner sees it: a greyscale picture of the page (150 dpi), slightly noisy. */
function scannedSheet(code: string, o: { flip?: boolean } = {}) {
  const W = 1275, H = 1650;
  const g = Buffer.alloc(W * H, 245);
  for (let i = 0; i < g.length; i += 97) g[i] = 200;                       // paper texture
  for (let y = 0; y < 180; y++) g.fill(10, y * W, y * W + W);               // the black banner
  const qr = QRCode.create(code, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size, m = Math.floor(525 / n), x0 = Math.floor((W - n * m) / 2), y0 = 520;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c))
    for (let y = 0; y < m; y++) g.fill(20, (y0 + r * m + y) * W + x0 + c * m, (y0 + r * m + y) * W + x0 + c * m + m);
  if (o.flip) g.reverse(); // fed in upside down
  return grayPng(g, W, H);
}
/** A blank back of a page: paper with a few specks of dust. */
function scannedBlank() {
  const W = 1275, H = 1650;
  const g = Buffer.alloc(W * H, 248);
  for (const [x, y] of [[300, 400], [900, 1200], [640, 820]]) for (let d = 0; d < 3; d++) g.fill(40, (y + d) * W + x, (y + d) * W + x + 3);
  return grayPng(g, W, H);
}

async function addImagePage(doc: PDFDocument, png: Buffer) {
  const img = await doc.embedPng(png);
  doc.addPage([612, 792]).drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
}

/** A scanned binder: pilot sheet, a document, a blank back, a section sheet (printed straight to PDF), a document,
 *  a break sheet fed upside down, then a page made on a computer. */
async function binder(pilotId: number, sectionId: number, sheetsPdf: Buffer) {
  const doc = await PDFDocument.create();
  await addImagePage(doc, scannedSheet(sepCode({ kind: 'pilot', pilotId })));
  const scan = await PDFDocument.load(SCAN);
  const [a] = await doc.copyPages(scan, [0]); doc.addPage(a);
  await addImagePage(doc, scannedBlank());
  const sheets = await PDFDocument.load(sheetsPdf);
  const [s] = await doc.copyPages(sheets, [1]); doc.addPage(s);                 // the section sheet
  const [b] = await doc.copyPages(scan, [0]); doc.addPage(b);
  await addImagePage(doc, scannedSheet(sepCode({ kind: 'break' }), { flip: true }));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([612, 792]).drawText('Dangerous goods training record. Completed 2025-02-10 by a made-up pilot for testing.', { x: 50, y: 700, size: 11, font });
  return Buffer.from(await doc.save());
}

afterAll(async () => { await closeOcr(); });

describe('separator codes', () => {
  it('round-trips, and still reads the printed code when OCR loses the colons', () => {
    for (const s of [{ kind: 'pilot', pilotId: 12 }, { kind: 'section', pilotId: 12, sectionId: 3 }, { kind: 'break' }] as const) expect(parseSep(sepCode(s))).toEqual(s);
    expect(parseSep('PB-SEP v1 P12 S3')).toEqual({ kind: 'section', pilotId: 12, sectionId: 3 });
    expect(parseSep('pbsep.v1.break')).toEqual({ kind: 'break' });
    expect(parseSep('Medical certificate, category 1')).toBeNull();
  });

  it('prints a pilot sheet, one per section and break sheets, each with a readable QR code', async () => {
    const t = await testApp();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      const sections = (t.db.prepare('SELECT id FROM sections ORDER BY num').all() as { id: number }[]).map((r) => r.id);
      const pdf = await separatorSheets(t.db, { pilotId: p.pid, sectionIds: sections.slice(0, 2), breaks: 2 });
      const found: ReadPage[] = [];
      await eachPdfPage(pdf, async (pg) => { found.push(await readPage(pg)); });
      expect(found.map((r) => r.kind)).toEqual(['pilot', 'section', 'section', 'break', 'break']);
      expect(found[2].sep).toEqual({ kind: 'section', pilotId: p.pid, sectionId: sections[1] });
    } finally { await t.close(); }
  });

  it("lists on each section sheet what that person needs in the section, and leaves out what isn't theirs", async () => {
    const t = await testApp();
    try {
      const med = t.addItem('Category 1 medical', { section: '03', rule: 'medical', any: ['BE20 Captain'] });
      const visa = t.addItem('US visa', { section: '03', rule: 'document', any: ['BE20 Captain'] });
      t.addItem('C550 type rating', { section: '03', rule: 'initial', any: ['C550 Garmin Captain'] });
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      applySync(t.db, p.pid, 'test');
      t.db.prepare("UPDATE assignments SET na_reason = 'Canadian flying only', na_at = '2026-12-11' WHERE pilot_id = ? AND item_id = ?").run(p.pid, visa);
      const s03 = (t.db.prepare("SELECT id FROM sections WHERE num = '03'").get() as { id: number }).id;
      const empty = (t.db.prepare("SELECT s.id FROM sections s WHERE NOT EXISTS (SELECT 1 FROM training_items i JOIN assignments a ON a.item_id = i.id AND a.pilot_id = ? WHERE i.section_id = s.id) ORDER BY s.num").get(p.pid) as { id: number }).id;
      const pdf = await separatorSheets(t.db, { pilotId: p.pid, sectionIds: [s03, empty] });
      const pages: string[] = [];
      const found: ReadPage[] = [];
      await eachPdfPage(pdf, async (pg) => { pages.push(pg.textWords.map((w) => w.t).join(' ')); found.push(await readPage(pg)); });
      expect(found.map((r) => r.kind)).toEqual(['pilot', 'section', 'section']);
      const page = (id: number) => pages[found.findIndex((r) => r.sep?.kind === 'section' && r.sep.sectionId === id)];
      expect(page(s03)).toContain('Put in this section');
      expect(page(s03)).toContain('Category 1 medical');
      expect(med).toBeGreaterThan(0);
      expect(page(s03)).not.toContain('US visa');        // marked not applicable for this person
      expect(page(s03)).not.toContain('C550');           // someone else's item
      expect(page(empty)).toContain('Nothing is required in this section');
    } finally { await t.close(); }
  });
});

describe('reading a scanned binder', () => {
  it('tells a blank back from a page with only a signature, at 300 dpi', () => {
    const W = 2550, H = 3300;
    const page = () => Buffer.alloc(W * H, 250);
    const holes = page();   // three punched holes, scanned dark against the lid
    for (const cy of [500, 1650, 2800]) for (let y = cy - 37; y <= cy + 37; y++) for (let x = 150 - 37; x <= 150 + 37; x++) if ((x - 150) ** 2 + (y - cy) ** 2 < 37 ** 2) holes[y * W + x] = 15;
    expect(looksBlank({ gray: holes, w: W, h: H })).toBe(true);
    const sig = page();
    for (let y = 2000; y < 2004; y++) sig.fill(20, y * W + 900, y * W + 1500);
    expect(looksBlank({ gray: sig, w: W, h: H })).toBe(false);
    // A separator's QR code is found on a full-size 300 dpi scan too.
    const sheet = page();
    const qr = QRCode.create('PB-SEP:v1:P123:S45', { errorCorrectionLevel: 'M' });
    const n = qr.modules.size, m = Math.floor(1050 / n);
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c)) for (let y = 0; y < m; y++) sheet.fill(30, (1100 + r * m + y) * W + 750 + c * m, (1100 + r * m + y) * W + 750 + c * m + m);
    expect(qrIn({ gray: sheet, w: W, h: H })).toBe('PB-SEP:v1:P123:S45');
  });

  it('reads black-and-white (CCITT Group 4) scans, and never takes a page it cannot decode for a blank back', async () => {
    // The made-up certificate as a feeder scanner stores it in black-and-white mode: one bit per pixel, Group 4.
    const g4 = fs.readFileSync(path.join(here, 'fixtures', 'scan-medical-g4.pdf'));
    expect(g4.includes('CCITTFaxDecode')).toBe(true);
    const read: ReadPage[] = [];
    await eachPdfPage(g4, async (p) => { read.push(await readPage(p)); });
    expect(read[0].kind).toBe('content');
    expect(read[0].kind === 'content' && read[0].text.source).toBe('ocr');
    expect(read[0].kind === 'content' && read[0].text.words.map((w) => w.t.toLowerCase()).join(' ')).toMatch(/medical/);
    expect(read[0].thumb).not.toBeNull();
    // A page whose picture cannot be decoded (damaged, or a format the reader lacks) stays in as a page to check.
    const pdf = await PDFDocument.create();
    const bad = pdf.context.register(pdf.context.stream(Buffer.from('garbage-not-a-jbig2-stream'.repeat(50)), { Type: 'XObject', Subtype: 'Image', Width: 2480, Height: 3508, ColorSpace: 'DeviceGray', BitsPerComponent: 1, Filter: 'JBIG2Decode' }));
    const pg = pdf.addPage([612, 792]);
    pg.node.setXObject(PDFName.of('Im0'), bad);
    pg.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.stream('q 612 0 0 792 0 0 cm /Im0 Do Q')));
    const out: ReadPage[] = [];
    await eachPdfPage(Buffer.from(await pdf.save()), async (p) => {
      const imgs = await p.images();
      expect(imgs.undecoded).toBe(1);
      out.push(await readPage(p));
    });
    expect(out[0].kind).toBe('content');
  }, 60_000);

  it('reads a layered ("compact PDF") copier scan as the page it shows: preview, QR code and text', async () => {
    // How office copiers save a "compact" or "high compression" PDF (mixed raster content): each page is a
    // low-resolution background picture with the text taken out, and on top of it a sharp ink-colour layer whose mask
    // is the shape of the text. The ink layer alone is a black rectangle: read on its own, the preview came out as
    // black and grey streaks, OCR read noise and section sheets were missed.
    const sheet = (() => { // the section sheet at 150 dpi, black on white
      const W = 1275, H = 1650, g = Buffer.alloc(W * H, 255);
      for (let y = 40; y < 180; y++) g.fill(0, y * W + 40, y * W + W - 40);
      const qr = QRCode.create('PB-SEP:v1:P7:S3', { errorCorrectionLevel: 'M' });
      const n = qr.modules.size, m = Math.floor(525 / n), x0 = Math.floor((W - n * m) / 2), y0 = 520;
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c))
        for (let y = 0; y < m; y++) g.fill(0, (y0 + r * m + y) * W + x0 + c * m, (y0 + r * m + y) * W + x0 + c * m + m);
      return { g, W, H };
    })();
    const pdf = await PDFDocument.create();
    const { context } = pdf;
    // Background: a 75 dpi picture of the paper, slightly grey, with punched holes but no text.
    const bw = 638, bh = 825, bg = Buffer.alloc(bw * bh, 236);
    for (const cy of [120, 412, 705]) for (let y = cy - 9; y <= cy + 9; y++) bg.fill(30, y * bw + 20, y * bw + 38);
    const back = context.register(context.flateStream(bg, { Type: 'XObject', Subtype: 'Image', Width: bw, Height: bh, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
    // Text layer: the shape as a 1-bit stencil mask (1 = shows the ink) and a solid ink picture under it.
    const rowBytes = Math.ceil(sheet.W / 8), bits = Buffer.alloc(rowBytes * sheet.H);
    for (let y = 0; y < sheet.H; y++) for (let x = 0; x < sheet.W; x++) if (sheet.g[y * sheet.W + x] < 128) bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
    const mask = context.register(context.flateStream(bits, { Type: 'XObject', Subtype: 'Image', Width: sheet.W, Height: sheet.H, ImageMask: true, BitsPerComponent: 1, Decode: [1, 0] }));
    const ink = context.register(context.flateStream(Buffer.alloc(sheet.W * sheet.H, 12), { Type: 'XObject', Subtype: 'Image', Width: sheet.W, Height: sheet.H, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Mask: mask }));
    const pg = pdf.addPage([612, 792]);
    pg.node.setXObject(PDFName.of('Bg'), back);
    pg.node.setXObject(PDFName.of('Fg'), ink);
    pg.node.set(PDFName.of('Contents'), context.register(context.stream('q 612 0 0 792 0 0 cm /Bg Do Q q 612 0 0 792 0 0 cm /Fg Do Q')));
    const read: ReadPage[] = [];
    const layers: number[] = [];
    await eachPdfPage(Buffer.from(await pdf.save()), async (p) => { layers.push((await p.images()).length); read.push(await readPage(p, { ocr: false })); });
    expect(layers).toEqual([1]); // one picture of the page, not two layers
    expect(read[0].kind).toBe('section');
    expect(read[0].kind === 'section' && read[0].sep).toMatchObject({ pilotId: 7, sectionId: 3 });
    // The preview is mostly paper (light), with the banner along the top: not a black rectangle.
    const png = read[0].thumb!;
    const px = zlib.inflateSync(png.subarray(png.indexOf('IDAT') + 4, png.indexOf('IEND') - 8));
    const tw = png.readUInt32BE(16), th = png.readUInt32BE(20);
    const at = (x: number, y: number) => px[y * (tw + 1) + 1 + x];
    let sum = 0;
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) sum += at(x, y);
    expect(sum / (tw * th)).toBeGreaterThan(170);
    expect(at(Math.floor(tw / 2), Math.floor(th * 0.07))).toBeLessThan(60);  // banner
    expect(at(Math.floor(tw / 2), Math.floor(th * 0.25))).toBeGreaterThan(200); // paper between banner and QR code
  }, 60_000);

  it('reads a page scanned sideways (a landscape certificate on a portrait page)', async () => {
    let im: Awaited<ReturnType<typeof quarterTurn>> | null = null;
    await eachPdfPage(SCAN, async (p) => { const [first] = await p.images(); im = quarterTurn(first, 1); });
    const pdf = await PDFDocument.create();
    const png = await pdf.embedPng(grayPng(im!.gray, im!.w, im!.h));
    pdf.addPage([792, 612]).drawImage(png, { x: 0, y: 0, width: 792, height: 612 });
    const read: ReadPage[] = [];
    await eachPdfPage(Buffer.from(await pdf.save()), async (p) => { read.push(await readPage(p)); });
    expect(read[0].kind).toBe('content');
    const words = read[0].kind === 'content' ? read[0].text.words : [];
    expect(words.map((w) => w.t.toLowerCase()).join(' ')).toMatch(/medical/);
    // Words are placed on the page as it was scanned (sideways): inside the page.
    for (const w of words) { expect(w.x).toBeGreaterThanOrEqual(-1); expect(w.x + w.w).toBeLessThanOrEqual(793); expect(w.y).toBeGreaterThanOrEqual(-1); expect(w.y + w.h).toBeLessThanOrEqual(613); }
  }, 90_000);

  it('finds QR codes on scans (even upside down), leaves blank backs out and splits by pilot and section', async () => {
    const t = await testApp();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      const other = t.addPilot('Quinn Otherpilot', ['C208B F/O']);
      const med = (t.db.prepare("SELECT id FROM sections WHERE num = '03'").get() as { id: number }).id;
      const sheets = await separatorSheets(t.db, { pilotId: p.pid, sectionIds: [med] });
      const pdf = await binder(p.pid, med, sheets);
      expect(pdfActiveContent(pdf)).toEqual([]);

      t.addUser('admin@x.ca', 'admin');
      const admin = await t.login('admin@x.ca');
      // Uploaded for another pilot by mistake: the pilot sheet in the scan wins.
      const up = await admin.upload('/api/backscan', pdf, 'binder.pdf', { pilotId: String(other.pid) });
      expect(up.status).toBe(200);
      const id = (up.body as any).id;
      expect(fs.readFileSync(path.join(t.dir, 'backscan', `${id}.pbe`)).includes(Buffer.from('%PDF'))).toBe(false); // kept encrypted

      const w = startBackscanWorker({ db: t.db, key: t.ctx.key, files: t.ctx.batches, autostart: false });
      expect(await w.runOnce()).toBe(true);
      expect(await w.runOnce()).toBe(false);

      const r = await admin.get(`/api/backscan/${id}`);
      expect(r.status).toBe(200);
      const body = r.body as any;
      expect(body.batch.state).toBe('ready');
      expect(body.batch.pages).toBe(7);
      expect(body.pages.map((x: any) => x.kind)).toEqual(['pilot', 'content', 'blank', 'section', 'content', 'break', 'content']);
      expect(body.parts.map((x: any) => [x.pages, x.pilot_id, x.section_id])).toEqual([[[2], p.pid, null], [[5], p.pid, med], [[7], p.pid, med]]);
      expect(body.parts[0].preview).toMatch(/MEDICAL/);
      expect(body.parts[2].preview).toMatch(/Dangerous goods/);
      // Thumbnails of scanned pages, as PNG.
      expect(body.pages[1].thumb).toBe(true);
      const th = await admin.get(`/api/backscan/${id}/pages/2/thumb`);
      expect(th.status).toBe(200);
      expect((th.body as Buffer).subarray(1, 4).toString()).toBe('PNG');

      // A pilot sheet naming a pilot this server does not have leaves the pilot unknown, not guessed.
      t.db.prepare("UPDATE backscan_pages SET pilot_id = 9999 WHERE batch_id = ? AND kind = 'pilot'").run(id);
      t.db.prepare("UPDATE backscan_pages SET kind = 'content' WHERE batch_id = ? AND kind = 'section'").run(id);
      proposeParts(t.db, id);
      const again = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(again.parts[0].pilot_id).toBeNull();

      const list = await admin.get('/api/backscan');
      expect((list.body as any).batches[0]).toMatchObject({ id, state: 'ready', pages: 7, to_confirm: 2 });

      // Thrown away: the rows and the encrypted file go.
      expect((await admin.del(`/api/backscan/${id}`)).status).toBe(200);
      expect(fs.existsSync(path.join(t.dir, 'backscan', `${id}.pbe`))).toBe(false);
      expect((await admin.get(`/api/backscan/${id}`)).status).toBe(404);
    } finally { await t.close(); }
  }, 180_000);

  it('is for administrators only, and only takes a PDF', async () => {
    const t = await testApp();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      t.addUser('chief@x.ca', 'chief_pilot');
      t.addUser('admin@x.ca', 'admin');
      const pilot = await t.login(p.email), chief = await t.login('chief@x.ca'), admin = await t.login('admin@x.ca');
      for (const c of [pilot, chief]) {
        expect((await c.get('/api/backscan')).status).toBe(403);
        expect((await c.get(`/api/backscan/sheets?pilotId=${p.pid}`)).status).toBe(403);
        expect((await c.upload('/api/backscan', SCAN, 'b.pdf')).status).toBe(403);
      }
      expect((await admin.upload('/api/backscan', Buffer.from('\x89PNG\r\n\x1a\n....'), 'b.png')).status).toBe(400);
      const sheets = await admin.get(`/api/backscan/sheets?pilotId=${p.pid}&sections=all&breaks=3`);
      expect(sheets.status).toBe(200);
      expect(sheets.raw.headers['content-disposition']).toMatch(/Separator sheets - Morgan_Testpilot\.pdf/);
      const n = (t.db.prepare('SELECT COUNT(*) n FROM sections').get() as { n: number }).n;
      expect((await PDFDocument.load(sheets.body as Buffer)).getPageCount()).toBe(1 + n + 3);
      expect((await admin.get('/api/backscan/sheets')).status).toBe(400);
    } finally { await t.close(); }
  });
});

describe('active content check on large scans', () => {
  const stream = (dict: string, body: string) => {
    const z = zlib.deflateSync(Buffer.from(body));
    return Buffer.concat([Buffer.from(`%PDF-1.5\n4 0 obj\n${dict.replace('LEN', String(z.length))}\nstream\n`), z, Buffer.from('\nendstream\nendobj\n%%EOF\n')]);
  };
  it('does not inflate picture data, but still reads an object stream that claims to be a picture', () => {
    expect(pdfActiveContent(stream('<< /Type /XObject /Subtype /Image /Filter /FlateDecode /Length LEN >>', '/JavaScript'))).toEqual([]);
    expect(pdfActiveContent(stream('<< /Type /ObjStm /Subtype /Image /Filter /FlateDecode /Length LEN >>', '<< /S /JavaScript >>'))).toEqual(['JavaScript']);
    expect(pdfActiveContent(stream('<< /Filter /FlateDecode /Length LEN >>', '<< /S /Launch >>'))).toEqual(['Launch']);
  });
});

describe('confirming and filing a back-scan', () => {
  it('keeps the section a section sheet sorted a document into: items of that section first, others only a hint', async () => {
    const t = await testApp();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      const sec = (num: string) => (t.db.prepare('SELECT id FROM sections WHERE num = ?').get(num) as { id: number }).id;
      const med = sec('03'), dg = sec('07');
      const item = t.addItem('Medical certificate', { section: '03', rule: 'document' });
      t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, item);
      t.addUser('admin@x.ca', 'admin');
      const admin = await t.login('admin@x.ca');
      const pdf = await binder(p.pid, med, await separatorSheets(t.db, { pilotId: p.pid, sectionIds: [med] }));
      const id = ((await admin.upload('/api/backscan', pdf, 'binder.pdf')).body as any).id;
      const w = startBackscanWorker({ db: t.db, key: t.ctx.key, files: t.ctx.batches, autostart: false });
      await w.runOnce();
      let b = (await admin.get(`/api/backscan/${id}`)).body as any;
      // Every document after the section sheet is in its section, until the next sheet.
      expect(b.parts.map((x: any) => [x.pages, x.section_id, x.section])).toEqual([[[2], null, null], [[5], med, '03 Aeromedical'], [[7], med, '03 Aeromedical']]);
      // Behind the 03 Aeromedical sheet, the medical certificate (kept in 03) is picked.
      expect(b.parts[1].suggest).toMatchObject({ item: { id: item, sure: true }, sectionId: med, otherSection: false });
      // Sorted into 07 by hand (or by a 07 sheet): the same paper is only a hint, never picked, so it is not filed
      // outside the section it was sorted into by a quick click.
      const parts = b.parts.map((x: any) => ({ pages: x.pages, pilotId: x.pilot_id, sectionId: x.pages[0] === 5 ? dg : x.section_id }));
      expect((await admin.put(`/api/backscan/${id}/parts`, { parts })).status).toBe(200);
      b = (await admin.get(`/api/backscan/${id}`)).body as any;
      const moved = b.parts.find((x: any) => x.pages[0] === 5 && x.state === 'proposed');
      expect(moved.section_id).toBe(dg);
      expect(moved.suggest).toMatchObject({ item: { id: item, sure: false }, otherSection: true, expiry: { date: '2027-03-31' } });
      await w.stop();
    } finally { await t.close(); }
  }, 120_000);

  it('suggests, lets the split be corrected, files records from the paper binder (older ones as history) and finishes', async () => {
    const t = await testApp();
    t.twoPeopleForAdmins();
    try {
      const p = t.addPilot('Morgan Testpilot', ['BE20 Captain']);
      const med = (t.db.prepare("SELECT id FROM sections WHERE num = '03'").get() as { id: number }).id;
      const item = t.addItem('Medical certificate', { section: '03', rule: 'document' });
      const other = t.addItem('Dangerous goods', { section: '07', months: 24 });
      for (const i of [item, other]) t.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, i);
      t.addUser('admin@x.ca', 'admin');
      t.addUser('chief@x.ca', 'chief_pilot');
      const admin = await t.login('admin@x.ca');
      const chief = await t.login('chief@x.ca');
      const pdf = await binder(p.pid, med, await separatorSheets(t.db, { pilotId: p.pid, sectionIds: [med] }));
      const id = ((await admin.upload('/api/backscan', pdf, 'binder.pdf')).body as any).id;
      const w = startBackscanWorker({ db: t.db, key: t.ctx.key, files: t.ctx.batches, autostart: false });
      await w.runOnce();

      let b = (await admin.get(`/api/backscan/${id}`)).body as any;
      // Read from the scan: the medical certificate, its section, and the dates printed on it.
      expect(b.parts[0].suggest).toMatchObject({ item: { id: item, name: 'Medical certificate', sure: true }, sectionId: med, expiry: { date: '2027-03-31' }, issued: { date: '2026-03-14' } });

      // Corrections: a separator or a page twice is refused; the page taken for blank can be put back.
      expect((await admin.put(`/api/backscan/${id}/parts`, { parts: [{ pages: [1, 2], pilotId: p.pid, sectionId: null }] })).status).toBe(400);
      expect((await admin.put(`/api/backscan/${id}/parts`, { parts: [{ pages: [2], pilotId: p.pid, sectionId: null }, { pages: [2], pilotId: p.pid, sectionId: null }] })).status).toBe(400);
      const parts = [{ pages: [2], pilotId: p.pid, sectionId: null }, { pages: [5, 3], pilotId: p.pid, sectionId: med }, { pages: [7], pilotId: p.pid, sectionId: med }];
      expect((await admin.put(`/api/backscan/${id}/parts`, { parts })).status).toBe(200);
      b = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(b.parts.map((x: any) => x.pages)).toEqual([[2], [5, 3], [7]]);
      const [first, second, third] = b.parts.map((x: any) => x.id);

      // The document's pages as their own PDF, to check before filing.
      const prev = await admin.get(`/api/backscan/parts/${second}/pdf`);
      expect(prev.status).toBe(200);
      expect((await PDFDocument.load(prev.body as Buffer)).getPageCount()).toBe(2);

      // A record the rules refuse (a recurrent item without its completion date) leaves nothing behind.
      const docsBefore = (t.db.prepare('SELECT COUNT(*) n FROM documents').get() as { n: number }).n;
      const refused = await admin.post(`/api/backscan/parts/${first}/file`, { pilotId: p.pid, itemId: other });
      expect(refused.status).toBe(400);
      expect((refused.body as any).error ?? JSON.stringify(refused.body)).toMatch(/completion date/);
      expect((t.db.prepare('SELECT COUNT(*) n FROM documents').get() as { n: number }).n).toBe(docsBefore);

      // Filed with its dates pre-filled, marked as from the paper binder; its text is already there, so it is
      // searchable at once. The record waits in the approval queue for a second person, like a phone scan.
      const f1 = await admin.post(`/api/backscan/parts/${first}/file`, { pilotId: p.pid, itemId: item, completedOn: '2026-03-14', expiresOn: '2027-03-31' });
      expect(f1.status).toBe(200);
      expect(f1.body).toMatchObject({ status: 'pending', stored: true, batchDone: false });
      let rec = t.db.prepare('SELECT * FROM records WHERE id = ?').get((f1.body as any).recordId) as any;
      expect(rec).toMatchObject({ status: 'pending', source: 'paper', expires_on: '2027-03-31', document_id: (f1.body as any).documentId });
      expect(rec.note).toMatch(/From the paper binder \(back-scan \d+, page 2\)/);
      const queue = (await chief.get('/api/approvals')).body as any[];
      expect(queue.find((r) => r.id === rec.id)).toMatchObject({ canApprove: true, item: 'Medical certificate' });
      // Whoever filed it cannot approve it.
      expect((await admin.post(`/api/records/${rec.id}/decide`, { approve: true })).status).toBe(403);
      expect((await chief.post(`/api/records/${rec.id}/decide`, { approve: true })).status).toBe(200);
      rec = t.db.prepare('SELECT * FROM records WHERE id = ?').get(rec.id) as any;
      expect(rec).toMatchObject({ status: 'approved', source: 'paper' });
      expect(t.db.prepare('SELECT state FROM document_text WHERE document_id = ?').get(rec.document_id)).toEqual({ state: 'done' });
      const found = await admin.get('/api/documents/search?q=DEMO-123456');
      expect((found.body as any).results.map((r: any) => r.id)).toContain(rec.document_id);
      const doc = t.db.prepare('SELECT filename, section_id FROM documents WHERE id = ?').get(rec.document_id) as any;
      expect(doc).toEqual({ filename: 'Medical certificate - paper binder.pdf', section_id: med });
      expect((await admin.post(`/api/backscan/parts/${first}/file`, { pilotId: p.pid })).status).toBe(400); // only once

      // An older certificate from further back in the binder goes in as history, behind the current one.
      const f2 = await admin.post(`/api/backscan/parts/${second}/file`, { pilotId: p.pid, itemId: item, completedOn: '2024-03-01', expiresOn: '2025-03-31' });
      expect(f2.body).toMatchObject({ status: 'pending' });
      expect(((await chief.post(`/api/records/${(f2.body as any).recordId}/decide`, { approve: true })).body as any).status).toBe('superseded');
      expect((t.db.prepare("SELECT expires_on FROM records WHERE pilot_id = ? AND item_id = ? AND status = 'approved'").get(p.pid, item) as any).expires_on).toBe('2027-03-31');
      const binder2 = await admin.get(`/api/pilots/${p.pid}`);
      const medRow = JSON.stringify(binder2.body);
      expect(medRow).toMatch(/"paper":true/);

      // The last one is skipped: the scan is finished; it can no longer be thrown away. Its file is kept for a week,
      // so the skip can still be undone (a mis-click must not lose the pages).
      const file = path.join(t.dir, 'backscan', `${id}.pbe`);
      const s = await admin.post(`/api/backscan/parts/${third}/skip`, { skip: true });
      expect(s.body).toMatchObject({ batchDone: true });
      expect(fs.existsSync(file)).toBe(true);
      const done = ((await admin.get(`/api/backscan/${id}`)).body as any).batch;
      expect(done.state).toBe('done');
      expect(Date.parse(done.kept_until) - Date.parse(done.done_at)).toBe(KEEP_DAYS * 86_400_000);
      expect((await admin.del(`/api/backscan/${id}`)).status).toBe(409);
      // Undo: the scan opens again with that document back to file; skipping it again finishes it again.
      expect((await admin.post(`/api/backscan/parts/${third}/skip`, { skip: false })).status).toBe(200);
      const reopened = (await admin.get(`/api/backscan/${id}`)).body as any;
      expect(reopened.batch).toMatchObject({ state: 'ready', kept_until: null });
      expect(reopened.parts.find((x: any) => x.id === third).state).toBe('proposed');
      expect((await admin.get(`/api/backscan/parts/${third}/pdf`)).status).toBe(200);
      expect(((await admin.post(`/api/backscan/parts/${third}/skip`, { skip: true })).body as any).batchDone).toBe(true);
      // Not purged within the week; purged after it: file, page pictures and text go, and the skip can't be undone.
      expect(purgeFinished(t.db, t.ctx.batches)).toBe(0);
      expect(fs.existsSync(file)).toBe(true);
      expect(purgeFinished(t.db, t.ctx.batches, Date.now() + (KEEP_DAYS + 1) * 86_400_000)).toBe(1);
      expect(fs.existsSync(file)).toBe(false);
      expect(t.db.prepare('SELECT COUNT(*) n FROM backscan_pages WHERE batch_id = ? AND (thumb_enc IS NOT NULL OR text_enc IS NOT NULL)').get(id)).toEqual({ n: 0 });
      expect(purgeFinished(t.db, t.ctx.batches, Date.now() + (KEEP_DAYS + 1) * 86_400_000)).toBe(0);
      expect(((await admin.get(`/api/backscan/${id}`)).body as any).batch.kept_until).toBeNull();
      const late = await admin.post(`/api/backscan/parts/${third}/skip`, { skip: false });
      expect(late.status).toBe(400);
      expect((late.body as any).error ?? JSON.stringify(late.body)).toMatch(/Scan the paper again/);
      const log = t.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'backscan.%' ORDER BY id").all().map((r: any) => r.action);
      expect(log).toEqual(expect.arrayContaining(['backscan.uploaded', 'backscan.split_changed', 'backscan.filed', 'backscan.skipped', 'backscan.finished']));
    } finally { await t.close(); }
  }, 180_000);
});
