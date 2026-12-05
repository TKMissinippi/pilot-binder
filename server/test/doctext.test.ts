import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readText, withTextLayer, plainText, saveText, loadText, searchDocuments, reindexAll, wordsOf, startTextWorker, closeOcr, type DocText } from '../src/lib/doctext.js';
import { openMemoryDb } from '../src/db/db.js';
import { sha256 } from '../src/security/crypto.js';
import { testApp } from './helpers/app.js';

// A made-up medical certificate, photographed as one JPEG page the way the phone scanner and feeders send it.
const SCAN = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'scan-medical.pdf'));
/** Every content stream in a PDF, inflated where compressed. */
const contentOf = (pdf: Buffer) => {
  let out = '', at = 0;
  for (;;) {
    const s = pdf.indexOf('stream', at, 'latin1'); if (s < 0) break;
    let b = s + 6; if (pdf[b] === 0x0d) b++; if (pdf[b] === 0x0a) b++;
    const e = pdf.indexOf('endstream', b, 'latin1'); if (e < 0) break; at = e + 9;
    if (pdf.subarray(s - 3, s).toString('latin1') === 'end') continue;
    const raw = pdf.subarray(b, e);
    try { out += zlib.inflateSync(raw).toString('latin1'); } catch { out += raw.toString('latin1'); }
  }
  return out;
};
const has = (t: DocText, ...words: string[]) => { const all = new Set(wordsOf(plainText(t))); return words.every((w) => all.has(w)); };

afterAll(async () => { await closeOcr(); });

describe('an image the OCR engine cannot read', () => {
  it('fails that one document and keeps the server running (the stress test found a crash here)', async () => {
    // A JPEG header followed by garbage: Leptonica refuses it. tesseract.js threw that from its worker's message
    // handler, which is uncaught and stopped the whole server.
    const bad = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), crypto.randomBytes(400)]);
    const uncaught: unknown[] = [];
    const on = (e: unknown) => { uncaught.push(e); };
    process.on('uncaughtException', on);
    try {
      await expect(readText(bad, 'image/jpeg')).rejects.toBeTruthy();
      await new Promise((r) => setTimeout(r, 200));
      expect(uncaught).toEqual([]);
      // The engine still works for the next document.
      const t = await readText(SCAN, 'application/pdf');
      expect(plainText(t).length).toBeGreaterThan(20);
    } finally { process.off('uncaughtException', on); }
  }, 120_000);
});

