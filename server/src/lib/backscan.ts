// Back-scanning the paper binders: a whole binder is scanned as one PDF and split into documents on the server.
//
// 1. separatorSheets(): printable sheets with a QR code. A pilot sheet goes in front of a pilot's binder, a section
//    sheet in front of each section ("03 Medical"), and a plain break sheet between two documents in the same
//    section. The code is also printed as text, so a sheet whose QR code is smudged is still found by OCR.
// 2. The uploaded PDF is kept encrypted in <dataDir>/backscan/<id>.pbe until its documents are filed. It is never
//    changed; the filed documents are copies of its pages.
// 3. startBackscanWorker(): reads one page at a time in the background, saving as it goes (a restart carries on
//    where it stopped). A separator sheet is recognised by its QR code; any other page is read with OCR (or its
//    own text), a page with no words and next to no ink is marked blank (the backs of single-sided pages), and
//    each scanned page gets a small greyscale thumbnail. Page text and thumbnails are stored encrypted.
// 4. proposeParts(): the pages between two separator sheets become one document, under the pilot and section that
//    the sheets before them named (or the pilot chosen at upload). Blank pages are left out. Nothing is filed
//    until an administrator confirms it.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import QRCode from 'qrcode';
import jsQRModule from 'jsqr';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { DB } from '../db/db.js';
import { nowIso } from '../db/db.js';
import { encryptBuffer, decryptBuffer, sha256 } from '../security/crypto.js';
import { eachPdfPage, ocrImages, closeOcr, type PdfPage, type PageImage, type PageText } from './doctext.js';
import { shrink, inkShare, grayPng } from './png.js';
import { breathe } from './pace.js';
import { offthread } from './offthread.js';
import { SECTION_ORDER } from './sections.js';

// jsqr is a CommonJS bundle; under Node's ESM loader its default export is the function itself.
const jsQR = ((jsQRModule as any).default ?? jsQRModule) as (data: Uint8ClampedArray, w: number, h: number, o?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' }) => { data: string } | null;

export const BATCH_MAX_BYTES = 300 * 1024 * 1024;
export const BATCH_MAX_PAGES = 1500;
export const MAX_ATTEMPTS = 3;
/** Pages read in one go in the PDF worker before other PDF jobs get a turn. */
export const PAGES_AT_A_TIME = 10;
const BLANK_INK = 0.0003;         // a page with no words and less than 0.03% dark pixels is a blank back (a lone signature is more)

// ---------- Separator codes ----------
export type Sep = { kind: 'pilot'; pilotId: number } | { kind: 'section'; pilotId: number; sectionId: number } | { kind: 'break' };

export function sepCode(s: Sep): string {
  if (s.kind === 'break') return 'PB-SEP:v1:BREAK';
  return s.kind === 'pilot' ? `PB-SEP:v1:P${s.pilotId}` : `PB-SEP:v1:P${s.pilotId}:S${s.sectionId}`;
}

/** The separator named in a QR code or in text read off a page (OCR may lose the colons), or null. */
export function parseSep(text: string): Sep | null {
  const t = text.replace(/\s+/g, '').toUpperCase();
  const m = /PB-?SEP\W{0,2}V1\W{0,2}(?:(BREAK)|P(\d{1,9})(?:\W{0,2}S(\d{1,9}))?)/.exec(t);
  if (!m) return null;
  if (m[1]) return { kind: 'break' };
  return m[3] ? { kind: 'section', pilotId: Number(m[2]), sectionId: Number(m[3]) } : { kind: 'pilot', pilotId: Number(m[2]) };
}

// ---------- Printable separator sheets ----------
const W = 612, H = 792; // US Letter, in points
const safe = (font: PDFFont, s: string) => { const can = new Set(font.getCharacterSet()); return [...s].map((c) => (can.has(c.codePointAt(0)!) ? c : '?')).join(''); };

function fit(font: PDFFont, s: string, size: number, maxW: number) {
  while (size > 10 && font.widthOfTextAtSize(s, size) > maxW) size -= 1;
  return size;
}
function centred(page: PDFPage, font: PDFFont, s: string, y: number, size: number, color = rgb(0, 0, 0)) {
  const t = safe(font, s);
  const sz = fit(font, t, size, W - 96);
  page.drawText(t, { x: (W - font.widthOfTextAtSize(t, sz)) / 2, y, size: sz, font, color });
}
function drawQr(page: PDFPage, code: string, x: number, y: number, side: number) {
  const qr = QRCode.create(code, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const m = side / n;
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!qr.modules.get(r, c)) { c++; continue; }
      const start = c;
      while (c < n && qr.modules.get(r, c)) c++;
      // Rows run top to bottom; PDF y runs bottom to top. A hair of overlap avoids white seams when printed.
      page.drawRectangle({ x: x + start * m, y: y + side - (r + 1) * m - 0.05, width: (c - start) * m + 0.05, height: m + 0.1, color: rgb(0, 0, 0) });
    }
  }
}

