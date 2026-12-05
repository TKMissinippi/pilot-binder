import { describe, it, expect, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { closeOcr, eachPdfPage } from '../src/lib/doctext.js';
import { parseSep, sepCode, separatorSheets, readPage, startBackscanWorker, proposeParts, looksBlank, qrIn, type ReadPage } from '../src/lib/backscan.js';
import { grayPng } from '../src/lib/png.js';
import { pdfActiveContent } from '../src/lib/scan.js';
import { testApp } from './helpers/app.js';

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