describe('reading the text in documents', () => {
  it('reads a scanned page with OCR and maps the words onto the page', async () => {
    const t = await readText(SCAN, 'application/pdf');
    expect(t.pages).toHaveLength(1);
    expect(t.pages[0].source).toBe('ocr');
    expect(t.confidence).toBeGreaterThan(80);
    expect(has(t, 'medical', 'certificate', 'category', 'expiry', '2027', '03', '31', 'demo', '123456')).toBe(true);
    const title = t.pages[0].words.find((w) => w.t === 'MEDICAL')!;
    // Near the top of a 612 x 792 page, centred.
    expect(title.y).toBeGreaterThan(650);
    expect(title.x).toBeGreaterThan(200);
    expect(title.x + title.w).toBeLessThan(420);
  }, 60_000);

  it('adds an invisible text layer that viewers can search, without touching the original', async () => {
    const before = sha256(SCAN);
    const t = await readText(SCAN, 'application/pdf');
    const out = await withTextLayer(SCAN, t);
    expect(sha256(SCAN)).toBe(before);
    expect(out.equals(SCAN)).toBe(false);
    // pdf.js now finds the words as real PDF text, in the same places.
    const back = await readText(out, 'application/pdf');
    expect(back.pages[0].source).toBe('pdf');
    expect(has(back, 'licence', 'number', 'demo', '123456')).toBe(true);
    const a = t.pages[0].words.find((w) => w.t === 'Holder')!, b = back.pages[0].words.find((w) => w.t === 'Holder')!;
    expect(Math.abs(a.x - b.x)).toBeLessThan(2);
    expect(Math.abs(a.y - b.y)).toBeLessThan(a.h);
    // Invisible: text rendering mode 3.
    expect(contentOf(out)).toMatch(/\b3 Tr\b/);
  }, 60_000);

  it('reads one-bit black-and-white scans too (feeder scanners)', async () => {
    // Decode the fixture's page image, threshold it to 1 bit per pixel and store it the way a feeder scanner would.
    const task = pdfjs.getDocument({ data: new Uint8Array(SCAN), isOffscreenCanvasSupported: false, verbosity: 0 } as any);
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const ops = await page.getOperatorList();
    const id = ops.argsArray[ops.fnArray.indexOf(pdfjs.OPS.paintImageXObject)][0];
    const img: any = await new Promise((r) => page.objs.get(id, r));
    const rowBytes = Math.ceil(img.width / 8);
    const bits = Buffer.alloc(rowBytes * img.height, 0xff);
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * 3;
      if (img.data[o] + img.data[o + 1] + img.data[o + 2] < 3 * 140) bits[y * rowBytes + (x >> 3)] &= ~(0x80 >> (x & 7));
    }
    await task.destroy();
    const pdf = await PDFDocument.create();
    const ref = pdf.context.register(pdf.context.flateStream(bits, { Type: 'XObject', Subtype: 'Image', Width: img.width, Height: img.height, ColorSpace: 'DeviceGray', BitsPerComponent: 1 }));
    const p = pdf.addPage([612, 792]);
    p.node.setXObject(PDFName.of('Im0'), ref);
    const content = pdf.context.register(pdf.context.stream('q 612 0 0 792 0 0 cm /Im0 Do Q'));
    p.node.set(PDFName.of('Contents'), content);
    const oneBit = Buffer.from(await pdf.save());
    const t = await readText(oneBit, 'application/pdf');
    expect(t.pages[0].source).toBe('ocr');
    expect(has(t, 'medical', 'certificate', 'expiry')).toBe(true);
  }, 60_000);

  it('reads Group 4 (CCITT) black-and-white scans, the usual feeder format', async () => {
    const g4 = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'scan-medical-g4.pdf'));
    const t = await readText(g4, 'application/pdf');
    expect(t.pages[0].source).toBe('ocr');
    expect(has(t, 'medical', 'certificate')).toBe(true);
  }, 60_000);

  it('uses the text already in a PDF made on a computer, and adds no layer to it', async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf.addPage([612, 792]).drawText('Dangerous Goods training certificate. Valid until 2028-01-15. Sample only.', { x: 50, y: 700, size: 12, font });
    const bytes = Buffer.from(await pdf.save());
    const t = await readText(bytes, 'application/pdf');
    expect(t.pages[0].source).toBe('pdf');
    expect(t.confidence).toBeNull();
    expect(has(t, 'dangerous', 'goods', '2028')).toBe(true);
    expect((await withTextLayer(bytes, t)).equals(bytes)).toBe(true);
  });

  it('reads JPEG photos', async () => {
    // The page image inside the fixture is a plain JPEG file.
    const jpg = SCAN.subarray(SCAN.indexOf(Buffer.from([0xff, 0xd8, 0xff])), SCAN.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2);
    const t = await readText(Buffer.from(jpg), 'image/jpeg');
    expect(has(t, 'medical', 'category')).toBe(true);
  }, 60_000);
});

describe('search index', () => {
  const key = crypto.randomBytes(32);
  const text = (s: string): DocText => ({ pages: [{ w: 612, h: 792, source: 'ocr', words: s.split(' ').map((t, i) => ({ t, x: i * 10, y: 700, w: 9, h: 10 })) }], confidence: 90 });
  function db2() {
    const db = openMemoryDb();
    db.prepare("INSERT INTO users (id, email, name, role) VALUES (1, 'a@x', 'A', 'admin')").run();
    db.prepare("INSERT INTO pilots (id, name, folder) VALUES (1, 'Pat Example', 'P')").run();
    for (const id of [1, 2]) db.prepare("INSERT INTO documents (id, pilot_id, filename, mime, size, sha256, store, state, uploaded_by, created_at) VALUES (?, 1, 'f.pdf', 'application/pdf', 1, 'x', 'local', 'stored', 1, 'x')").run(id);
    return db;
  }

  it('finds documents with every word, ignoring case and accents, and keeps no readable words', () => {
    const db = db2();
    saveText(db, key, 1, text('Medical Certificate Catégorie 1 expiry 2027-03-31'));
    saveText(db, key, 2, text('Dangerous Goods certificate'));
    expect(searchDocuments(db, key, 'certificate')).toEqual([2, 1]);
    expect(searchDocuments(db, key, 'MEDICAL categorie')).toEqual([1]);
    expect(searchDocuments(db, key, '2027-03-31')).toEqual([1]);
    expect(searchDocuments(db, key, 'medical goods')).toEqual([]);
    expect(searchDocuments(db, key, 'x')).toEqual([]);
    // Nothing in the database reads as the words: the index is keyed hashes, the text is encrypted.
    const dump = JSON.stringify(db.prepare('SELECT * FROM document_text').all()) + db.prepare('SELECT token FROM document_words').all().map((r: any) => r.token.toString('latin1')).join('');
    expect(dump.toLowerCase()).not.toContain('medical');
    expect(dump.toLowerCase()).not.toContain('certificate');
    expect(loadText(db, key, 1)!.pages[0].words[0].t).toBe('Medical');
  });

  it('a new master key re-encrypts the text and rebuilds the index', () => {
    const db = db2();
    saveText(db, key, 1, text('Medical Certificate'));
    const newKey = crypto.randomBytes(32);
    expect(reindexAll(db, key, newKey)).toBe(1);
    expect(searchDocuments(db, newKey, 'medical')).toEqual([1]);
    expect(searchDocuments(db, key, 'medical')).toEqual([]);
    expect(() => loadText(db, key, 1)).toThrow();
    expect(loadText(db, newKey, 1)!.pages[0].words).toHaveLength(2);
    expect(reindexAll(db, key, newKey)).toBe(1); // safe to run again
  });
});