function sheet(doc: PDFDocument, f: { bold: PDFFont; reg: PDFFont; mono: PDFFont }, sep: Sep, title: string, sub: string, note: string[]) {
  const page = doc.addPage([W, H]);
  page.drawRectangle({ x: 0, y: H - 86, width: W, height: 86, color: rgb(0, 0, 0) });
  centred(page, f.bold, 'BACK-SCAN SEPARATOR', H - 56, 30, rgb(1, 1, 1));
  centred(page, f.bold, title, H - 150, 32);
  centred(page, f.reg, sub, H - 190, 22);
  const side = 252; // 3.5 inches: read easily even from a 150 dpi scan
  drawQr(page, sepCode(sep), (W - side) / 2, 250, side);
  centred(page, f.mono, sepCode(sep), 220, 16);
  note.forEach((line, i) => centred(page, f.reg, line, 150 - i * 16, 11, rgb(0.25, 0.25, 0.25)));
  centred(page, f.reg, 'This sheet is left out of the filed documents.', 150 - note.length * 16 - 8, 11, rgb(0.25, 0.25, 0.25));
}

/** Sheets for one pilot (a pilot sheet and one per section) and/or plain break sheets, as one printable PDF. */
export async function separatorSheets(db: DB, o: { pilotId?: number; sectionIds?: number[] | 'all'; breaks?: number }): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle('Back-scan separator sheets');
  doc.setCreator('Pilot Binder');
  const f = { bold: await doc.embedFont(StandardFonts.HelveticaBold), reg: await doc.embedFont(StandardFonts.Helvetica), mono: await doc.embedFont(StandardFonts.CourierBold) };
  if (o.pilotId != null) {
    const p = db.prepare('SELECT id, name FROM pilots WHERE id = ?').get(o.pilotId) as { id: number; name: string } | undefined;
    if (!p) throw new Error('No such pilot');
    sheet(doc, f, { kind: 'pilot', pilotId: p.id }, p.name, 'Start of binder', ['Put this sheet on top of the binder\'s pages and scan it with them.', 'Every page after it is filed for this pilot until the next pilot sheet.']);
    const all = db.prepare(`SELECT id, num, name FROM sections s ORDER BY ${SECTION_ORDER()}`).all() as { id: number; num: string; name: string }[];
    const ids = o.sectionIds === 'all' ? null : new Set(o.sectionIds ?? []);
    const want = ids ? all.filter((s) => ids.has(s.id)) : all;
    for (const s of want) {
      sheet(doc, f, { kind: 'section', pilotId: p.id, sectionId: s.id }, p.name, `Section ${s.num} ${s.name}`, ['Put this sheet in front of this section\'s pages.', 'Pages after it are filed in this section until the next separator.']);
    }
  }
  for (let i = 0; i < (o.breaks ?? 0); i++) {
    sheet(doc, f, { kind: 'break' }, 'Document break', 'Between two documents', ['Put this sheet between two documents in the same section.', 'The pages before it and after it become separate documents.']);
  }
  if (doc.getPageCount() === 0) throw new Error('No sheets asked for');
  return Buffer.from(await doc.save());
}

// ---------- Reading one page ----------
export interface ReadPage {
  kind: 'pilot' | 'section' | 'break' | 'blank' | 'content';
  sep?: Sep;
  text?: PageText;
  confidence?: number | null;
  thumb?: Buffer | null;    // greyscale PNG, about 180 x 240
}

/** The text of a QR code on a scanned image, if it is one of ours. Tried at two sizes (faster than full size). */
export function qrIn(im: Pick<PageImage, 'gray' | 'w' | 'h'>): string | null {
  for (const maxW of [1000, 600]) {
    const s = shrink(im.gray, im.w, im.h, maxW, maxW * 1.6);
    const rgba = new Uint8ClampedArray(s.w * s.h * 4);
    for (let i = 0; i < s.gray.length; i++) { const g = s.gray[i]; rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g; rgba[i * 4 + 3] = 255; }
    const r = jsQR(rgba, s.w, s.h, { inversionAttempts: 'attemptBoth' });
    if (r?.data?.startsWith('PB-SEP:')) return r.data;
    if (s.w === im.w) break; // already full size
  }
  return null;
}

/** Next to no ink, ignoring the edges: 8% at the sides (punched holes, scanner edges) and 5% at the top and bottom. */
export function looksBlank(im: Pick<PageImage, 'gray' | 'w' | 'h'>): boolean {
  const s = shrink(im.gray, im.w, im.h, 600, 900);
  const mx = Math.floor(s.w * 0.08), my = Math.floor(s.h * 0.05);
  const inner = Buffer.alloc((s.w - 2 * mx) * (s.h - 2 * my));
  let k = 0;
  for (let y = my; y < s.h - my; y++) for (let x = mx; x < s.w - mx; x++) inner[k++] = s.gray[y * s.w + x] < 160 ? 0 : 255;
  return inkShare(inner) < BLANK_INK;
}

export async function readPage(p: PdfPage, o: { ocr?: boolean } = {}): Promise<ReadPage> {
  if (p.pdfWords) {
    // A page made on a computer (or a separator sheet printed straight to PDF).
    const sep = parseSep(p.pdfWords.map((w) => w.t).join(' '));
    if (sep) return { kind: sep.kind, sep, thumb: null };
    return { kind: 'content', text: { w: p.w, h: p.h, source: 'pdf', words: p.pdfWords }, confidence: null, thumb: null };
  }
  const imgs = await p.images();
  const big = imgs.reduce<PageImage | null>((a, b) => (!a || b.w * b.h > a.w * a.h ? b : a), null);
  let thumb: Buffer | null = null;
  if (big) { const t = shrink(big.gray, big.w, big.h, 180, 240); thumb = grayPng(t.gray, t.w, t.h); }
  await breathe();
  for (const im of imgs) {
    const code = qrIn(im);
    const sep = code ? parseSep(code) : null;
    if (sep) return { kind: sep.kind, sep, thumb };
  }
  await breathe();
  const r = o.ocr === false ? { words: [], confidence: null } : await ocrImages(imgs); // PB_OCR=off: separators and blanks only
  const sep = parseSep(r.words.slice(0, 400).map((w) => w.t).join(' '));
  if (sep) return { kind: sep.kind, sep, thumb };                   // the printed code, when the QR code was unreadable
  // A page is blank only when its picture was seen and is empty. A scan that could not be decoded is kept as a page
  // to check, so nothing on paper is ever dropped as a blank back.
  if (!r.words.length && !imgs.undecoded && (!big || looksBlank(big))) return { kind: 'blank', thumb };
  return { kind: 'content', text: { w: p.w, h: p.h, source: r.words.length ? 'ocr' : 'none', words: r.words }, confidence: r.confidence, thumb };
}