describe('scanner OCR through the API', () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  beforeEach(async () => { t = await testApp(); });
  afterEach(async () => { await t.close(); });

  it('reads an upload in the background, makes it searchable for the people who may open it, and keeps the original', async () => {
    t.addUser('admin@x.ca', 'admin'); t.addUser('tc550@x.ca', 'training_captain', 'C550'); t.addUser('aud@x.ca', 'auditor');
    const med = t.addItem('Medical certificate', { section: '03', rule: 'document', any: ['BE20 Captain'], personal: true });
    const p = t.addPilot('Pat Example', ['BE20 Captain']);
    t.ctx.db.prepare("INSERT INTO assignments (pilot_id, item_id, status, assigned_at) VALUES (?, ?, 'active', 'x')").run(p.pid, med);
    const admin = await t.login('admin@x.ca');
    const up = await admin.upload(`/api/pilots/${p.pid}/documents`, SCAN, 'medical scan.pdf', { itemId: String(med) });
    expect(up.status).toBe(200);
    const docId = up.body.id;
    expect((await admin.post('/api/records', { pilotId: p.pid, itemId: med, documentExpiry: '2027-03-31', documentId: docId })).status).toBe(200);
    expect(t.ctx.db.prepare('SELECT state FROM document_text WHERE document_id = ?').get(docId)).toEqual({ state: 'pending' });
    let s = await admin.get('/api/documents/search?q=category%20expiry');
    expect(s.body.results).toEqual([]);
    expect(s.body.waiting).toBe(1);

    const worker = startTextWorker({ db: t.ctx.db, key: t.ctx.key, read: (id) => t.ctx.docs.read(id), autostart: false });
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    expect(t.ctx.db.prepare('SELECT state, source, pages FROM document_text WHERE document_id = ?').get(docId)).toEqual({ state: 'done', source: 'ocr', pages: 1 });

    s = await admin.get('/api/documents/search?q=Category%20expiry');
    expect(s.body.results.map((r: any) => [r.id, r.pilot, r.item])).toEqual([[docId, 'Pat Example', 'Medical certificate']]);
    expect(s.body.results[0].snippet).toMatch(/Category/);
    expect((await admin.get('/api/documents/search?q=helicopter')).body.results).toEqual([]);
    // Same permissions as opening the document: auditors may, a C550 training captain may not (medical, other fleet).
    expect((await (await t.login('aud@x.ca')).get('/api/documents/search?q=category')).body.results).toHaveLength(1);
    expect((await (await t.login('tc550@x.ca')).get('/api/documents/search?q=category')).body.results).toEqual([]);
    expect((await (await t.login(p.email)).get('/api/documents/search?q=category')).status).toBe(403);
    // The search words are not written to the audit log.
    const logged = t.ctx.db.prepare("SELECT detail FROM audit_log WHERE action = 'document.searched'").all() as { detail: string }[];
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.map((l) => l.detail).join(' ').toLowerCase()).not.toContain('category');

    // Opening it gives the searchable copy; ?original=1 gives the exact file that was uploaded.
    const viewed = await admin.get(`/api/documents/${docId}`);
    expect(contentOf(Buffer.from(viewed.body))).toMatch(/\b3 Tr\b/);
    const orig = await admin.get(`/api/documents/${docId}?original=1`);
    expect(Buffer.from(orig.body).equals(SCAN)).toBe(true);

    const st = await admin.get('/api/storage');
    expect(st.body.text.counts).toEqual({ done: 1 });
  }, 90_000);
});