/** One page of a back-scan as read, or the reason it could not be read (it is then kept as a page to check by eye). */
export interface ScanPage { n: number; total: number; page: ReadPage; error?: string }

/** Reads a back-scan's pages from page `from`, one at a time, and hands each to onPage as soon as it is read (so it
 *  is saved, and a restart carries on from there). Runs in the PDF worker (lib/offthread.ts). */
export async function readScanPages(data: Buffer, o: { from: number; count?: number; ocr?: boolean }, onPage: (p: ScanPage) => void | boolean): Promise<{ total: number; tooMany: boolean; last: number }> {
  let tooMany = false;
  let last = o.from - 1;
  const total = await eachPdfPage(data, async (p) => {
    if (p.total > BATCH_MAX_PAGES) { tooMany = true; return false; }
    last = p.n;
    let pg: ScanPage;
    try { pg = { n: p.n, total: p.total, page: await readPage(p, { ocr: o.ocr }) }; } catch (e) {
      // One unreadable page does not hold up the binder: it is kept as a page with no text, to be checked by eye.
      pg = { n: p.n, total: p.total, page: { kind: 'content', thumb: null }, error: String((e as Error).message ?? e).slice(0, 300) };
    }
    if (onPage(pg) === false) return false; // stopped (on the main thread, when the worker is turned off)
    await breathe();
  }, { from: o.from, maxPages: o.count ? Math.min(BATCH_MAX_PAGES, o.from + o.count - 1) : BATCH_MAX_PAGES });
  return { total, tooMany, last };
}

// ---------- Stored batches ----------
const packText = (key: Buffer, t: PageText) => encryptBuffer(key, zlib.gzipSync(JSON.stringify(t))).toString('base64');
export const unpackText = (key: Buffer, enc: string): PageText => JSON.parse(zlib.gunzipSync(decryptBuffer(key, Buffer.from(enc, 'base64'))).toString('utf8'));
export const unpackThumb = (key: Buffer, enc: string) => decryptBuffer(key, Buffer.from(enc, 'base64'));

export function makeBatchFiles(dataDir: string, key: Buffer) {
  const dir = path.resolve(dataDir, 'backscan');
  fs.mkdirSync(dir, { recursive: true });
  const file = (id: number) => path.join(dir, `${id}.pbe`);
  return {
    dir,
    put(id: number, data: Buffer) { fs.writeFileSync(file(id), encryptBuffer(key, data), { mode: 0o600 }); },
    read(id: number, expectSha: string): Buffer {
      const plain = decryptBuffer(key, fs.readFileSync(file(id)));
      if (sha256(plain) !== expectSha) throw new Error(`Back-scan ${id} failed its integrity check`);
      return plain;
    },
    has(id: number) { return fs.existsSync(file(id)); },
    remove(id: number) { fs.rmSync(file(id), { force: true }); },
  };
}
export type BatchFiles = ReturnType<typeof makeBatchFiles>;

export function createBatch(db: DB, files: BatchFiles, o: { filename: string; data: Buffer; pilotId: number | null; uploadedBy: number }) {
  return db.transaction(() => {
    const id = Number(db.prepare(`INSERT INTO backscan_batches (filename, size, sha256, state, pilot_id, uploaded_by, created_at) VALUES (?,?,?,'reading',?,?,?)`)
      .run(o.filename, o.data.length, sha256(o.data), o.pilotId, o.uploadedBy, nowIso()).lastInsertRowid);
    files.put(id, o.data);
    return id;
  })();
}

export function removeBatch(db: DB, files: BatchFiles, id: number) {
  db.transaction(() => {
    db.prepare('DELETE FROM backscan_parts WHERE batch_id = ?').run(id);
    db.prepare('DELETE FROM backscan_pages WHERE batch_id = ?').run(id);
    db.prepare('DELETE FROM backscan_batches WHERE id = ?').run(id);
  })();
  files.remove(id);
}

// ---------- Splitting into documents ----------
/** Replaces the batch's proposed documents with a fresh proposal from its pages. Filed ones are kept. */
export function proposeParts(db: DB, batchId: number): number {
  const batch = db.prepare('SELECT pilot_id FROM backscan_batches WHERE id = ?').get(batchId) as { pilot_id: number | null };
  const pages = db.prepare('SELECT n, kind, pilot_id, section_id FROM backscan_pages WHERE batch_id = ? ORDER BY n').all(batchId) as { n: number; kind: ReadPage['kind']; pilot_id: number | null; section_id: number | null }[];
  const filed = new Set((db.prepare("SELECT pages FROM backscan_parts WHERE batch_id = ? AND state <> 'proposed'").all(batchId) as { pages: string }[]).flatMap((r) => JSON.parse(r.pages) as number[]));
  const pilotOk = db.prepare('SELECT 1 FROM pilots WHERE id = ?');
  const sectionOk = db.prepare('SELECT 1 FROM sections WHERE id = ?');
  const pilotOf = (id: number | null) => (id != null && pilotOk.get(id) ? id : null);
  let pilot = pilotOf(batch.pilot_id);
  let section: number | null = null;
  const parts: { pilot: number | null; section: number | null; pages: number[] }[] = [];
  let cur: (typeof parts)[number] | null = null;
  for (const pg of pages) {
    if (pg.kind === 'pilot' || pg.kind === 'section' || pg.kind === 'break') {
      cur = null;
      // A sheet naming a pilot this server does not have (another installation's sheet) leaves the pilot unknown.
      if (pg.kind === 'pilot') { pilot = pilotOf(pg.pilot_id); section = null; }
      if (pg.kind === 'section') { pilot = pilotOf(pg.pilot_id); section = pg.section_id != null && sectionOk.get(pg.section_id) ? pg.section_id : null; }
      continue;
    }
    if (pg.kind === 'blank' || filed.has(pg.n)) continue;
    if (!cur) { cur = { pilot, section, pages: [] }; parts.push(cur); }
    cur.pages.push(pg.n);
  }
  db.transaction(() => {
    db.prepare("DELETE FROM backscan_parts WHERE batch_id = ? AND state = 'proposed'").run(batchId);
    const base = (db.prepare('SELECT COALESCE(MAX(seq), 0) s FROM backscan_parts WHERE batch_id = ?').get(batchId) as { s: number }).s;
    const ins = db.prepare("INSERT INTO backscan_parts (batch_id, seq, pages, pilot_id, section_id, state) VALUES (?,?,?,?,?,'proposed')");
    parts.forEach((p, i) => ins.run(batchId, base + i + 1, JSON.stringify(p.pages), p.pilot, p.section));
  })();
  return parts.length;
}

// ---------- Background reading ----------
export interface BackscanWorker { kick(): void; runOnce(): Promise<boolean>; stop(): Promise<void> }

export function startBackscanWorker(deps: { db: DB; key: Buffer; files: BatchFiles; log?: { info: (o: object, m: string) => void; error: (o: object, m: string) => void }; idleMs?: number; autostart?: boolean; closeOcrOnStop?: boolean; ocr?: boolean }): BackscanWorker {
  const { db, key, files } = deps;
  let stopped = false;
  let stop!: () => void;
  const stopping = new Promise<void>((r) => { stop = r; });
  let busy: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  const savePage = db.prepare(`INSERT INTO backscan_pages (batch_id, n, kind, pilot_id, section_id, words, confidence, text_enc, thumb_enc) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(batch_id, n) DO UPDATE SET kind = excluded.kind, pilot_id = excluded.pilot_id, section_id = excluded.section_id, words = excluded.words,
    confidence = excluded.confidence, text_enc = excluded.text_enc, thumb_enc = excluded.thumb_enc`);

  /** Reads the next batch waiting to be read. False when there is none. */
  async function runOnce(): Promise<boolean> {
    const b = db.prepare("SELECT id, sha256, read_pages FROM backscan_batches WHERE state = 'reading' ORDER BY id LIMIT 1").get() as { id: number; sha256: string; read_pages: number } | undefined;
    if (!b) return false;
    try {
      // The pages are read in the PDF worker, off this thread and with the server's one PDF reader (lib/offthread.ts);
      // each page is saved here as soon as it is read.
      // Read in runs of PAGES_AT_A_TIME, so other PDF jobs get their turn in between (lib/offthreadWorker.ts).
      const data = files.read(b.id, b.sha256);
      let from = b.read_pages + 1;
      let done: { total: number; tooMany: boolean; last: number } | null = null;
      for (;;) {
        const job = offthread('readScanPages', data, { from, count: PAGES_AT_A_TIME, ocr: deps.ocr }, (pg: ScanPage) => {
          if (stopped) return false;
          const r = pg.page;
          if (pg.error) deps.log?.error({ batchId: b.id, page: pg.n, err: pg.error }, 'back-scan page could not be read');
          const pilotId = r.sep && r.sep.kind !== 'break' ? r.sep.pilotId : null;
          const sectionId = r.sep?.kind === 'section' ? r.sep.sectionId : null;
          const words = r.text?.words.length ?? 0;
          db.transaction(() => {
            savePage.run(b.id, pg.n, r.kind, pilotId, sectionId, words, r.confidence == null ? null : Math.round(r.confidence),
              words ? packText(key, r.text!) : null, r.thumb ? encryptBuffer(key, r.thumb).toString('base64') : null);
            db.prepare('UPDATE backscan_batches SET pages = ?, read_pages = ? WHERE id = ?').run(pg.total, pg.n, b.id);
          })();
        });
        job.catch(() => {});
        // Shutting down does not wait for the rest of the scan: what was read is saved, and a restart carries on.
        done = await Promise.race([job, stopping.then(() => null)]);
        if (stopped || !done) return false;
        if (done.tooMany || done.last >= Math.min(done.total, BATCH_MAX_PAGES) || done.last < from) break;
        from = done.last + 1;
        await breathe();
      }
      const { total, tooMany } = done;
      if (tooMany) {
        db.prepare("UPDATE backscan_batches SET state = 'failed', pages = ?, last_error = ? WHERE id = ?").run(total, `It has ${total} pages; at most ${BATCH_MAX_PAGES} can be read at once. Scan it in smaller parts.`, b.id);
        return true;
      }
      const parts = proposeParts(db, b.id);
      db.prepare("UPDATE backscan_batches SET state = 'ready', pages = ?, read_at = ?, last_error = NULL WHERE id = ?").run(total, nowIso(), b.id);
      deps.log?.info({ batchId: b.id, pages: total, documents: parts }, 'back-scan read');
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 500);
      db.prepare(`UPDATE backscan_batches SET attempts = attempts + 1, last_error = ?,
        state = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'reading' END WHERE id = ?`).run(msg, MAX_ATTEMPTS, b.id);
      deps.log?.error({ batchId: b.id, err: msg }, 'reading back-scan failed');
    }
    return true;
  }

  async function drain() {
    while (!stopped && (await runOnce())) await breathe();
  }
  function kick() {
    if (stopped || busy) return;
    busy = drain().finally(() => { busy = null; });
  }
  if (deps.autostart !== false) {
    timer = setInterval(kick, deps.idleMs ?? 60_000);
    timer.unref();
    kick();
  }
  return {
    kick, runOnce,
    async stop() { stopped = true; stop(); if (timer) clearInterval(timer); await busy; if (deps.closeOcrOnStop) await closeOcr(); },
  };
}
